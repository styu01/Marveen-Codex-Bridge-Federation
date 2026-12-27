import { isTaskTurn } from './helpers/fake-codex-env.mjs'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { CodexAppServerRuntime } from '../src/codex-app-server-runtime.mjs'
import { CodexRuntimeState } from '../src/codex-runtime-state.mjs'
import { FederationDurabilityStore } from '../src/durability-store.mjs'

const betterSqlite3Path = process.env.MARVEEN_CODEX_BRIDGE_BETTER_SQLITE3_PATH
if (!betterSqlite3Path) throw new Error('production better-sqlite3 path is required')

const fakeCodex = resolve('test/fixtures/fake-codex-app-server.mjs')

function setup(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codex-phase4-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runtimeRoot = join(root, 'runtime')
  const workspacePath = join(root, 'workspace')
  mkdirSync(runtimeRoot)
  mkdirSync(workspacePath)
  const database = join(root, 'state', 'federation.sqlite3')
  const migrationStore = new FederationDurabilityStore(database, {
    driver: 'better-sqlite3',
    betterSqlite3Path,
  })
  migrationStore.migrate()
  migrationStore.close()
  const protocolLog = join(root, 'protocol.jsonl')
  const agent = {
    id: 'programozo',
    displayName: 'Programozó',
    model: 'gpt-5.6-terra',
    capabilitySummary: 'Teszt agent',
    workspacePath,
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    reasoningEffort: 'high',
    networkEnabled: false,
    developerInstructions: 'Phase 4 runtime test.',
    ...overrides.agent,
  }
  const config = {
    storage: { database },
    codex: {
      binary: fakeCodex,
      expectedVersion: '0.171.0',
      runtimeRoot,
      allowedModels: ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"],
      startupTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      turnTimeoutMs: 5_000,
      ...overrides.codex,
    },
    agents: [agent],
  }
  const environment = {
    ...process.env,
    NODE_OPTIONS: '--no-warnings',
    FAKE_CODEX_PROTOCOL_LOG: protocolLog,
    ...overrides.environment,
  }
  const create = (nextConfig = config, nextEnvironment = environment) => (
    new CodexAppServerRuntime({
      config: nextConfig,
      environment: nextEnvironment,
      betterSqlite3Path,
    })
  )
  return { root, database, protocolLog, config, environment, create }
}

