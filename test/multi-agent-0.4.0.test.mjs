import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentSettingsManager } from '../src/agent-settings-manager.mjs'
import { loadServiceConfig } from '../src/config.mjs'
import { FederationDurabilityStore } from '../src/durability-store.mjs'
import { FederationInboxOrchestrator } from '../src/inbox-orchestrator.mjs'
import { MockCodexRuntime } from '../src/mock-runtime.mjs'
import { SkillLibrary } from '../src/skill-library.mjs'
import { FederationBridgeService } from '../src/service.mjs'

const ADMIN = 'admin-token-0400-000000000000000000000001'
const INBOUND = 'inbound-token-0400-0000000000000000000001'
const OUTBOUND = 'outbound-token-0400-000000000000000000001'

function root(t) {
  const path = mkdtempSync(join(tmpdir(), 'bridge-040-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function writeConfig(dir, overrides = {}) {
  const token = (name, value) => {
    writeFileSync(join(dir, name), `${value}\n`, { mode: 0o600 })
    chmodSync(join(dir, name), 0o600)
  }
  token('admin.token', ADMIN)
  token('inbound.token', INBOUND)
  token('outbound.token', OUTBOUND)
  mkdirSync(join(dir, 'runtime'), { recursive: true })
  mkdirSync(join(dir, 'ws-programozo'), { recursive: true })
  const input = {
    version: 1,
    systemId: 'codex',
    listen: { host: '127.0.0.1', port: 0 },
    storage: { database: './state/federation.sqlite3' },
    codex: { binary: process.execPath, expectedVersion: '0.171.0', runtimeRoot: join(dir, 'runtime') },
    admin: { tokenFile: './admin.token' },
    limits: { maxAgents: 3, maxConcurrentTurns: 2, maxQueuedPerAgent: 2, maxQueuedTotal: 3 },
    agents: [{
      id: 'programozo',
      displayName: 'Programozó',
      model: 'gpt-5.6-terra',
      workspacePath: join(dir, 'ws-programozo'),
      sandboxMode: 'workspace-write',
      approvalPolicy: 'manual',
      reasoningEffort: 'high',
      developerInstructions: 'Programozó utasítás',
    }],
    peers: [{ id: 'marveen', baseUrl: 'http://127.0.0.1:9', inboundTokenFile: './inbound.token', outboundTokenFile: './outbound.token' }],
    ...overrides,
  }
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(input, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
  return { path, input }
}

async function startAdmin(t, overrides = {}) {
  const dir = root(t)
  const { path } = writeConfig(dir, overrides)
  const config = loadServiceConfig(path)
  const runtime = new MockCodexRuntime({ agents: config.agents })
  runtime.extraModels = ['gpt-5.6-sol']
  const settingsManager = new AgentSettingsManager({ configPath: path, config, runtime, agentsRoot: join(dir, 'agents'), skillLibrary: new SkillLibrary({ root: join(dir, 'skill-library') }) })
  const service = new FederationBridgeService({ config, runtime, driver: 'builtin', autoWorkers: false, settingsManager })
  const endpoint = await service.start()
  t.after(async () => { if (service.server.listening) await service.stop() })
  const call = async (method, path, { body, key, ifMatch, token = ADMIN } = {}) => {
    const headers = { authorization: `Bearer ${token}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (key) headers['idempotency-key'] = key
    if (ifMatch) headers['if-match'] = ifMatch
    const response = await fetch(`${endpoint.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, headers: response.headers, body: await response.json() }
  }
  const generation = async () => (await call('GET', '/v1/agents')).body.data.generation
  return { dir, path, config, runtime, service, call, generation, settingsManager }
}

const okoska = {
  actor: 'BELA',
  agentId: 'okoska',
  displayName: 'Codex Okoska',
  model: 'gpt-5.6-terra',
  reasoningEffort: 'medium',
  developerInstructions: '# Okoska\n\nMagyar szövegírás.',
  capabilitySummary: 'Magyar szövegírás, fordítás.',
}

// ---------------------------------------------------------------- admin API: concurrency control

test('0.4.0 admin: mutations require Idempotency-Key and If-Match; a stale generation is refused (412)', async (t) => {
  const env = await startAdmin(t)
  const listed = await env.call('GET', '/v1/agents')
  assert.equal(listed.status, 200)
  assert.equal(listed.headers.get('etag'), `"${listed.body.data.generation}"`)
  assert.equal((await env.call('POST', '/v1/agents', { body: okoska, ifMatch: listed.body.data.generation })).status, 428)
  assert.equal((await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-1' })).status, 428)
  const stale = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-1', ifMatch: 'deadbeef' })
  assert.equal(stale.status, 412)
  assert.equal(stale.body.generation, listed.body.data.generation)
  assert.equal((await env.call('POST', '/v1/agents', { body: okoska, key: 'short', ifMatch: listed.body.data.generation })).status, 428)
  assert.equal((await env.call('GET', '/v1/agents', { token: 'wrong-token-00000000000000000000000000' })).status, 401)
})

test('0.4.0 admin: create makes a private managed workspace with AGENTS.md; a retry replays, a reused key conflicts', async (t) => {
  const env = await startAdmin(t)
  const generation = await env.generation()
  const created = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-1', ifMatch: generation })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const workspace = join(env.dir, 'agents', 'okoska', 'workspace')
  assert.equal(statSync(workspace).mode & 0o777, 0o700)
  assert.equal(readFileSync(join(workspace, 'AGENTS.md'), 'utf8'), '# Okoska\n\nMagyar szövegírás.\n')
  assert.equal(statSync(join(workspace, 'AGENTS.md')).mode & 0o777, 0o600)
  const saved = JSON.parse(readFileSync(env.path, 'utf8')).agents.find((agent) => agent.id === 'okoska')
  assert.deepEqual(
    { workspacePath: saved.workspacePath, workspaceManaged: saved.workspaceManaged, sandboxMode: saved.sandboxMode, networkEnabled: saved.networkEnabled, lifecycle: saved.lifecycle },
    { workspacePath: workspace, workspaceManaged: true, sandboxMode: 'workspace-write', networkEnabled: false, lifecycle: 'active' },
  )
  assert.ok(env.runtime.agents.has('okoska'), 'the runtime received the new agent without a restart')
  const replay = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-1', ifMatch: generation })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.data.replayed, true)
  assert.equal(replay.body.data.generation, created.body.data.generation)
  const conflict = await env.call('POST', '/v1/agents', { body: { ...okoska, agentId: 'masik' }, key: 'create-okoska-1', ifMatch: created.body.data.generation })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error, 'idempotency_key_reused')
  const duplicate = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-2', ifMatch: created.body.data.generation })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.error, 'agent_exists')
})

test('0.4.0 admin: two concurrent changes on the same generation: exactly one wins, nothing is overwritten', async (t) => {
  const env = await startAdmin(t)
  const generation = await env.generation()
  const results = await Promise.all([
    env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'A', reasoningEffort: 'medium' }, key: 'patch-a-00001', ifMatch: generation }),
    env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'B', developerInstructions: 'B utasítása' }, key: 'patch-b-00001', ifMatch: generation }),
  ])
  const statuses = results.map((result) => result.status).sort()
  assert.ok(statuses[0] === 200 && [409, 412].includes(statuses[1]), JSON.stringify(statuses))
  const saved = JSON.parse(readFileSync(env.path, 'utf8')).agents[0]
  const winner = results.find((result) => result.status === 200)
  if (winner === results[0]) {
    assert.equal(saved.reasoningEffort, 'medium')
    assert.equal(saved.developerInstructions, 'Programozó utasítás')
  } else {
    assert.equal(saved.reasoningEffort, 'high')
    assert.equal(saved.developerInstructions, 'B utasítása')
  }
})

