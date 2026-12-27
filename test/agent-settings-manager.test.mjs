import './helpers/fake-codex-env.mjs'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentSettingsManager } from '../src/agent-settings-manager.mjs'
import { loadServiceConfig } from '../src/config.mjs'
import { CodexAppServerRuntime } from '../src/codex-app-server-runtime.mjs'

function privateFile(path, value) {
  writeFileSync(path, value, { mode: 0o600 })
  chmodSync(path, 0o600)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-agent-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { mode: 0o700 })
  privateFile(join(root, 'admin.token'), 'a'.repeat(40))
  privateFile(join(root, 'inbound.token'), 'b'.repeat(40))
  privateFile(join(root, 'outbound.token'), 'c'.repeat(40))
  const configPath = join(root, 'config.json')
  privateFile(configPath, `${JSON.stringify({
    version: 1,
    systemId: 'codex',
    listen: { host: '127.0.0.1', port: 3431 },
    storage: { database: './state.sqlite3' },
    codex: {
      binary: process.execPath,
      expectedVersion: '0.171.0',
      runtimeRoot: workspace,
      imageGenerationRequired: false,
    },
    admin: { tokenFile: './admin.token' },
    agents: [{
      id: 'programozo',
      displayName: 'Codex programozó',
      model: 'gpt-5.6-terra',
      workspacePath: workspace,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'manual',
      reasoningEffort: 'high',
      developerInstructions: 'Eredeti fejlesztői szerepkör.',
      federationPeer: 'marveen',
    }],
    peers: [{
      id: 'marveen',
      baseUrl: 'http://127.0.0.1:3420',
      inboundTokenFile: './inbound.token',
      outboundTokenFile: './outbound.token',
    }],
  }, null, 2)}\n`)
  const config = loadServiceConfig(configPath)
  const calls = []
  const runtime = {
    availableModels: new Set(["gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"]),
    selectableModels() {
      return config.codex.allowedModels.filter((model) => this.availableModels.has(model))
    },
    assertModelSelectable(model) {
      if (!config.codex.allowedModels.includes(model)) {
        throw Object.assign(new Error('model not allowed'), { code: 'model_not_allowed', status: 400 })
      }
      if (!this.availableModels.has(model)) {
        throw Object.assign(new Error('model unavailable'), { code: 'model_unavailable', status: 409 })
      }
    },
    isReady() {
      return true
    },
    async reconfigureAgent(agent) {
      calls.push(structuredClone(agent))
    },
  }
  const manager = new AgentSettingsManager({
    configPath,
    config,
    runtime,
    clock: () => 1_785_600_000_000 + calls.length,
  })
  return { root, configPath, config, runtime, calls, manager }
}

test('settings update is atomic, private, audited and restarts with a new role', async (t) => {
  const env = fixture(t)
  const result = await env.manager.update({
    actor: 'Istvan',
    model: 'gpt-5.6-sol',
    developerInstructions: 'Marketingstratéga szerepkör, ellenőrzött utasításokkal.',
    reasoningEffort: 'xhigh',
    confirm: true,
  })
  assert.equal(result.settings.reasoningEffort, 'xhigh')
  assert.equal(result.settings.model, 'gpt-5.6-sol')
  assert.equal(result.settings.developerInstructions, 'Marketingstratéga szerepkör, ellenőrzött utasításokkal.')
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].reasoningEffort, 'xhigh')
  assert.equal(env.calls[0].model, 'gpt-5.6-sol')
  assert.equal(env.config.agents[0].reasoningEffort, 'xhigh')
  assert.equal(JSON.parse(readFileSync(env.configPath)).agents[0].reasoningEffort, 'xhigh')
  assert.equal(env.manager.backups().length, 1)
  const audit = env.manager.audit()
  assert.equal(audit.length, 1)
  assert.equal(audit[0].actor, 'Istvan')
  assert.equal(audit[0].authenticatedAs, 'admin-token')
  assert.deepEqual(audit[0].changes.model, {
    before: 'gpt-5.6-terra',
    after: 'gpt-5.6-sol',
  })
  assert.equal(audit[0].changes.reasoningEffort.before, 'high')
  assert.doesNotMatch(JSON.stringify(audit), /Marketingstratéga|Eredeti fejlesztői/)
})