function protocol(path) {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

test('real App Server protocol handshake and persistent idempotent run succeed', async (t) => {
  const env = setup(t)
  const runtime = env.create()
  await runtime.start()
  t.after(() => runtime.stop())
  assert.equal(runtime.isReady(), true)
  assert.equal(runtime.manifestAgents()[0].id, 'programozo')
  assert.equal(runtime.manifestAgents()[0].model, 'gpt-5.6-terra')
  assert.equal(runtime.manifestAgents()[0].reasoningEffort, 'high')
  assert.deepEqual(runtime.selectableModels(), ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"])
  assert.equal(runtime.assertModelSelectable('gpt-5.6-sol'), 'gpt-5.6-sol')
  assert.throws(
    () => runtime.assertModelSelectable('gpt-5.5'),
    (error) => error.code === 'model_not_allowed' && error.status === 400,
  )
  const first = await runtime.run({
    agentId: 'programozo',
    prompt: 'PHASE4_RUNTIME_OK',
    context: { test: 'handshake' },
    idempotencyKey: 'phase4-run-1',
  })
  assert.match(first.response, /^FAKE_CODEX_OK:PHASE4_RUNTIME_OK/)
  assert.equal(first.duplicate, false)
  const duplicate = await runtime.run({
    agentId: 'programozo',
    prompt: 'PHASE4_RUNTIME_OK',
    context: { test: 'handshake' },
    idempotencyKey: 'phase4-run-1',
  })
  assert.equal(duplicate.runId, first.runId)
  assert.equal(duplicate.response, first.response)
  assert.equal(duplicate.duplicate, true)
  const messages = protocol(env.protocolLog)
  assert.equal(messages.filter(isTaskTurn).length, 1)
  assert.equal(
    messages.find((item) => item.method === 'thread/start')
      .params.config.model_reasoning_effort,
    'high',
  )
  // 0.3.6: the agent runs under its own permission profile; the legacy sandbox fields (which replace the
  // profile with a whole-disk-readable policy) are never sent.
  const threadStart = messages.find((item) => item.method === 'thread/start').params
  const turnStart = messages.find(isTaskTurn).params
  assert.equal('sandbox' in threadStart, false)
  assert.equal('sandboxPolicy' in turnStart, false)
  assert.equal(threadStart.config.default_permissions, 'marveen_bridge_programozo')
  const filesystem = threadStart.config.permissions.marveen_bridge_programozo.filesystem
  assert.equal(filesystem[':minimal'], 'read')
  assert.equal(filesystem[':workspace_roots'], 'read', 'a read-only agent gets a read-only workspace')
  assert.equal(threadStart.config.shell_environment_policy.inherit, 'core')
})

test('a thread is resumed inside its App Server session only; an App Server restart or a new Bridge process opens a new thread (0.3.8, audit run-4)', async (t) => {
  const env = setup(t)
  const firstRuntime = env.create()
  await firstRuntime.start()
  await firstRuntime.run({
    agentId: 'programozo',
    prompt: 'THREAD_BEFORE_RESTART',
    context: {},
    idempotencyKey: 'thread-before',
  })
  // the same App Server session: the thread is resumed
  await firstRuntime.run({
    agentId: 'programozo',
    prompt: 'THREAD_SAME_SESSION',
    context: {},
    idempotencyKey: 'thread-same-session',
  })
  let messages = protocol(env.protocolLog)
  assert.equal(messages.filter((item) => item.method === 'thread/start').length, 1)
  assert.equal(messages.filter((item) => item.method === 'thread/resume').length, 1)
  const startedId = messages.find((item) => item.method === 'thread/start')
  const resumedId = messages.find((item) => item.method === 'thread/resume')
  assert.equal(resumedId.params.threadId.length > 0, true)
  assert.equal(startedId.params.model, resumedId.params.model)
  // the App Server restarts in the same process: a new thread (audit run-4, world_state of this session only)
  await firstRuntime.stop()
  await firstRuntime.start()
  await firstRuntime.run({
    agentId: 'programozo',
    prompt: 'THREAD_AFTER_APP_SERVER_RESTART',
    context: {},
    idempotencyKey: 'thread-same-process',
  })
  messages = protocol(env.protocolLog)
  assert.equal(messages.filter((item) => item.method === 'thread/start').length, 2)
  assert.equal(messages.filter((item) => item.method === 'thread/resume').length, 1)
  await firstRuntime.stop()

  // a new Bridge process has a new random verification code, so the old thread is not resumed
  const secondRuntime = env.create()
  await secondRuntime.start()
  t.after(() => secondRuntime.stop())
  await secondRuntime.run({
    agentId: 'programozo',
    prompt: 'THREAD_AFTER_RESTART',
    context: {},
    idempotencyKey: 'thread-after',
  })
  messages = protocol(env.protocolLog)
  assert.equal(messages.filter((item) => item.method === 'thread/start').length, 3)
  assert.equal(messages.filter((item) => item.method === 'thread/resume').length, 1)
})

test('crash after turn submission becomes indeterminate and is never replayed', async (t) => {
  const env = setup(t)
  const firstRuntime = env.create()
  await firstRuntime.start()
  await assert.rejects(
    firstRuntime.run({
      agentId: 'programozo',
      prompt: 'CRASH_AFTER_SUBMISSION',
      context: {},
      idempotencyKey: 'crash-run',
    }),
    /exited during a turn/,
  )
  await firstRuntime.stop()

  const secondRuntime = env.create()
  await secondRuntime.start()
  t.after(() => secondRuntime.stop())
  await assert.rejects(
    secondRuntime.run({
      agentId: 'programozo',
      prompt: 'CRASH_AFTER_SUBMISSION',
      context: {},
      idempotencyKey: 'crash-run',
    }),
    (error) => error.code === 'runtime_indeterminate',
  )
  assert.equal(
    protocol(env.protocolLog).filter(isTaskTurn).length,
    1,
  )
  const state = new CodexRuntimeState(env.database, { betterSqlite3Path })
  assert.equal(state.getRun('crash-run').state, 'interrupted_unknown')
  state.close()
})

test('agent configuration drift invalidates the old thread', async (t) => {
  const env = setup(t)
  const firstRuntime = env.create()
  await firstRuntime.start()
  await firstRuntime.run({
    agentId: 'programozo',
    prompt: 'CONFIG_HIGH',
    context: {},
    idempotencyKey: 'config-high',
  })
  await firstRuntime.stop()

  const changedConfig = {
    ...env.config,
    agents: [{
      ...env.config.agents[0],
      reasoningEffort: 'xhigh',
    }],
  }
  const secondRuntime = env.create(changedConfig)
  await secondRuntime.start()
  t.after(() => secondRuntime.stop())
  await secondRuntime.run({
    agentId: 'programozo',
    prompt: 'CONFIG_XHIGH',
    context: {},
    idempotencyKey: 'config-xhigh',
  })
  const messages = protocol(env.protocolLog)
  assert.equal(messages.filter((item) => item.method === 'thread/start').length, 2)
  assert.equal(messages.filter((item) => item.method === 'thread/resume').length, 0)
  assert.equal(
    messages.filter((item) => item.method === 'thread/start')[1]
      .params.config.model_reasoning_effort,
    'xhigh',
  )
})

test('all approval requests are deterministically declined in Phase 4', async (t) => {
  const env = setup(t)
  const runtime = env.create()
  await runtime.start()
  t.after(() => runtime.stop())
  const result = await runtime.run({
    agentId: 'programozo',
    prompt: 'APPROVAL_TEST',
    context: {},
    idempotencyKey: 'approval-decline',
  })
  assert.equal(result.response, 'FAKE_APPROVAL_RESULT:decline')
})

test('version, login and model incompatibility each fail closed', async (t) => {
  const badVersion = setup(t, {
    environment: { FAKE_CODEX_VERSION: '0.146.0' },
  })
  await assert.rejects(
    badVersion.create().start(),
    (error) => error.code === 'codex_version_mismatch',
  )

  const loggedOut = setup(t, {
    environment: { FAKE_CODEX_LOGGED_OUT: '1' },
  })
  await assert.rejects(
    loggedOut.create().start(),
    (error) => error.code === 'auth_required',
  )

  const missingModel = setup(t, {
    environment: { FAKE_CODEX_NO_TERRA: '1' },
  })
  await assert.rejects(
    missingModel.create().start(),
    (error) => error.code === 'model_unavailable',
  )
})

test('0.4.0 NEEDS_RECONCILIATION: an uncertain turn is listed, an operator records the outcome once, it is still never replayed', async (t) => {
  const env = setup(t)
  const first = env.create()
  await first.start()
  await assert.rejects(first.run({ agentId: 'programozo', prompt: 'CRASH_AFTER_SUBMISSION', context: {}, idempotencyKey: 'uncertain-run' }), /exited during a turn/)
  await first.stop()
  const second = env.create()
  await second.start()
  t.after(() => second.stop())
  const pending = second.listRuns({ needsReconciliation: true })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].needsReconciliation, true)
  assert.equal(pending[0].state, 'interrupted_unknown')
  assert.throws(() => second.reconcileRun({ runId: pending[0].runId, actor: 'BELA', outcome: 'replay_now' }), (error) => error.code === 'invalid_outcome')
  const reconciled = second.reconcileRun({ runId: pending[0].runId, actor: 'BELA', outcome: 'resubmitted_manually', note: 'Kezzel ujrakuldve' })
  assert.equal(reconciled.needsReconciliation, false)
  assert.deepEqual({ by: reconciled.reconciliation.by, outcome: reconciled.reconciliation.outcome }, { by: 'BELA', outcome: 'resubmitted_manually' })
  assert.deepEqual(second.listRuns({ needsReconciliation: true }), [])
  assert.throws(() => second.reconcileRun({ runId: pending[0].runId, actor: 'BELA', outcome: 'abandoned' }), (error) => error.code === 'not_reconcilable' && error.status === 409)
  await assert.rejects(
    second.run({ agentId: 'programozo', prompt: 'CRASH_AFTER_SUBMISSION', context: {}, idempotencyKey: 'uncertain-run' }),
    (error) => error.code === 'runtime_indeterminate',
  )
  assert.equal(protocol(env.protocolLog).filter(isTaskTurn).length, 1)
})