test('0.4.0 admin: limit, invalid ids, network switch and unknown fields are refused', async (t) => {
  const env = await startAdmin(t)
  let generation = await env.generation()
  for (const agentId of ['Okoska', '1abc', 'a', 'a'.repeat(33), 'ok/oska', '../x']) {
    const response = await env.call('POST', '/v1/agents', { body: { ...okoska, agentId }, key: `bad-id-${Math.random().toString(36).slice(2, 10)}`, ifMatch: generation })
    assert.equal(response.status, 400, agentId)
  }
  const network = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'A', networkEnabled: true }, key: 'net-on-000001', ifMatch: generation })
  assert.equal(network.body.error, 'network_requires_approval')
  const unknown = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'A', workspacePath: '/' }, key: 'unknown-00001', ifMatch: generation })
  assert.equal(unknown.body.error, 'unknown_field')
  for (const agentId of ['okoska', 'adosensei']) {
    const created = await env.call('POST', '/v1/agents', { body: { ...okoska, agentId }, key: `create-${agentId}-x`, ifMatch: generation })
    assert.equal(created.status, 201)
    generation = created.body.data.generation
  }
  const fourth = await env.call('POST', '/v1/agents', { body: { ...okoska, agentId: 'negyedik' }, key: 'create-negyedik', ifMatch: generation })
  assert.equal(fourth.status, 409)
  assert.equal(fourth.body.error, 'agent_limit_reached')
  assert.equal(existsSync(join(env.dir, 'agents', 'negyedik')), false, 'no folder is left behind')
})