test('empty roles, invalid efforts and missing confirmation fail without mutation', async (t) => {
  const env = fixture(t)
  const before = readFileSync(env.configPath)
  await assert.rejects(
    env.manager.update({ actor: 'Istvan', model: 'gpt-5.6-terra', developerInstructions: '  ', reasoningEffort: 'high', confirm: true }),
    { code: 'invalid_developer_instructions' },
  )
  await assert.rejects(
    env.manager.update({ actor: 'Istvan', model: 'gpt-5.6-terra', developerInstructions: 'Szerep', reasoningEffort: 'ultra', confirm: true }),
    { code: 'invalid_reasoning_effort' },
  )
  await assert.rejects(
    env.manager.update({ actor: 'Istvan', model: 'gpt-5.6-terra', developerInstructions: 'Szerep', reasoningEffort: 'low' }),
    { code: 'confirmation_required' },
  )
  await assert.rejects(
    env.manager.update({
      actor: 'Istvan',
      model: 'gpt-5.6-terra',
      developerInstructions: 'Eredeti fejlesztői szerepkör.',
      reasoningEffort: 'high',
      confirm: true,
    }),
    { code: 'no_change' },
  )
  assert.deepEqual(readFileSync(env.configPath), before)
  assert.equal(env.calls.length, 0)
  assert.deepEqual(env.manager.audit(), [])
})

test('arbitrary and unavailable models fail before backup, config write or restart', async (t) => {
  const env = fixture(t)
  const before = readFileSync(env.configPath)
  await assert.rejects(env.manager.update({
    actor: 'Istvan',
    model: '../../arbitrary',
    developerInstructions: 'Új szerep.',
    reasoningEffort: 'high',
    confirm: true,
  }), { code: 'invalid_model' })
  await assert.rejects(env.manager.update({
    actor: 'Istvan',
    model: 'gpt-5.5',
    developerInstructions: 'Új szerep.',
    reasoningEffort: 'high',
    confirm: true,
  }), { code: 'model_not_allowed' })
  env.runtime.availableModels.delete('gpt-5.6-sol')
  await assert.rejects(env.manager.update({
    actor: 'Istvan',
    model: 'gpt-5.6-sol',
    developerInstructions: 'Új szerep.',
    reasoningEffort: 'high',
    confirm: true,
  }), { code: 'model_unavailable' })
  assert.deepEqual(readFileSync(env.configPath), before)
  assert.equal(env.calls.length, 0)
  assert.equal(env.manager.backups().length, 0)
  assert.deepEqual(env.manager.audit(), [])
})

test('restore returns to the previous settings and creates an undo backup', async (t) => {
  const env = fixture(t)
  await env.manager.update({
    actor: 'Istvan',
    model: 'gpt-5.6-sol',
    developerInstructions: 'Új szerepkör.',
    reasoningEffort: 'low',
    confirm: true,
  })
  await assert.rejects(env.manager.restore({ actor: 'Istvan', confirm: true }), (error) => error.code === 'if_match_required' && error.status === 428)
  const restored = await env.manager.restore({ actor: 'Istvan', confirm: true }, { ifMatch: `"${env.manager.generation()}"` })
  assert.equal(restored.settings.developerInstructions, 'Eredeti fejlesztői szerepkör.')
  assert.equal(restored.settings.reasoningEffort, 'high')
  assert.equal(restored.settings.model, 'gpt-5.6-terra')
  assert.equal(env.calls.length, 2)
  assert.equal(env.manager.backups().length, 2)
  assert.equal(env.manager.audit()[0].action, 'restore')
})

