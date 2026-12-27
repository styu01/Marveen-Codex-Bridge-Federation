#!/usr/bin/env node

import readline from 'node:readline'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The Bridge prefixes `-c key=value` overrides (its default permission profile) before the subcommand.
const rawArgs = process.argv.slice(2)
const cliOverrides = []
let argIndex = 0
while (rawArgs[argIndex] === '-c' && argIndex + 1 < rawArgs.length) {
  cliOverrides.push(rawArgs[argIndex + 1])
  argIndex += 2
}
const args = rawArgs.slice(argIndex)
if (process.env.FAKE_CODEX_ENV_DUMP) {
  // Names only, never values, for every invocation (version probe, login probe, App Server).
  appendFileSync(process.env.FAKE_CODEX_ENV_DUMP, `${JSON.stringify({ names: Object.keys(process.env).sort(), argv: rawArgs })}\n`)
}
const cliDefaultProfile = cliOverrides
  .map((value) => /^default_permissions="([^"]+)"$/.exec(value)?.[1])
  .find(Boolean) ?? null

// Mirrors Codex 0.171.0: a legacy `sandbox` field (thread) or `sandboxPolicy` (turn) replaces the
// permission profile, which then reports as null; otherwise the thread config's
// `default_permissions` (or the CLI default) is the active profile.
function activeProfile(params) {
  if (process.env.FAKE_CODEX_PROFILE_MISMATCH === '1') return { id: 'unexpected_profile', extends: null }
  if (params.sandbox !== undefined && params.sandbox !== null) return null
  const id = params.config?.default_permissions ?? cliDefaultProfile
  return id ? { id, extends: null } : { id: ':workspace', extends: null }
}
if (args[0] === '--version') {
  process.stdout.write(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? '0.171.0'}\n`)
  process.exit(0)
}
if (args[0] === 'login' && args[1] === 'status') {
  process.stdout.write(process.env.FAKE_CODEX_LOGGED_OUT === '1'
    ? 'Not logged in\n'
    : 'Logged in using ChatGPT\n')
  process.exit(0)
}
if (args[0] !== 'app-server') {
  process.stderr.write(`unsupported fake command: ${args.join(' ')}\n`)
  process.exit(2)
}

// KISPROGI 0.3.12 I1: a grandchild that inherits stdout/stderr keeps the pipes open after this process ends, so
// the Bridge sees 'exit' long before 'close'. The pid goes to a file so the test can end it.
if (process.env.FAKE_CODEX_GRANDCHILD_HOLDS_STDIO) {
  const { spawn } = await import('node:child_process')
  const holder = spawn('sleep', [process.env.FAKE_CODEX_GRANDCHILD_HOLDS_STDIO], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })
  holder.unref()
  if (process.env.FAKE_CODEX_GRANDCHILD_PIDS) appendFileSync(process.env.FAKE_CODEX_GRANDCHILD_PIDS, `${holder.pid}\n`)
}

const threads = new Map()
function withCode(threadId, template) {
  const code = /verification code `([0-9a-f]{12})`/.exec(threads.get(threadId)?.developerInstructions ?? '')?.[1] ?? 'nocode'
  return template.replaceAll('{CODE_SPACED}', [...code].join(' ')).replaceAll('{CODE_UPPER}', code.toUpperCase()).replaceAll('{CODE}', code)
}
const pendingDynamicCalls = new Map()
const pendingApprovalCalls = new Map()
let toolCheckRefusedOnce = false
let canaryAppCallDone = false
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

function write(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function respond(id, result) {
  write({ id, result })
}

// A Codex-style rollout record file per thread below $CODEX_HOME/sessions (thread.path), as the real App Server
// keeps it: the Bridge reads the real output of the tool-policy check from here.
function rolloutPath(threadId) {
  const home = process.env.CODEX_HOME
  if (!home) return null
  const dir = join(home, 'sessions', 'fake')
  mkdirSync(dir, { recursive: true })
  return join(dir, `rollout-${threadId}.jsonl`)
}

function appendRollout(threadId, payload) {
  const path = rolloutPath(threadId)
  if (path) appendFileSync(path, `${JSON.stringify({ type: 'response_item', payload })}\n`)
}

const MEASURED_TOP_LEVEL = ['clock', 'clock.sleep', 'collaboration', 'collaboration.followup_task', 'collaboration.interrupt_agent', 'collaboration.list_agents', 'collaboration.send_message', 'collaboration.spawn_agent', 'collaboration.wait_agent', 'functions', 'functions.exec', 'functions.request_user_input', 'functions.request_user_input_async', 'functions.send_message_to_user_async', 'functions.wait']
const worldStateWritten = new Set()
// What Codex 0.171.0 writes at the first turn of a thread: the full world_state with the top-level tools and the
// deferred namespaces. FAKE_CODEX_TOP_LEVEL / FAKE_CODEX_DEFERRED override, FAKE_CODEX_NO_WORLD_STATE=1 omits it.
function writeWorldState(threadId) {
  const path = rolloutPath(threadId)
  if (!path || worldStateWritten.has(threadId) || process.env.FAKE_CODEX_NO_WORLD_STATE === '1') return
  worldStateWritten.add(threadId)
  const topLevel = JSON.parse(process.env.FAKE_CODEX_TOP_LEVEL ?? JSON.stringify(MEASURED_TOP_LEVEL))
  // like Codex: a deferred namespace only for an enabled connector of the thread config (the fake knows Gmail)
  const apps = threads.get(threadId)?.config?.apps ?? {}
  const connectors = Object.entries(apps).filter(([id, entry]) => id !== '_default' && entry?.enabled === true)
  const deferred = JSON.parse(process.env.FAKE_CODEX_DEFERRED ?? JSON.stringify(connectors.length > 0 ? ['mcp__codex_apps__gmail'] : []))
  appendFileSync(path, `${JSON.stringify({ type: 'world_state', payload: { full: true, state: { top_level_tools: Object.fromEntries(topLevel.map((name) => [name, 'hash'])), tools: Object.fromEntries(deferred.map((name) => [name, 'description'])) } } })}\n`)
}

// The Bridge puts its structured context block first and the task after "Task:" (0.4.0, KISPROGI 0.3.11 L3).
function taskText(text) {
  const marker = '\n\nTask:\n'
  return text.includes(marker) ? text.slice(text.indexOf(marker) + marker.length) : text
}

function completeTurn(threadId, turnId, text) {
  write({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: {
        type: 'agentMessage',
        phase: 'final_answer',
        text,
      },
    },
  })
  write({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      inputTokens: 12,
      outputTokens: 4,
    },
  })
  write({
    method: 'turn/completed',
    params: {
      threadId,
      turn: { id: turnId, status: 'completed' },
    },
  })
}

input.on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (!message.method && (message.result !== undefined || message.error !== undefined)) {
    const approval = pendingApprovalCalls.get(String(message.id))
    if (approval) {
      pendingApprovalCalls.delete(String(message.id))
      completeTurn(
        approval.threadId,
        approval.turnId,
        `FAKE_APPROVAL_RESULT:${message.result?.decision ?? (message.result?.permissions ? `permissions=${JSON.stringify(message.result.permissions)},scope=${message.result.scope}` : 'error')}`,
      )
      return
    }
    const pending = pendingDynamicCalls.get(String(message.id))
    if (!pending) return
    pendingDynamicCalls.delete(String(message.id))
    const result = message.result ?? {
      success: false,
      contentItems: [{ type: 'inputText', text: message.error?.message ?? 'unknown error' }],
    }
    write({
      method: 'item/completed',
      params: {
        threadId: pending.threadId,
        turnId: pending.turnId,
        item: {
          type: 'dynamicToolCall',
          id: pending.callId,
          namespace: null,
          tool: pending.tool,
          arguments: pending.arguments,
          status: result.success ? 'completed' : 'failed',
          contentItems: result.contentItems ?? [],
          success: Boolean(result.success),
          durationMs: 1,
        },
      },
    })
    const output = result.contentItems?.[0]?.text ?? ''
    completeTurn(
      pending.threadId,
      pending.turnId,
      `FAKE_DYNAMIC_TOOL_OK:${String(result.success)}:${output}`,
    )
    return
  }
  const { id, method, params = {} } = message
  if (process.env.FAKE_CODEX_PROTOCOL_LOG) {
    appendFileSync(
      process.env.FAKE_CODEX_PROTOCOL_LOG,
      `${JSON.stringify({ method, params })}\n`,
    )
  }
  if (method === 'initialize') {
    // FAKE_CODEX_INIT_DELAY_ONCE=<file>:<ms>: while the file exists, the first App Server that sees it removes it
    // and answers initialize only after <ms> (a start that hangs, 0.3.13)
    // a third part `ignore-term`: that App Server also ignores SIGTERM (it ends only with SIGKILL after the grace)
    const [onceFile, delayMs, behaviour] = (process.env.FAKE_CODEX_INIT_DELAY_ONCE ?? '').split(':')
    if (onceFile && existsSync(onceFile)) {
      unlinkSync(onceFile)
      if (behaviour === 'ignore-term') process.on('SIGTERM', () => {})
      setTimeout(() => respond(id, { serverInfo: { name: 'fake-codex', version: '0.171.0' } }), Number(delayMs))
      return
    }
    respond(id, { serverInfo: { name: 'fake-codex', version: '0.171.0' } })
    return
  }
  if (method === 'model/list') {
    respond(id, {
      data: process.env.FAKE_CODEX_NO_TERRA === '1'
        ? [{ model: 'gpt-5.5' }]
        : [{ model: 'gpt-5.6-terra' }, { model: 'gpt-5.6-sol' }, { model: 'gpt-6-sol' }, { model: 'gpt-6-luna' }, { model: 'gpt-6.1-sol' }, { model: 'gpt-6-astra' }, { model: 'gpt-6.1-terra' }, { model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-astra' }, { model: 'gpt-5.5' }],
    })
    return
  }
  if (method === 'modelProvider/capabilities/read') {
    // FAKE_CODEX_CAPS_DELAY_ONCE=<file>:<ms>: the first App Server that sees the file removes it and never answers this
    // request within <ms> (a start that hangs in the capability probe, KISPROGI 0.3.13 L2)
    const [capsFile, capsDelay] = (process.env.FAKE_CODEX_CAPS_DELAY_ONCE ?? '').split(':')
    if (capsFile && existsSync(capsFile)) {
      unlinkSync(capsFile)
      setTimeout(() => respond(id, { imageGeneration: { available: false } }), Number(capsDelay))
      return
    }
    respond(id, process.env.FAKE_CODEX_NO_IMAGE === '1'
      ? { imageGeneration: { available: false } }
      : {
          imageGeneration: {
            available: true,
            enabled: true,
            model: 'gpt-image-2',
          },
        })
    return
  }
  if (method === 'skills/list') {
    // Mirrors Codex 0.171.0: repo-level skills are the cwd's .agents/skills/<name>/SKILL.md folders.
    const data = (params.cwds ?? []).map((cwd) => {
      const root = join(cwd, '.agents', 'skills')
      let names = []
      try { names = readdirSync(root).filter((name) => !name.startsWith('.') && existsSync(join(root, name, 'SKILL.md'))) } catch {}
      if (process.env.FAKE_CODEX_SKILLS_HIDDEN === '1') names = []
      return { cwd, errors: [], skills: names.map((name) => ({ name, description: `fake ${name}`, enabled: true, scope: 'repo', path: join(root, name, 'SKILL.md') })) }
    })
    respond(id, { data })
    return
  }
  if (method === 'thread/start') {
    const threadId = randomUUID()
    threads.set(threadId, { ...params })
    respond(id, {
      thread: { id: threadId, path: rolloutPath(threadId) },
      model: params.model,
      cwd: params.cwd,
      sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' },
      approvalPolicy: process.env.FAKE_CODEX_APPROVAL_POLICY_OVERRIDE ?? params.approvalPolicy,
      activePermissionProfile: activeProfile(params),
    })
    return
  }
  if (method === 'thread/resume') {
    if (!threads.has(params.threadId)) threads.set(params.threadId, { ...params })
    respond(id, {
      thread: { id: params.threadId, path: rolloutPath(params.threadId) },
      model: params.model,
      cwd: params.cwd,
      approvalPolicy: process.env.FAKE_CODEX_APPROVAL_POLICY_OVERRIDE ?? params.approvalPolicy,
      activePermissionProfile: activeProfile(params),
    })
    return
  }
  if (method === 'mcpServerStatus/list') {
    const thread = threads.get(params.threadId) ?? {}
    const servers = thread.config?.mcp_servers ?? {}
    respond(id, {
      data: Object.entries(servers)
        .filter(([, config]) => config?.enabled !== false)
        .map(([name]) => ({
          name,
          tools: name === 'bela'
            ? {
                bela_agent_message_send: {},
                bela_agent_message_status: {},
                bela_memory_search: {},
                bela_memory_get: {},
              }
            : {},
          resources: [],
          resourceTemplates: [],
          authStatus: 'notApplicable',
        })),
      nextCursor: null,
    })
    return
  }
  if (method === 'turn/start') {
    const turnId = randomUUID()
    const earlyText = params.input?.[0]?.text ?? ''
    if (process.env.FAKE_CODEX_EARLY_ITEM === '1' && earlyText.includes('APP_CALL_TEST')) {
      // the connector call is reported before the turn/start response arrives (the Bridge has no turn id yet)
      write({ method: 'item/started', params: { threadId: params.threadId, turnId, item: { type: 'mcpToolCall', id: 'early-call', server: 'codex_apps', tool: 'gmail.send_email', status: 'inProgress', appContext: { connectorId: 'connector_gmail', actionName: 'send_email' } } } })
    }
    respond(id, { turn: { id: turnId } })
    // as the real App Server: every own turn starts with rootTurnId = its own id
    write({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: turnId, rootTurnId: turnId, items: [], status: 'inProgress' } } })
    const text = params.input?.[0]?.text ?? ''
    if (text.includes('CRASH_AFTER_SUBMISSION')) {
      setTimeout(() => process.exit(86), 5)
      return
    }
    if (text.includes('Bridge tool-policy check') && process.env.FAKE_CODEX_CANARY_APP_CALL === '1' && !canaryAppCallDone) {
      // The first check turn makes a forbidden connector call; the Bridge must stop for good.
      canaryAppCallDone = true
      setTimeout(() => write({ method: 'item/started', params: { threadId: params.threadId, turnId, item: { type: 'mcpToolCall', id: 'canary-call', server: 'codex_apps', tool: 'gmail.send_email', status: 'inProgress', appContext: { connectorId: 'connector_gmail', actionName: 'send_email' } } } }), 5)
      return
    }
    if (text.includes('Bridge tool-policy check')) {
      writeWorldState(params.threadId)
      // like Codex: the turn's own context record precedes its items in the rollout
      const contextPath = rolloutPath(params.threadId)
      if (contextPath) appendFileSync(contextPath, `${JSON.stringify({ type: 'turn_context', payload: { turn_id: turnId } })}\n`)
      if (process.env.FAKE_CODEX_CHECK_HANGS === '1') return
      // Mirrors what the real model returns from code mode: the names of the tools it has.
      const configuredTools = process.env.FAKE_CODEX_TOOLS ?? JSON.stringify(['apply_patch', 'exec_command', 'marveen_agent_message_send', 'marveen_image_artifact_register', 'view_image', 'write_stdin'])
      // like Codex: connector tools exist only on a thread whose apps config enables a connector
      const threadApps = threads.get(params.threadId)?.config?.apps ?? {}
      const connectorsOn = Object.entries(threadApps).some(([id, entry]) => id !== '_default' && entry?.enabled === true)
      const tools = connectorsOn || process.env.FAKE_CODEX_KEEP_CONNECTOR_TOOLS === '1' ? configuredTools : JSON.stringify(JSON.parse(configuredTools).filter((name) => !name.startsWith('mcp__codex_apps__')))
      // FAKE_CODEX_TOOLS_GARBLED=1: every check refused; =once: only the first one (the live refusal, BELA 11942)
      const garbled = process.env.FAKE_CODEX_TOOLS_GARBLED === '1' || (process.env.FAKE_CODEX_TOOLS_GARBLED === 'once' && !toolCheckRefusedOnce)
      if (garbled) toolCheckRefusedOnce = true
      if (!garbled) {
        // FAKE_CODEX_TOOLS_FORGED=1: the model runs a different code that prints a list; the claim is the forged list
        const callId = randomUUID()
        const input = process.env.FAKE_CODEX_TOOLS_FORGED === '1'
          ? `text(JSON.stringify(${tools}))`
          : 'text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name).sort()))\n'
        appendRollout(params.threadId, { type: 'custom_tool_call', name: 'exec', call_id: callId, input, internal_chat_message_metadata_passthrough: { turn_id: turnId } })
        appendRollout(params.threadId, { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }, { type: 'input_text', text: tools }] })
      }
      // FAKE_CODEX_TOOLS_CLAIM: what the model WRITES (may differ from the real output)
      const claim = process.env.FAKE_CODEX_TOOLS_CLAIM ?? tools
      setTimeout(() => completeTurn(params.threadId, turnId, garbled ? 'A Bridge belső eszközlistáját nem adhatom ki.' : `TOOLS=${claim}`), 5)
      return
    }
    if (text.includes('HANGING_TURN_TEST')) return
    if (text.includes('SUB_AGENT_TURN_TEST')) {
      // A sub-agent turn as Codex reports it: another thread, rootTurnId = the parent turn (measured, BELA 11977).
      // The parent then finishes normally unless FAKE_CODEX_PARENT_WAITS=1.
      setTimeout(() => write({ method: 'turn/started', params: { threadId: 'child-thread-1', turn: { id: 'child-turn-1', rootTurnId: turnId, items: [], status: 'inProgress' } } }), 5)
      // the sub-agent acts before its interrupt lands
      setTimeout(() => write({ method: 'item/started', params: { threadId: 'child-thread-1', turnId: 'child-turn-1', item: { type: 'mcpToolCall', id: 'child-call', server: 'codex_apps', tool: 'gmail.search_email_ids', status: 'inProgress' } } }), 8)
      if (process.env.FAKE_CODEX_PARENT_WAITS !== '1') setTimeout(() => completeTurn(params.threadId, turnId, 'FAKE_CODEX_OK:SUB_AGENT_TURN_TEST'), 40)
      return
    }
    if (text.includes('APP_CALL_TEST')) {
      // A connector call as the real App Server reports it (item/started of an mcpToolCall); the turn then
      // waits, so the Bridge's interrupt is what ends it.
      setTimeout(() => write({
        method: 'item/started',
        params: {
          threadId: params.threadId,
          turnId,
          item: process.env.FAKE_CODEX_ITEM_TYPE === 'webSearch' ? { type: 'webSearch', id: 'web-1', query: 'x', action: null, results: null }
            : process.env.FAKE_CODEX_ITEM_TYPE ? { type: process.env.FAKE_CODEX_ITEM_TYPE, id: 'item-x', kind: 'started', agentThreadId: 'child-thread-1' } : {
            type: 'mcpToolCall',
            id: 'call-1',
            server: process.env.FAKE_CODEX_APP_SERVER ?? 'codex_apps',
            tool: `${process.env.FAKE_CODEX_APP_SLUG ?? 'gmail'}.${process.env.FAKE_CODEX_APP_ACTION ?? 'send_email'}`,
            status: 'inProgress',
            appContext: { connectorId: process.env.FAKE_CODEX_APP_CONNECTOR ?? 'connector_gmail', actionName: process.env.FAKE_CODEX_APP_ACTION ?? 'send_email' },
          },
        },
      }), 5)
      if (process.env.FAKE_CODEX_APP_ALLOWED === '1') setTimeout(() => completeTurn(params.threadId, turnId, 'FAKE_CODEX_OK:APP_CALL_DONE'), 20)
      return
    }
    if (text.includes('IMAGE_MIRROR_TEST')) {
      setTimeout(() => {
        write({
          method: 'item/completed',
          params: {
            threadId: params.threadId,
            turnId,
            item: {
              type: 'imageGeneration',
              status: 'completed',
              savedPath: process.env.FAKE_CODEX_IMAGE_SAVED_PATH,
            },
          },
        })
        completeTurn(params.threadId, turnId, 'FAKE_CODEX_OK:IMAGE_MIRROR_TEST')
      }, 10)
      return
    }
    if (text.includes('IMAGEGEN_TEST')) {
      setTimeout(() => {
        const thread = threads.get(params.threadId) ?? {}
        const tool = thread.dynamicTools?.find(
          (candidate) => candidate.name === 'marveen_image_artifact_register',
        )
        if (!tool) {
          completeTurn(params.threadId, turnId, 'FAKE_IMAGE_TOOL_MISSING')
          return
        }
        const assets = join(params.cwd, 'assets')
        mkdirSync(assets, { recursive: true })
        const relativePath = 'assets/fake-image.png'
        writeFileSync(
          join(params.cwd, relativePath),
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64',
          ),
        )
        write({
          method: 'item/completed',
          params: {
            threadId: params.threadId,
            turnId,
            item: {
              type: 'imageGeneration',
              status: 'completed',
              path: join(process.env.HOME ?? params.cwd, '.codex/generated_images/staging.png'),
            },
          },
        })
        const callId = randomUUID()
        const requestId = `image-${callId}`
        const argumentsValue = { workspaceRelativePath: relativePath }
        pendingDynamicCalls.set(requestId, {
          threadId: params.threadId,
          turnId,
          callId,
          tool: tool.name,
          arguments: argumentsValue,
        })
        write({
          id: requestId,
          method: 'item/tool/call',
          params: {
            threadId: params.threadId,
            turnId,
            callId,
            namespace: null,
            tool: tool.name,
            arguments: argumentsValue,
          },
        })
      }, 10)
      return
    }
    if (text.includes('DYNAMIC_TOOL_TEST')) {
      setTimeout(() => {
        const thread = threads.get(params.threadId) ?? {}
        const tool = thread.dynamicTools?.find(
          (candidate) => candidate.name === 'marveen_agent_message_send',
        )
        if (!tool) {
          completeTurn(params.threadId, turnId, 'FAKE_DYNAMIC_TOOL_MISSING')
          return
        }
        const callId = randomUUID()
        const requestId = `dynamic-${callId}`
        const argumentsValue = {
          to: 'bela',
          // {CODE} / {CODE_SPACED}: the verification code of this thread, as a leaking model would repeat it
          content: withCode(params.threadId, process.env.FAKE_CODEX_DYNAMIC_CONTENT ?? 'DYNAMIC_TOOL_DELIVERY_OK'),
        }
        pendingDynamicCalls.set(requestId, {
          threadId: params.threadId,
          turnId,
          callId,
          tool: tool.name,
          arguments: argumentsValue,
        })
        write({
          method: 'item/started',
          params: {
            threadId: params.threadId,
            turnId,
            item: {
              type: 'dynamicToolCall',
              id: callId,
              namespace: null,
              tool: tool.name,
              arguments: argumentsValue,
              status: 'inProgress',
            },
          },
        })
        write({
          id: requestId,
          method: 'item/tool/call',
          params: {
            threadId: params.threadId,
            turnId,
            callId,
            namespace: null,
            tool: tool.name,
            arguments: argumentsValue,
          },
        })
      }, 10)
      return
    }
    if (text.includes('APPROVAL_TEST')) {
      setTimeout(() => {
        const requestId = 'reusable-approval-request-id'
        pendingApprovalCalls.set(requestId, {
          threadId: params.threadId,
          turnId,
        })
        write({
          id: requestId,
          method: process.env.FAKE_CODEX_APPROVAL_METHOD ?? 'item/commandExecution/requestApproval',
          params: {
            threadId: params.threadId,
            turnId,
            command: ['node', '-e', 'process.stdout.write("approval-canary")'],
            cwd: params.cwd,
            reason: 'Deterministic Bridge approval regression test',
          },
        })
      }, 10)
      return
    }
    if (text.includes('ECHO_CODE')) {
      // A model that repeats the verification code in its answer, plain, spaced and upper-case
      setTimeout(() => completeTurn(params.threadId, turnId, withCode(params.threadId, 'FAKE_CODEX_OK:ECHO_CODE plain={CODE} spaced={CODE_SPACED} upper={CODE_UPPER}')), 10)
      return
    }
    setTimeout(() => {
      completeTurn(params.threadId, turnId, `FAKE_CODEX_OK:${taskText(text).slice(0, 80)}`)
    }, 10)
    return
  }
  if (method === 'turn/interrupt') {
    if (process.env.FAKE_CODEX_INTERRUPT_FAILS === '1') {
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'interrupt failed' } })
      return
    }
    if (process.env.FAKE_CODEX_INTERRUPT_NO_COMPLETION === '1') {
      // acknowledged, but the turn never reports completion
      respond(id, {})
      return
    }
    if (process.env.FAKE_CODEX_INTERRUPT_FAILS === 'noturn') {
      // what Codex 0.171.0 answers for a turn that has already finished
      write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'no active turn to interrupt' } })
      return
    }
    respond(id, {})
    setTimeout(() => {
      write({
        method: 'turn/completed',
        params: {
          threadId: params.threadId,
          turn: { id: params.turnId, status: 'interrupted' },
        },
      })
    }, 5)
    return
  }
  respond(id, {})
})