test('0.4.0 admin: archive moves the managed workspace, tombstones the id and the id can never come back', async (t) => {
  const env = await startAdmin(t)
  let generation = await env.generation()
  generation = (await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-1', ifMatch: generation })).body.data.generation
  writeFileSync(join(env.dir, 'agents', 'okoska', 'workspace', 'munka.txt'), 'kesz\n')
  const noConfirm = await env.call('POST', '/v1/agents/okoska/archive', { body: { actor: 'BELA' }, key: 'archive-okoska-0', ifMatch: generation })
  assert.equal(noConfirm.body.error, 'confirmation_required')
  const archived = await env.call('POST', '/v1/agents/okoska/archive', { body: { actor: 'BELA', confirm: true }, key: 'archive-okoska-1', ifMatch: generation })
  assert.equal(archived.status, 200, JSON.stringify(archived.body))
  assert.equal(existsSync(join(env.dir, 'agents', 'okoska', 'workspace')), false)
  assert.match(archived.body.data.audit.archivedWorkspace, /archived-workspace-\d+$/)
  assert.equal(readFileSync(join(archived.body.data.audit.archivedWorkspace, 'munka.txt'), 'utf8'), 'kesz\n')
  const saved = JSON.parse(readFileSync(env.path, 'utf8'))
  assert.deepEqual(saved.agentTombstones, ['okoska'])
  assert.equal(env.runtime.agents.has('okoska'), false)
  const again = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-2', ifMatch: archived.body.data.generation })
  assert.equal(again.status, 409)
  assert.equal(again.body.error, 'agent_id_archived')
  const last = await env.call('POST', '/v1/agents/programozo/archive', { body: { actor: 'BELA', confirm: true }, key: 'archive-last-01', ifMatch: archived.body.data.generation })
  assert.equal(last.body.error, 'last_agent')
  // the external (not managed) programozo workspace would never be moved
  assert.ok(existsSync(join(env.dir, 'ws-programozo')))
})

test('0.4.0 paused agent: stays in the manifest marked, refuses new work with 409, resumes', async (t) => {
  const env = await startAdmin(t)
  const generation = await env.generation()
  const paused = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'BELA', lifecycle: 'paused' }, key: 'pause-prog-01', ifMatch: generation })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.data.audit.action, 'pause')
  const response = await fetch(`${env.service.server.address() && `http://127.0.0.1:${env.service.server.address().port}`}/api/federation/inbox`, {
    method: 'POST',
    headers: { authorization: `Bearer ${INBOUND}`, 'content-type': 'application/json' },
    body: JSON.stringify({ federationVersion: 1, from: 'marveen/bela', to: 'programozo', content: 'feladat', ref: 'paused-1' }),
  })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, 'agent_paused')
  const resumed = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'BELA', lifecycle: 'active' }, key: 'resume-prog-1', ifMatch: paused.body.data.generation })
  assert.equal(resumed.body.data.audit.action, 'resume')
})

// ---------------------------------------------------------------- admission limits

test('0.4.0 admission: per-agent and total queue limits answer 503; a retried accepted message is still a duplicate', async (t) => {
  const env = await startAdmin(t)
  const base = `http://127.0.0.1:${env.service.server.address().port}`
  const send = (to, ref) => fetch(`${base}/api/federation/inbox`, {
    method: 'POST',
    headers: { authorization: `Bearer ${INBOUND}`, 'content-type': 'application/json' },
    body: JSON.stringify({ federationVersion: 1, from: 'marveen/bela', to, content: `feladat ${ref}`, ref }),
  })
  assert.equal((await send('programozo', 'q1')).status, 202)
  assert.equal((await send('programozo', 'q2')).status, 202)
  const full = await send('programozo', 'q3')
  assert.equal(full.status, 503)
  assert.equal(full.headers.get('retry-after'), '60')
  assert.equal((await full.json()).error, 'agent_queue_full')
  const retried = await send('programozo', 'q1')
  assert.equal(retried.status, 202)
  assert.equal((await retried.json()).duplicate, true)
})

test('0.4.0 admission: the total limit counts every agent', (t) => {
  const dir = root(t)
  const store = new FederationDurabilityStore(join(dir, 'db.sqlite3'), { driver: 'builtin' })
  store.migrate()
  t.after(() => store.close())
  const limits = { maxQueuedPerAgent: 2, maxQueuedTotal: 3 }
  const accept = (to, ref) => store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to, content: 'x', ref, limits })
  accept('a', '1')
  accept('a', '2')
  accept('b', '3')
  assert.throws(() => accept('c', '4'), (error) => error.code === 'bridge_queue_full')
  assert.throws(() => accept('a', '5'), (error) => error.code === 'agent_queue_full')
})