test('runtime restart failure restores the configuration and records failure', async (t) => {
  const env = fixture(t)
  env.runtime.reconfigureAgent = async () => {
    const error = new Error('restart failed')
    error.code = 'runtime_restart_failed'
    throw error
  }
  const before = readFileSync(env.configPath)
  await assert.rejects(env.manager.update({
    actor: 'Istvan',
    model: 'gpt-5.6-sol',
    developerInstructions: 'Nem maradhat meg.',
    reasoningEffort: 'medium',
    confirm: true,
  }), { code: 'runtime_restart_failed' })
  assert.deepEqual(readFileSync(env.configPath), before)
  assert.equal(env.config.agents[0].reasoningEffort, 'high')
  const [audit] = env.manager.audit()
  assert.equal(audit.outcome, 'failed_rolled_back')
  assert.deepEqual(audit.changes.model, {
    before: 'gpt-5.6-terra',
    after: 'gpt-5.6-sol',
  })
  assert.equal(audit.rollbackRuntimeReady, true)
})

function reconfigureFixture(t, agents) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-040-reconfigure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const withWorkspaces = agents.map((agent) => {
    const workspacePath = join(root, `ws-${agent.id}`)
    mkdirSync(workspacePath)
    return { sandboxMode: 'workspace-write', networkEnabled: false, ...agent, workspacePath }
  })
  const runtime = new CodexAppServerRuntime({
    config: { codex: { allowedModels: ['gpt-5.6-terra', 'gpt-5.6-sol'], runtimeRoot: join(root, 'runtime') }, agents: withWorkspaces },
    environment: {},
  })
  const invalidated = []
  runtime.state = { getThread: () => null, invalidateThread: (agentId) => invalidated.push(agentId) }
  runtime.approvals = { list: () => [] }
  let restarts = 0
  runtime.stop = async () => { restarts += 1 }
  runtime.start = async () => { restarts += 1 }
  runtime.assertModelSelectable = () => {}
  runtime.generation = 7
  return { runtime, invalidated, restarts: () => restarts, agents: withWorkspaces }
}

test('0.4.0 reconfiguration changes one agent without restarting the App Server or touching the others', async (t) => {
  const env = reconfigureFixture(t, [
    { id: 'programozo', model: 'gpt-5.6-terra', reasoningEffort: 'high', developerInstructions: 'Régi' },
    { id: 'okoska', model: 'gpt-5.6-terra', reasoningEffort: 'medium', developerInstructions: 'Szöveg' },
  ])
  env.runtime.activeAgents.add('okoska')
  const next = { ...env.agents[0], model: 'gpt-5.6-sol', reasoningEffort: 'xhigh', developerInstructions: 'Új' }
  const result = await env.runtime.reconfigureAgent(next)
  assert.equal(env.restarts(), 0, 'no global stop/start')
  assert.deepEqual(env.invalidated, ['programozo'])
  assert.equal(env.runtime.agents.get('programozo').model, 'gpt-5.6-sol')
  assert.equal(env.runtime.agents.get('programozo').reasoningEffort, 'xhigh')
  assert.deepEqual(env.runtime.agents.get('okoska'), env.agents[1], 'the other agent is unchanged')
  assert.ok(env.runtime.activeAgents.has('okoska'), 'the other agent keeps running')
  assert.deepEqual(result, { agentIds: ['programozo'], agentId: 'programozo', generation: 7 })
})

test('0.4.0 failed reconfiguration (model unavailable) leaves the agent and its thread untouched', async (t) => {
  const env = reconfigureFixture(t, [{ id: 'programozo', model: 'gpt-5.6-terra', reasoningEffort: 'high', developerInstructions: 'Régi' }])
  env.runtime.assertModelSelectable = () => { throw Object.assign(new Error('unavailable'), { code: 'model_unavailable' }) }
  await assert.rejects(env.runtime.reconfigureAgent({ ...env.agents[0], model: 'gpt-5.6-sol' }), { code: 'model_unavailable' })
  assert.equal(env.runtime.agents.get('programozo').model, 'gpt-5.6-terra')
  assert.deepEqual(env.invalidated, [])
  assert.equal(env.restarts(), 0)
  await assert.rejects(
    env.runtime.reconfigureAgent({ ...env.agents[0], readOnlyRoots: ['/'] }),
    (error) => error.code === 'sandbox_config_invalid' && error.status === 400,
  )
  assert.deepEqual(env.runtime.agents.get('programozo'), env.agents[0])
})