// ---------------------------------------------------------------- scheduler

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('0.4.0 scheduler: different agents run in parallel up to the cap, one turn per agent, a long turn blocks nobody', async (t) => {
  const dir = root(t)
  const store = new FederationDurabilityStore(join(dir, 'db.sqlite3'), { driver: 'builtin' })
  store.migrate()
  t.after(() => store.close())
  const gates = new Map()
  const started = []
  const runtime = {
    async run({ agentId, prompt }) {
      started.push(`${agentId}:${prompt}`)
      const gate = deferred()
      gates.set(prompt, gate)
      await gate.promise
      return { runId: `run-${prompt}`, response: `ok ${prompt}`, artifacts: [] }
    },
  }
  const worker = new FederationInboxOrchestrator({ store, runtime, systemId: 'codex', workerId: 'w1', leaseMs: 60_000, maxConcurrentTurns: 3 })
  const add = (to, ref) => store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to, content: ref, ref })
  add('a', 'a1'); add('a', 'a2'); add('b', 'b1'); add('c', 'c1'); add('d', 'd1')
  const first = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started.sort(), ['a:a1', 'b:b1', 'c:c1'], 'three different agents, never a1 and a2 together')
  assert.deepEqual(await worker.tick(), { skipped: true, claimed: 0, completed: 0, retried: 0, failed: 0 }, 'the cap holds')
  gates.get('b1').resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const second = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(started.includes('d:d1'), 'a freed slot goes to the next agent while a1 is still running')
  assert.ok(!started.includes('a:a2'), 'a2 waits for a1')
  gates.get('a1').resolve()
  gates.get('c1').resolve()
  gates.get('d1').resolve()
  await first
  await second
  const third = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(started.includes('a:a2'))
  gates.get('a2').resolve()
  await third
  assert.equal(store.listInbox({ state: 'completed' }).length, 5)
  assert.equal(worker.activeTurns, 0)
})

test('0.4.0 scheduler: paused agents are not claimed; an agent dispatched by another worker is not claimed twice', async (t) => {
  const dir = root(t)
  const store = new FederationDurabilityStore(join(dir, 'db.sqlite3'), { driver: 'builtin' })
  store.migrate()
  t.after(() => store.close())
  store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'a', content: 'x', ref: '1' })
  store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'a', content: 'y', ref: '2' })
  store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'b', content: 'z', ref: '3' })
  const other = store.claimInbox({ workerId: 'other', limit: 1, leaseMs: 60_000, onePerAgent: true })
  assert.equal(other[0].to, 'a')
  const mine = store.claimInbox({ workerId: 'mine', limit: 5, leaseMs: 60_000, onePerAgent: true, excludeAgents: [] })
  assert.deepEqual(mine.map((item) => item.to), ['b'], 'a is busy at the other worker')
  store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'c', content: 'w', ref: '4' })
  const paused = store.claimInbox({ workerId: 'mine', limit: 5, leaseMs: 60_000, onePerAgent: true, excludeAgents: ['c'] })
  assert.deepEqual(paused, [])
})

// ---------------------------------------------------------------- configuration

test('0.4.0 config: agent id rule, tombstones, limits, lifecycle and overlapping workspaces', (t) => {
  const dir = root(t)
  const { path, input } = writeConfig(dir)
  const save = (value) => { writeFileSync(path, JSON.stringify(value), { mode: 0o600 }); chmodSync(path, 0o600) }
  const loaded = loadServiceConfig(path)
  assert.deepEqual(loaded.limits, { maxAgents: 3, maxConcurrentTurns: 2, maxQueuedPerAgent: 2, maxQueuedTotal: 3 })
  assert.equal(loaded.agents[0].lifecycle, 'active')
  assert.equal(loaded.codex.turnTimeoutMs, 3_600_000)
  save({ ...input, limits: undefined })
  assert.deepEqual(loadServiceConfig(path).limits, { maxAgents: 10, maxConcurrentTurns: 3, maxQueuedPerAgent: 20, maxQueuedTotal: 60 })
  mkdirSync(join(dir, 'ws-programozo', '..masik'))
  const bad = [
    [{ ...input, limits: { maxAgents: 11 } }, /limits.maxAgents/],
    [{ ...input, limits: { maxQueuedPerAgent: 30, maxQueuedTotal: 20 } }, /limits.maxQueuedTotal/],
    [{ ...input, agents: [{ ...input.agents[0], id: 'Programozo' }] }, /agent id is invalid/],
    [{ ...input, agents: [{ ...input.agents[0], lifecycle: 'archived' }] }, /lifecycle is invalid/],
    [{ ...input, agentTombstones: ['programozo'] }, /archived agent and cannot be reused/],
    [{ ...input, agents: [input.agents[0], { ...input.agents[0], id: 'masik', workspacePath: join(dir, 'ws-programozo') }] }, /overlaps the workspace/],
    [{ ...input, agents: [input.agents[0], { ...input.agents[0], id: 'masik', workspacePath: join(dir, 'ws-programozo', '..masik') }] }, /overlaps the workspace/],
    [{ ...input, limits: { maxAgents: 1 }, agents: [input.agents[0], { ...input.agents[0], id: 'masik', workspacePath: join(dir, 'runtime') }] }, /between 1 and 1/],
  ]
  for (const [value, pattern] of bad) {
    save(value)
    assert.throws(() => loadServiceConfig(path), pattern)
  }
})

test('0.4.0 admin skills: add to the library, assign with If-Match, unknown or tampered versions refused', async (t) => {
  const env = await startAdmin(t)
  const skill = { actor: 'BELA', name: 'copywriting', version: '1.0.0', description: 'Magyar marketingszöveg első változata.', files: { 'SKILL.md': '# Copywriting\n' } }
  const added = await env.call('POST', '/v1/skills', { body: skill })
  assert.equal(added.status, 201)
  assert.equal((await env.call('POST', '/v1/skills', { body: skill })).status, 200, 'identical upload is idempotent')
  const lint = await env.call('POST', '/v1/skills', { body: { ...skill, name: 'claude-skill', files: { 'SKILL.md': 'Call AskUserQuestion first.' } } })
  assert.equal(lint.status, 422)
  assert.deepEqual(lint.body.lint, [{ path: 'SKILL.md', construct: 'AskUserQuestion' }])
  assert.equal((await env.call('GET', '/v1/skills')).body.data.length, 1)
  let generation = await env.generation()
  const missing = await env.call('PUT', '/v1/agents/programozo/skills', { body: { actor: 'BELA', skills: [{ name: 'copywriting', version: '9.9.9' }] }, key: 'assign-miss-1', ifMatch: generation })
  assert.equal(missing.status, 404)
  const assigned = await env.call('PUT', '/v1/agents/programozo/skills', { body: { actor: 'BELA', skills: [{ name: 'copywriting', version: '1.0.0' }] }, key: 'assign-copy-1', ifMatch: generation })
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body))
  const saved = JSON.parse(readFileSync(env.path, 'utf8')).agents[0].skills
  assert.deepEqual(saved, [{ name: 'copywriting', version: '1.0.0', sha256: added.body.data.sha256 }])
  writeFileSync(join(env.dir, 'skill-library', 'copywriting', '1.0.0', 'files', 'SKILL.md'), 'tampered\n')
  generation = assigned.body.data.generation
  const tampered = await env.call('PUT', '/v1/agents/programozo/skills', { body: { actor: 'BELA', skills: [{ name: 'copywriting', version: '1.0.0' }] }, key: 'assign-copy-2', ifMatch: generation })
  assert.equal(tampered.status, 409)
  assert.equal(tampered.body.error, 'skill_library_tampered')
})

test('0.4.0 config migration: 60-minute turn and lease, explicit limits, lifecycle; source untouched; output loads', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const dir = root(t)
  const { path, input } = writeConfig(dir, { limits: undefined })
  const legacy = { ...input, codex: { ...input.codex, turnTimeoutMs: 2_700_000 }, workers: { runtimeLeaseMs: 2_700_000, intervalMs: 250 } }
  delete legacy.limits
  // a second agent without and a third with its own sender list
  for (const id of ['okoska', 'adosensei']) mkdirSync(join(dir, `ws-${id}`), { recursive: true })
  legacy.agents = [
    ...legacy.agents,
    { ...legacy.agents[0], id: 'okoska', workspacePath: join(dir, 'ws-okoska') },
    { ...legacy.agents[0], id: 'adosensei', workspacePath: join(dir, 'ws-adosensei'), allowedSenders: ['marveen/bela', 'marveen/iris'] },
  ]
  writeFileSync(path, JSON.stringify(legacy, null, 2), { mode: 0o600 })
  chmodSync(path, 0o600)
  const before = readFileSync(path)
  const output = join(dir, 'config-0.4.0.json')
  const stdout = execFileSync(process.execPath, ['scripts/migrate-config-0.4.0.mjs', path, output], { encoding: 'utf8' })
  assert.match(stdout, /PASS: turn 2700000 -> 3600000 ms; lease 2700000 -> 3600000 ms/)
  assert.deepEqual(readFileSync(path), before, 'source unchanged')
  assert.equal(statSync(output).mode & 0o777, 0o600)
  const migrated = loadServiceConfig(output)
  assert.equal(migrated.codex.turnTimeoutMs, 3_600_000)
  assert.equal(migrated.workers.runtimeLeaseMs, 3_600_000)
  assert.deepEqual(migrated.limits, { maxAgents: 10, maxConcurrentTurns: 3, maxQueuedPerAgent: 20, maxQueuedTotal: 60 })
  assert.equal(migrated.agents[0].lifecycle, 'active')
  assert.equal(migrated.agents[0].approvalPolicy, 'never', 'the source had manual; 0.4.0 never escalates')
  assert.match(stdout, /approval never; alerts to bela/)
  assert.deepEqual(migrated.alerts, { to: 'bela', intervalMs: 900_000 })
  assert.equal(migrated.agents[0].developerInstructions, 'Programozó utasítás')
  // allowedSenders written explicitly; an existing list is kept
  const senders = Object.fromEntries(migrated.agents.map((agent) => [agent.id, agent.allowedSenders]))
  assert.deepEqual(senders, {
    programozo: ['marveen/bela', 'marveen/progi', 'marveen/progi2', 'marveen/kisprogi'],
    okoska: ['marveen/bela'],
    adosensei: ['marveen/bela', 'marveen/iris'],
  })
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')).agents[0].allowedSenders, ['marveen/bela', 'marveen/progi', 'marveen/progi2', 'marveen/kisprogi'], 'in the file, not only as a loader default')
  assert.match(stdout, /programozo \(senders marveen\/bela marveen\/progi marveen\/progi2 marveen\/kisprogi\)/)
  assert.throws(() => execFileSync(process.execPath, ['scripts/migrate-config-0.4.0.mjs', path, output], { stdio: 'pipe' }), 'never overwrites an existing output')
})