test('0.4.0 reconfiguration of a running agent: the turn keeps its thread, the next turn gets a new one', async (t) => {
  const env = reconfigureFixture(t, [{ id: 'programozo', model: 'gpt-5.6-terra', reasoningEffort: 'high', developerInstructions: 'Régi' }])
  env.runtime.activeAgents.add('programozo')
  env.runtime.approvals = { list: () => [{ approvalId: 'pending' }] }
  await env.runtime.reconfigureAgent({ ...env.agents[0], reasoningEffort: 'medium' })
  assert.deepEqual(env.invalidated, [], 'the running turn thread is not invalidated under it')
  assert.equal(env.runtime.agents.get('programozo').reasoningEffort, 'medium')
  assert.equal(env.restarts(), 0)
})

test('0.4.0 an agent with a running turn cannot be archived (removed from the set)', async (t) => {
  const env = reconfigureFixture(t, [
    { id: 'programozo', model: 'gpt-5.6-terra', reasoningEffort: 'high', developerInstructions: 'A' },
    { id: 'okoska', model: 'gpt-5.6-terra', reasoningEffort: 'high', developerInstructions: 'B' },
  ])
  env.runtime.activeAgents.add('okoska')
  await assert.rejects(env.runtime.applyAgents([env.agents[0]]), (error) => error.code === 'runtime_busy' && error.status === 409)
  assert.ok(env.runtime.agents.has('okoska'))
  env.runtime.activeAgents.clear()
  await env.runtime.applyAgents([env.agents[0]])
  assert.equal(env.runtime.agents.has('okoska'), false)
})