test('0.4.0 a create that fails after the folder was made removes the folder and leaves the config unchanged', async (t) => {
  const env = await startAdmin(t)
  const before = readFileSync(env.path)
  env.runtime.failApply = true
  const response = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-fail-01', ifMatch: await env.generation() })
  assert.equal(response.status, 503)
  assert.equal(existsSync(join(env.dir, 'agents', 'okoska')), false, 'no half-created workspace is left behind')
  assert.deepEqual(readFileSync(env.path), before)
  env.runtime.failApply = false
  const retry = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-fail-02', ifMatch: await env.generation() })
  assert.equal(retry.status, 201, 'a retry succeeds')
})

test('0.4.0 scheduler: a tick never claims more than the free slots; a paused agent\'s waiting task is closed with a failure reply', async (t) => {
  const dir = root(t)
  const store = new FederationDurabilityStore(join(dir, 'db.sqlite3'), { driver: 'builtin' })
  store.migrate()
  t.after(() => store.close())
  const gates = new Map()
  const started = []
  const runtime = { async run({ agentId, prompt }) { started.push(agentId); const gate = deferred(); gates.set(prompt, gate); await gate.promise; return { runId: prompt, response: 'ok', artifacts: [] } } }
  const paused = new Set(['p'])
  const worker = new FederationInboxOrchestrator({ store, runtime, systemId: 'codex', workerId: 'w', leaseMs: 60_000, maxConcurrentTurns: 3, pausedAgents: () => [...paused] })
  const add = (to, ref) => store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to, content: ref, ref })
  const p1 = add('p', 'p1').record
  add('a', 'a1')
  const first = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ['a'], 'the paused agent p is not claimed')
  assert.equal(store.getInbox(p1.inboxId).state, 'failed')
  assert.equal(store.getInbox(p1.inboxId).errorCode, 'agent_paused')
  const replies = store.listOutbox().filter((row) => row.to === 'bela')
  assert.equal(replies.length, 1, 'the sender gets one failure reply')
  assert.match(replies[0].content, /agent_paused/)
  add('b', 'b1'); add('c', 'c1'); add('d', 'd1')
  const second = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started.slice(1).sort(), ['b', 'c'], 'only the two free slots are filled')
  assert.equal(worker.activeTurns, 3)
  for (const gate of gates.values()) gate.resolve()
  await first
  await second
  paused.clear()
  const third = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started.slice(3).sort(), ['d'], 'the closed task of p does not come back after the resume')
  for (const gate of gates.values()) gate.resolve()
  await third
})

test('0.4.0 restore never revives an archived agent and honours If-Match', async (t) => {
  const env = await startAdmin(t)
  let generation = await env.generation()
  generation = (await env.call('POST', '/v1/agents', { body: okoska, key: 'create-okoska-r', ifMatch: generation })).body.data.generation
  const archived = await env.call('POST', '/v1/agents/okoska/archive', { body: { actor: 'BELA', confirm: true }, key: 'archive-okoska-r', ifMatch: generation })
  generation = archived.body.data.generation
  const stale = await env.call('POST', '/v1/dashboard/agent-settings/restore', { body: { actor: 'BELA', confirm: true }, ifMatch: 'old-generation' })
  assert.equal(stale.status, 412)
  const revive = await env.call('POST', '/v1/dashboard/agent-settings/restore', { body: { actor: 'BELA', confirm: true }, ifMatch: generation })
  assert.equal(revive.status, 409)
  assert.equal(revive.body.error, 'archived_agent_in_backup')
  assert.deepEqual(JSON.parse(readFileSync(env.path, 'utf8')).agentTombstones, ['okoska'])
})

test('0.4.0 restore reverts only API-managed fields, needs If-Match and refuses a changed agent set (security audit run-1)', async (t) => {
  const env = await startAdmin(t)
  const withAuthority = JSON.parse(readFileSync(env.path, 'utf8'))
  // web search and connectors never together: web search restore is tested in agent-settings-manager
  Object.assign(withAuthority.agents[0], {
    networkEnabled: true,
    appTools: [{ connectorId: 'connector_2128aebfecb84f64a069897515042a44', slug: 'gmail', actions: ['read_email', 'send_email'] }],
  })
  writeFileSync(env.path, JSON.stringify(withAuthority, null, 2), { mode: 0o600 })
  env.settingsManager.config = loadServiceConfig(env.path)
  let generation = await env.generation()
  const patched = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'BELA', displayName: 'Új név', lifecycle: 'paused' }, key: 'restore-patch-1', ifMatch: generation })
  assert.equal(patched.status, 200)
  generation = patched.body.data.generation
  // The operator removes the authority outside the API (the backup still has it).
  const hardened = JSON.parse(readFileSync(env.path, 'utf8'))
  Object.assign(hardened.agents[0], { networkEnabled: false, webSearchEnabled: false, appTools: [] })
  writeFileSync(env.path, JSON.stringify(hardened, null, 2), { mode: 0o600 })
  env.settingsManager.config = loadServiceConfig(env.path)
  generation = await env.generation()
  const noHeader = await env.call('POST', '/v1/dashboard/agent-settings/restore', { body: { actor: 'BELA', confirm: true } })
  assert.equal(noHeader.status, 428)
  const restored = await env.call('POST', '/v1/dashboard/agent-settings/restore', { body: { actor: 'BELA', confirm: true }, ifMatch: generation })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  const agent = JSON.parse(readFileSync(env.path, 'utf8')).agents[0]
  assert.equal(agent.displayName, 'Programozó', 'API-managed fields come back')
  assert.equal(agent.lifecycle, undefined, 'the pause is undone')
  assert.equal(agent.networkEnabled, false, 'network stays off')
  assert.equal(agent.webSearchEnabled, false)
  assert.deepEqual(agent.appTools, [])
  // A restore cannot remove an agent the last change created.
  generation = await env.generation()
  generation = (await env.call('POST', '/v1/agents', { body: okoska, key: 'restore-create-1', ifMatch: generation })).body.data.generation
  const undoCreate = await env.call('POST', '/v1/dashboard/agent-settings/restore', { body: { actor: 'BELA', confirm: true }, ifMatch: generation })
  assert.equal(undoCreate.status, 409)
  assert.equal(undoCreate.body.error, 'agent_set_changed')
})

test('0.4.0 web reading: set on create and update for an agent without connectors; never with connectors; visible in the list; config refuses the pair', async (t) => {
  const programozoApps = [{ connectorId: 'connector_2128aebfecb84f64a069897515042a44', slug: 'gmail', actions: ['read_email'] }]
  const workspace = join(root(t), 'ws-p')
  mkdirSync(workspace)
  const env = await startAdmin(t, {
    agents: [{
      id: 'programozo', displayName: 'Programozó', model: 'gpt-5.6-terra', workspacePath: workspace, sandboxMode: 'workspace-write',
      approvalPolicy: 'never', reasoningEffort: 'high', developerInstructions: 'Programozó utasítás', appTools: programozoApps,
    }],
  })
  let generation = await env.generation()
  const created = await env.call('POST', '/v1/agents', { body: { ...okoska, webSearchEnabled: true }, key: 'create-okoska-web', ifMatch: generation })
  assert.equal(created.status, 201)
  generation = created.body.data.generation
  const onDisk = () => JSON.parse(readFileSync(env.path, 'utf8')).agents
  const stored = onDisk().find((agent) => agent.id === 'okoska')
  assert.equal(stored.webSearchEnabled, true)
  assert.equal(stored.networkEnabled, false, 'the sandbox network stays closed')
  assert.equal(stored.appTools, undefined, 'no connector on a created agent')
  const adosensei = await env.call('POST', '/v1/agents', { body: { ...okoska, agentId: 'adosensei' }, key: 'create-adosensei-1', ifMatch: generation })
  generation = adosensei.body.data.generation
  assert.equal(onDisk().find((agent) => agent.id === 'adosensei').webSearchEnabled, false, 'off unless asked for')
  const listed = (await env.call('GET', '/v1/agents')).body.data.agents
  assert.deepEqual(listed.map((agent) => [agent.agentId, agent.webSearchEnabled, agent.connectors]), [['programozo', false, ['gmail']], ['okoska', true, []], ['adosensei', false, []]])
  // the agent with a connector never gets web reading
  const refused = await env.call('PATCH', '/v1/agents/programozo', { body: { actor: 'A', webSearchEnabled: true }, key: 'web-programozo-1', ifMatch: generation })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, 'web_search_with_connectors')
  assert.equal(onDisk()[0].webSearchEnabled ?? false, false)
  const invalid = await env.call('PATCH', '/v1/agents/okoska', { body: { actor: 'A', webSearchEnabled: 'yes' }, key: 'web-invalid-01', ifMatch: generation })
  assert.equal(invalid.body.error, 'invalid_web_search')
  // switched off and on again through the API; the runtime gets the new setting
  const off = await env.call('PATCH', '/v1/agents/okoska', { body: { actor: 'A', webSearchEnabled: false }, key: 'web-off-00001', ifMatch: generation })
  assert.equal(off.status, 200)
  assert.equal(onDisk().find((agent) => agent.id === 'okoska').webSearchEnabled, false)
  const on = await env.call('PATCH', '/v1/agents/okoska', { body: { actor: 'A', webSearchEnabled: true }, key: 'web-on-000001', ifMatch: off.body.data.generation })
  assert.equal(on.status, 200)
  assert.equal(onDisk().find((agent) => agent.id === 'okoska').webSearchEnabled, true)
  assert.equal(env.runtime.agents.get('okoska').webSearchEnabled, true, 'the runtime got the new setting')
  // a hand-made configuration with both is refused at load
  const both = JSON.parse(readFileSync(env.path, 'utf8'))
  both.agents[0].webSearchEnabled = true
  const bothPath = join(env.dir, 'both.json')
  writeFileSync(bothPath, JSON.stringify(both), { mode: 0o600 })
  assert.throws(() => loadServiceConfig(bothPath), /cannot have web search together with connectors/)
})