test('GPT-6.1 Sol medium and high are available while none is rejected atomically', async (t) => {
  const env = fixture(t)
  const first = await env.manager.update({
    actor: 'Istvan', model: 'gpt-6.1-sol', developerInstructions: 'Codex programozó',
    reasoningEffort: 'medium', confirm: true,
  })
  assert.equal(first.settings.model, 'gpt-6.1-sol')
  assert.equal(first.settings.reasoningEffort, 'medium')
  assert.deepEqual(first.settings.effortsByModel['gpt-6.1-sol'], ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(first.settings.effortsByModel['gpt-6-luna'].includes('none'), true)
  await env.manager.update({
    actor: 'Istvan', model: 'gpt-6.1-sol', developerInstructions: 'Codex programozó',
    reasoningEffort: 'high', confirm: true,
  })
  const unchanged = readFileSync(env.configPath)
  await assert.rejects(env.manager.update({
    actor: 'Istvan', model: 'gpt-6.1-sol', developerInstructions: 'Codex programozó',
    reasoningEffort: 'none', confirm: true,
  }), { code: 'unsupported_model_effort' })
  assert.deepEqual(readFileSync(env.configPath), unchanged)
  assert.equal(env.manager.backups().length, 2)
  assert.equal(env.calls.length, 2)
})

test('restore never brings back network, connectors or web search that were removed after the backup (security audit run-1)', async (t) => {
  const env = fixture(t)
  const withAuthority = JSON.parse(readFileSync(env.configPath, 'utf8'))
  // web search and connectors never together: the connector authority is checked here, web search below
  Object.assign(withAuthority.agents[0], {
    networkEnabled: true,
    readOnlyRoots: [env.root],
    appTools: [{ connectorId: 'connector_2128aebfecb84f64a069897515042a44', slug: 'gmail', actions: ['read_email', 'send_email'] }],
  })
  privateFile(env.configPath, `${JSON.stringify(withAuthority, null, 2)}\n`)
  const first = new AgentSettingsManager({ configPath: env.configPath, config: loadServiceConfig(env.configPath), runtime: env.runtime, clock: () => 1_785_600_000_000 })
  // An API change made while the agent still had the authority: its backup holds that authority.
  await first.update({ actor: 'Istvan', model: 'gpt-5.6-sol', developerInstructions: 'Új szerepkör.', reasoningEffort: 'low', confirm: true })
  // The operator then removes the authority outside the API and restarts.
  const hardened = JSON.parse(readFileSync(env.configPath, 'utf8'))
  Object.assign(hardened.agents[0], { networkEnabled: false, webSearchEnabled: false, appTools: [], readOnlyRoots: [] })
  privateFile(env.configPath, `${JSON.stringify(hardened, null, 2)}\n`)
  const manager = new AgentSettingsManager({ configPath: env.configPath, config: loadServiceConfig(env.configPath), runtime: env.runtime, clock: () => 1_785_600_000_100 })
  const restored = await manager.restore({ actor: 'Istvan', confirm: true }, { ifMatch: manager.generation() })
  assert.equal(restored.settings.model, 'gpt-5.6-terra', 'the API-managed fields come back')
  assert.equal(restored.settings.developerInstructions, 'Eredeti fejlesztői szerepkör.')
  const onDisk = JSON.parse(readFileSync(env.configPath, 'utf8')).agents[0]
  assert.equal(onDisk.networkEnabled, false)
  assert.equal(onDisk.webSearchEnabled, false)
  assert.deepEqual(onDisk.appTools, [])
  assert.deepEqual(onDisk.readOnlyRoots, [])
  const reconfigured = env.calls.at(-1)
  assert.equal(reconfigured.networkEnabled, false)
  assert.deepEqual(reconfigured.appTools ?? [], [])
  assert.equal(reconfigured.webSearchEnabled ?? false, false)
})

test('restore refuses a backup with a different set of agents', async (t) => {
  const env = fixture(t)
  await env.manager.update({ actor: 'Istvan', model: 'gpt-5.6-sol', developerInstructions: 'Új szerepkör.', reasoningEffort: 'low', confirm: true })
  const current = JSON.parse(readFileSync(env.configPath, 'utf8'))
  current.agents[0].id = 'okoska'
  privateFile(env.configPath, `${JSON.stringify(current, null, 2)}\n`)
  const manager = new AgentSettingsManager({ configPath: env.configPath, config: loadServiceConfig(env.configPath), runtime: env.runtime, clock: () => 1_785_600_000_100 })
  await assert.rejects(manager.restore({ actor: 'Istvan', confirm: true }, { ifMatch: manager.generation() }), (error) => error.code === 'agent_set_changed')
  assert.equal(JSON.parse(readFileSync(env.configPath, 'utf8')).agents[0].id, 'okoska')
})

test('restore never brings back web search that was removed after the backup', async (t) => {
  const env = fixture(t)
  const withWeb = JSON.parse(readFileSync(env.configPath, 'utf8'))
  Object.assign(withWeb.agents[0], { webSearchEnabled: true, appTools: [] })
  privateFile(env.configPath, `${JSON.stringify(withWeb, null, 2)}\n`)
  const first = new AgentSettingsManager({ configPath: env.configPath, config: loadServiceConfig(env.configPath), runtime: env.runtime, clock: () => 1_785_600_000_000 })
  await first.update({ actor: 'Istvan', model: 'gpt-5.6-sol', developerInstructions: 'Új szerepkör.', reasoningEffort: 'low', confirm: true })
  const hardened = JSON.parse(readFileSync(env.configPath, 'utf8'))
  hardened.agents[0].webSearchEnabled = false
  privateFile(env.configPath, `${JSON.stringify(hardened, null, 2)}\n`)
  const manager = new AgentSettingsManager({ configPath: env.configPath, config: loadServiceConfig(env.configPath), runtime: env.runtime, clock: () => 1_785_600_000_100 })
  await manager.restore({ actor: 'Istvan', confirm: true }, { ifMatch: manager.generation() })
  assert.equal(JSON.parse(readFileSync(env.configPath, 'utf8')).agents[0].webSearchEnabled, false)
  assert.equal(env.calls.at(-1).webSearchEnabled ?? false, false)
})