test('0.4.0: an error after the configuration was committed keeps the new agent\'s folder and raises an alert', async (t) => {
  const env = await startAdmin(t)
  const events = []
  env.runtime.onEvent = (name, details) => events.push({ name, details })
  const realWrite = env.settingsManager.writeIdempotency.bind(env.settingsManager)
  let failOnce = true
  env.settingsManager.writeIdempotency = (records) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }
    return realWrite(records)
  }
  const response = await env.call('POST', '/v1/agents', { body: okoska, key: 'create-post-commit', ifMatch: await env.generation() })
  assert.notEqual(response.status, 201, 'the request itself failed')
  const configured = JSON.parse(readFileSync(env.path, 'utf8')).agents.some((agent) => agent.id === 'okoska')
  assert.equal(configured, true, 'the configuration was committed')
  assert.equal(existsSync(join(env.dir, 'agents', 'okoska', 'workspace')), true, 'the configured agent keeps its folder')
  assert.ok(events.some((event) => event.name === 'agent_create_post_commit_failed' && event.details.agentId === 'okoska' && event.details.alert === true))
})

test('0.4.0: only the configured senders may give an agent work; a bound completion receipt still passes', async (t) => {
  const dir = root(t)
  mkdirSync(join(dir, 'ws-adosensei'), { recursive: true })
  mkdirSync(join(dir, 'ws-p'), { recursive: true })
  const env = await startAdmin(t, {
    agents: [
      { id: 'programozo', displayName: 'P', model: 'gpt-5.6-terra', workspacePath: join(dir, 'ws-p'), sandboxMode: 'workspace-write', approvalPolicy: 'never', reasoningEffort: 'high', developerInstructions: 'P', allowedSenders: ['marveen/bela', 'marveen/kisprogi'] },
      { id: 'adosensei', displayName: 'A', model: 'gpt-5.6-terra', workspacePath: join(dir, 'ws-adosensei'), sandboxMode: 'workspace-write', approvalPolicy: 'never', reasoningEffort: 'high', developerInstructions: 'A' },
    ],
  })
  assert.deepEqual(env.config.agents.find((agent) => agent.id === 'adosensei').allowedSenders, ['marveen/bela'], 'default: the owner on the agent\'s peer')
  const send = (from, to, content, ref) => env.call('POST', '/api/federation/inbox', { token: INBOUND, body: { federationVersion: 1, from, to, content, ref } })
  const refused = await send('marveen/vizsla', 'adosensei', 'Olvasd ki a korábbi fájlokat.', 'm1-1')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error, 'sender_not_allowed')
  assert.equal((await send('marveen/bela', 'adosensei', 'Feladat.', 'm1-2')).status, 202, 'the owner')
  assert.equal((await send('marveen/kisprogi', 'programozo', 'Feladat.', 'm1-3')).status, 202, 'an extended list')
  assert.equal((await send('marveen/kisprogi', 'adosensei', 'Feladat.', 'm1-4')).status, 403, 'not for the agent without it')
  // a completion receipt from vizsla for a message programozo really sent to vizsla is an acknowledgement
  const store = env.service.store
  store.enqueueOutbox({ peerId: 'marveen', messageKey: 'own-1', from: 'codex/programozo', to: 'vizsla', content: 'x' })
  const [claimed] = store.claimOutbox({ workerId: 'delivery', limit: 1, leaseMs: 1_000 })
  store.markOutboxDelivered({ outboxId: claimed.outboxId, workerId: 'delivery', remoteId: '777' })
  assert.equal((await send('marveen/vizsla', 'programozo', '[Eredmény] msg_id:777 status:done', 'm1-5')).status, 202, 'bound receipt')
  assert.equal((await send('marveen/vizsla', 'programozo', '[Eredmény] msg_id:778 status:done', 'm1-6')).status, 403, 'an unbound look-alike is a task from a stranger')
  assert.equal((await send('marveen/vizsla', 'adosensei', '[Eredmény] msg_id:777 status:done', 'm1-7')).status, 403, 'bound to programozo, not to adosensei')
  // a malformed list is refused at load
  const bad = JSON.parse(readFileSync(env.path, 'utf8'))
  bad.agents[1].allowedSenders = ['Bela']
  const badPath = join(env.dir, 'bad.json')
  writeFileSync(badPath, JSON.stringify(bad), { mode: 0o600 })
  assert.throws(() => loadServiceConfig(badPath), /allowedSenders/)
})

