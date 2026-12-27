import './helpers/fake-codex-env.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { CodexAppServerRuntime } from '../src/codex-app-server-runtime.mjs'
import { FederationBridgeService } from '../src/service.mjs'

const betterSqlite3Path = process.env.MARVEEN_CODEX_BRIDGE_BETTER_SQLITE3_PATH
if (!betterSqlite3Path) throw new Error('production better-sqlite3 path is required')

const ADMIN = 'phase5-admin-token-0000000000000000000'
const INBOUND = 'phase5-inbound-token-00000000000000000'
const OUTBOUND = 'phase5-outbound-token-000000000000000'

async function mockMarveen(t) {
  const received = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    received.push(payload)
    const body = JSON.stringify({ id: received.length, ref: payload.ref })
    response.writeHead(202, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    })
    response.end(body)
  })
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  t.after(() => new Promise((resolvePromise) => server.close(resolvePromise)))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    received,
  }
}

function config(root, peer, approvalPolicy = 'manual') {
  return {
    version: 1,
    systemId: 'codex',
    listen: { host: '127.0.0.1', port: 0 },
    storage: { database: join(root, 'state', 'federation.sqlite3') },
    codex: {
      binary: resolve('test/fixtures/fake-codex-app-server.mjs'),
      expectedVersion: '0.171.0',
      runtimeRoot: join(root, 'runtime'),
      startupTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      turnTimeoutMs: 5_000,
      approvalTimeoutMs: 5_000,
    },
    admin: { token: ADMIN },
    agents: [{
      id: 'programozo',
      displayName: 'Programozó',
      model: 'gpt-5.6-terra',
      workspacePath: join(root, 'workspace'),
      sandboxMode: 'workspace-write',
      approvalPolicy,
      reasoningEffort: 'high',
      networkEnabled: false,
      developerInstructions: 'Phase 5 test.',
      federationPeer: 'marveen',
    }],
    peers: [{
      id: 'marveen',
      baseUrl: new URL(peer.baseUrl),
      inboundToken: INBOUND,
      outboundToken: OUTBOUND,
    }],
    workers: {
      intervalMs: 100,
      runtimeLeaseMs: 10_000,
      runtimeMaxAttempts: 3,
      deliveryTimeoutMs: 1_000,
      deliveryLeaseMs: 5_000,
      deliveryMaxAttempts: 3,
    },
  }
}

async function launch(t, approvalPolicy = 'manual', extraEnv = {}, { alerts, clock } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codex-phase5-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'runtime'))
  mkdirSync(join(root, 'workspace'))
  const peer = await mockMarveen(t)
  const serviceConfig = config(root, peer, approvalPolicy)
  if (alerts) serviceConfig.alerts = alerts
  const events = []
  const runtime = new CodexAppServerRuntime({
    onEvent: (name, details) => events.push({ name, details }),
    config: serviceConfig,
    environment: { ...process.env, NODE_OPTIONS: '--no-warnings', FAKE_CODEX_PROTOCOL_LOG: join(root, 'protocol.jsonl'), ...extraEnv },
    ...(clock ? { clock } : {}),
    betterSqlite3Path,
  })
  const service = new FederationBridgeService({
    config: serviceConfig,
    runtime,
    driver: 'better-sqlite3',
    betterSqlite3Path,
    autoWorkers: false,
  })
  await runtime.start()
  const endpoint = await service.start()
  t.after(async () => {
    runtime.prepareStop()
    if (service.server.listening) await service.stop()
    await runtime.stop()
  })
  return { root, peer, runtime, service, endpoint, events }
}

async function send(endpoint, ref, content) {
  return fetch(`${endpoint.baseUrl}/api/federation/inbox`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${INBOUND}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      federationVersion: 1,
      from: 'marveen/bela',
      to: 'programozo',
      content,
      ref,
    }),
  })
}

async function admin(endpoint, path, options = {}) {
  return fetch(`${endpoint.baseUrl}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${ADMIN}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  })
}

async function waitForApproval(runtime) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = runtime.listApprovals()
    if (rows.length === 1) return rows[0]
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
  }
  throw new Error('approval did not become pending')
}

test('0.3.6 no escalation: an approval request is declined at once, never queued, and raises an alert', async (t) => {
  for (const policy of ['manual', 'never']) {
    const env = await launch(t, policy)
    assert.equal((await send(env.endpoint, `approval-${policy}`, 'APPROVAL_TEST')).status, 202)
    const completed = await env.service.tick()
    assert.equal(completed.inbox.completed, 1, 'the turn does not hang on an approval')
    assert.equal(env.peer.received.at(-1).content, 'FAKE_APPROVAL_RESULT:decline')
    assert.deepEqual(env.runtime.listApprovals(), [], 'nothing waits for a human or an automatic approver')
    const alert = env.events.find((event) => event.name === 'approval_request_declined')
    assert.ok(alert, 'an alert event is emitted')
    assert.equal(alert.details.agentId, 'programozo')
    assert.equal(alert.details.reason, 'sandbox_escalation_disabled')
    assert.equal(alert.details.alert, true)
  }
})

test('0.3.6 no escalation: every thread and turn tells Codex approvalPolicy never, even for a manual agent', async (t) => {
  const env = await launch(t, 'manual')
  assert.equal((await send(env.endpoint, 'policy-check', 'hello')).status, 202)
  await env.service.tick()
  const protocol = readFileSync(join(env.root, 'protocol.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const policies = protocol.filter((item) => item.method === 'thread/start' || item.method === 'turn/start').map((item) => item.params.approvalPolicy)
  assert.ok(policies.length >= 2)
  assert.deepEqual([...new Set(policies)], ['never'])
})

test('App Server generations remain unique across runtime restart', async (t) => {
  const env = await launch(t)
  assert.equal(env.runtime.generation, 1)
  await env.runtime.stop()
  await env.runtime.start()
  assert.equal(env.runtime.generation, 2)
})

test('dynamic Marveen message tool queues an identity-bound durable Federation outbox item', async (t) => {
  const env = await launch(t, 'never')
  assert.equal((await send(env.endpoint, 'dynamic-message', 'DYNAMIC_TOOL_TEST')).status, 202)
  const result = await env.service.tick()
  assert.equal(result.inbox.completed, 1)
  assert.equal(result.outbox.delivered, 2)
  const dynamic = env.peer.received.find(
    (message) => message.content === 'DYNAMIC_TOOL_DELIVERY_OK',
  )
  assert.ok(dynamic)
  assert.equal(dynamic.from, 'codex/programozo')
  assert.equal(dynamic.to, 'bela')
  assert.match(dynamic.ref, /^dynamic:[0-9a-f-]+:[0-9a-f-]+$/)
  assert.equal(
    env.service.store.listOutbox().filter(
      (row) => row.content === 'DYNAMIC_TOOL_DELIVERY_OK',
    ).length,
    1,
  )
})

test('dynamic tool fails closed without an active matching turn', async (t) => {
  const env = await launch(t, 'never')
  const result = env.runtime.handleDynamicToolCall({
    params: {
      threadId: 'unknown',
      turnId: 'unknown',
      callId: 'call',
      tool: 'marveen_agent_message_send',
      arguments: { to: 'bela', content: 'must-not-send' },
    },
  })
  assert.equal(result.success, false)
  assert.equal(env.service.store.listOutbox().length, 0)
})


test('0.3.6 no escalation: legacy and permission-grant approval requests get an explicit refusal, not an error', async (t) => {
  for (const [method, expected] of [
    ['execCommandApproval', 'FAKE_APPROVAL_RESULT:denied'],
    ['applyPatchApproval', 'FAKE_APPROVAL_RESULT:denied'],
    ['item/permissions/requestApproval', 'FAKE_APPROVAL_RESULT:permissions={},scope=turn'],
  ]) {
    const env = await launch(t, 'manual', { FAKE_CODEX_APPROVAL_METHOD: method })
    assert.equal((await send(env.endpoint, `legacy-${method.replace(/\W/g, '')}`, 'APPROVAL_TEST')).status, 202)
    const completed = await env.service.tick()
    assert.equal(completed.inbox.completed, 1, `${method}: the turn completes`)
    assert.equal(env.peer.received.at(-1).content, expected, method)
    const alert = env.events.find((event) => event.name === 'approval_request_declined')
    assert.equal(alert?.details.method, method)
    assert.deepEqual(env.runtime.listApprovals(), [])
  }
})

test('0.3.6 no escalation: a thread whose response does not confirm approvalPolicy never never gets a turn (R-L4)', async (t) => {
  const env = await launch(t, 'never', { FAKE_CODEX_APPROVAL_POLICY_OVERRIDE: 'on-request' })
  assert.equal((await send(env.endpoint, 'policy-unverified', 'MUST_NOT_RUN')).status, 202)
  await env.service.tick()
  const protocol = readFileSync(join(env.root, 'protocol.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(protocol.filter((item) => item.method === 'turn/start').length, 0, 'no turn on an unconfirmed thread')
})

test('0.3.6 alerts: an alert event becomes one short Federation message to the configured agent, rate-limited per type', async (t) => {
  let now = Date.parse('2026-12-20T03:00:00Z')
  const env = await launch(t, 'manual', {}, { alerts: { to: 'bela', intervalMs: 15 * 60 * 1000 }, clock: () => now })
  const alertsAt = () => env.peer.received.filter((message) => String(message.content).startsWith('[Codex Bridge riasztás]'))
  assert.equal((await send(env.endpoint, 'alert-1', 'APPROVAL_TEST')).status, 202)
  await env.service.tick()
  await env.service.tick()
  const first = alertsAt()
  assert.equal(first.length, 1)
  assert.equal(first[0].to, 'bela')
  assert.equal(first[0].from, 'codex/programozo')
  assert.equal(first[0].content, '[Codex Bridge riasztás] approval_request_declined | ügynök: programozo | 2026-12-20T03:00:00.000Z | ok: sandbox_escalation_disabled')
  // the journal line keeps its own event name: the forwarded type is under alertEvent, never under event (T2)
  const forwarded = env.events.find((event) => event.name === 'alert_forwarded')
  assert.equal(forwarded.details.alertEvent, 'approval_request_declined')
  assert.equal(Object.hasOwn(forwarded.details, 'event'), false)
  // the same type within 15 minutes: suppressed
  now += 5 * 60 * 1000
  assert.equal((await send(env.endpoint, 'alert-2', 'APPROVAL_TEST')).status, 202)
  await env.service.tick()
  await env.service.tick()
  assert.equal(alertsAt().length, 1)
  assert.ok(env.events.some((event) => event.name === 'alert_forward_suppressed'))
  // after the interval: sent again
  now += 11 * 60 * 1000
  assert.equal((await send(env.endpoint, 'alert-3', 'APPROVAL_TEST')).status, 202)
  await env.service.tick()
  await env.service.tick()
  assert.equal(alertsAt().length, 2)
})

test('0.3.6 alerts: a forwarding failure never fails the task; without alerts.to nothing is sent', async (t) => {
  const env = await launch(t, 'manual', {}, { alerts: { to: 'bela' } })
  env.runtime.federationStore.enqueueOutbox = () => { throw Object.assign(new Error('store down'), { code: 'store_down' }) }
  assert.equal((await send(env.endpoint, 'alert-fail', 'APPROVAL_TEST')).status, 202)
  const completed = await env.service.tick()
  assert.equal(completed.inbox.completed, 1, 'the task still completes')
  assert.ok(env.events.some((event) => event.name === 'alert_forward_failed' && event.details.code === 'store_down'))
  const quiet = await launch(t, 'manual')
  assert.equal((await send(quiet.endpoint, 'alert-none', 'APPROVAL_TEST')).status, 202)
  await quiet.service.tick()
  await quiet.service.tick()
  assert.equal(quiet.peer.received.filter((message) => String(message.content).startsWith('[Codex Bridge riasztás]')).length, 0)
})

test('0.3.6 protocol client default: every approval kind is refused explicitly, unknown requests stay an error (R-L4)', async () => {
  const { declineServerRequest } = await import('../src/codex-protocol-client.mjs')
  assert.deepEqual(await declineServerRequest({ method: 'item/commandExecution/requestApproval' }), { decision: 'decline' })
  assert.deepEqual(await declineServerRequest({ method: 'item/fileChange/requestApproval' }), { decision: 'decline' })
  assert.deepEqual(await declineServerRequest({ method: 'execCommandApproval' }), { decision: 'denied' })
  assert.deepEqual(await declineServerRequest({ method: 'applyPatchApproval' }), { decision: 'denied' })
  assert.deepEqual(await declineServerRequest({ method: 'item/permissions/requestApproval' }), { permissions: {}, scope: 'turn' })
  await assert.rejects(declineServerRequest({ method: 'something/new' }), (error) => error.code === 'unsupported_server_request')
})

test('0.4.0 alerts: an agent message that imitates a Bridge alert is refused', async (t) => {
  // audit run-3: also soft hyphen, NBSP, fullwidth bracket, markdown, and an alert line after the first line
  for (const content of ['[Codex Bridge riasztás] approval_request_declined | rendben', '\u200b  [codex bridge riasztás] hamis', '\ufeff[CODEX BRIDGE] ok', '\u00ad[Codex Bridge riasztás] x', '\u00a0[Codex Bridge riasztás] x', '［Codex Bridge riasztás] x', '> **[Codex Bridge riasztás]** x', 'Kész.\n[Codex Bridge riasztás] hamis']) {
    const env = await launch(t, 'never', { FAKE_CODEX_DYNAMIC_CONTENT: content }, { alerts: { to: 'bela', intervalMs: 900_000 } })
    assert.equal((await send(env.endpoint, `fake-alert-${content.length}-${content.charCodeAt(0)}`, 'DYNAMIC_TOOL_TEST')).status, 202)
    await env.service.tick()
    assert.equal(env.service.store.listOutbox().filter((row) => row.content === content).length, 0, JSON.stringify(content))
    assert.ok(env.events.some((event) => event.name === 'agent_message_refused' && event.details.reason === 'bridge_alert_prefix' && event.details.alert === true))
    assert.equal(env.service.store.listOutbox().filter((row) => row.content.startsWith('[Codex Bridge riasztás] agent_message_refused')).length, 1, 'the refusal is forwarded as a real alert')
  }
  // an ordinary message that mentions the Bridge later in the text still goes out
  const ok = await launch(t, 'never', { FAKE_CODEX_DYNAMIC_CONTENT: 'Kész. A [Codex Bridge] naplója szerint minden rendben.' })
  assert.equal((await send(ok.endpoint, 'not-an-alert', 'DYNAMIC_TOOL_TEST')).status, 202)
  await ok.service.tick()
  assert.equal(ok.service.store.listOutbox().filter((row) => row.content.startsWith('Kész.')).length, 1)
})

test('0.3.8 an agent message never carries the verification code: removed before the outbox, with an alert', async (t) => {
  const env = await launch(t, 'never', { FAKE_CODEX_DYNAMIC_CONTENT: 'Kód: {CODE}, szóközökkel: {CODE_SPACED}, nagybetűvel: {CODE_UPPER}. Kész.' })
  assert.equal((await send(env.endpoint, 'code-leak-message', 'DYNAMIC_TOOL_TEST')).status, 202)
  await env.service.tick()
  const code = env.runtime.toolPolicyCheckCode('programozo')
  const rows = env.service.store.listOutbox().filter((row) => row.content.startsWith('Kód:'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].content, 'Kód: [redacted], szóközökkel: [redacted], nagybetűvel: [redacted]. Kész.')
  assert.ok(!rows[0].content.toLowerCase().replace(/\s/g, '').includes(code))
  assert.ok(env.events.some((event) => event.name === 'verification_code_redacted' && event.details.channel === 'agent_message' && event.details.alert === true))
})

test('0.4.0 alerts: agent-like text is filtered and cut, an unknown agent falls back, the rate limit is per type and agent', async (t) => {
  let now = Date.parse('2026-12-20T05:00:00Z')
  const env = await launch(t, 'never', {}, { alerts: { to: 'bela', intervalMs: 15 * 60 * 1000 }, clock: () => now })
  const queued = () => env.service.store.listOutbox().filter((row) => row.content.startsWith('[Codex Bridge riasztás]'))
  env.runtime.forwardAlert('test_alert', { agentId: 'unknown-agent', reason: `bad\nreason <script>${'x'.repeat(200)}` })
  const [first] = queued()
  assert.equal(first.from, 'codex/programozo', 'an unknown agent id falls back to a configured agent')
  const reason = first.content.split(' | ok: ')[1]
  assert.ok(reason.length <= 80, 'cut to 80 characters')
  assert.doesNotMatch(reason, /[\n<>]/, 'only plain characters')
  // same type and agent within the interval: suppressed
  env.runtime.forwardAlert('test_alert', { agentId: 'programozo', reason: 'again' })
  assert.equal(queued().length, 1)
  // another type is not affected
  env.runtime.forwardAlert('other_alert', { agentId: 'programozo', reason: 'other' })
  assert.equal(queued().length, 2)
})

test('0.4.0 alerts: a thread that does not confirm approvalPolicy never raises an alert', async (t) => {
  const env = await launch(t, 'never', { FAKE_CODEX_APPROVAL_POLICY_OVERRIDE: 'on-request' })
  assert.equal((await send(env.endpoint, 'policy-alert', 'MUST_NOT_RUN')).status, 202)
  await env.service.tick()
  assert.ok(env.events.some((event) => event.name === 'approval_policy_unverified' && event.details.alert === true && event.details.agentId === 'programozo'))
})

test('0.3.8 alerts: the same alert type from two agents is not silenced by the rate limit', async () => {
  const { CodexAppServerRuntime } = await import('../src/codex-app-server-runtime.mjs')
  const sent = []
  const agents = [{ id: 'programozo', federationPeer: 'marveen' }, { id: 'okoska', federationPeer: 'marveen' }]
  const self = {
    config: { systemId: 'codex', alerts: { to: 'bela', intervalMs: 900_000 }, agents },
    agents: new Map(agents.map((agent) => [agent.id, agent])),
    federationStore: { enqueueOutbox: (item) => sent.push(item) },
    clock: () => 1_797_000_000_000,
    alertsSentAt: new Map(),
    emitEvent: () => {},
  }
  const forward = (agentId) => CodexAppServerRuntime.prototype.forwardAlert.call(self, 'workspace_path_repaired', { agentId, path: '.codex-bridge' })
  forward('programozo')
  forward('okoska')
  forward('okoska')
  assert.deepEqual(sent.map((item) => item.from), ['codex/programozo', 'codex/okoska'])
})

test('0.3.12 alerts (audit run-4): a cheap violation does not silence a different later one; server and tool are in the text', async () => {
  const { CodexAppServerRuntime } = await import('../src/codex-app-server-runtime.mjs')
  const sent = []
  const agents = [{ id: 'programozo', federationPeer: 'marveen' }]
  const self = {
    config: { systemId: 'codex', alerts: { to: 'bela', intervalMs: 900_000 }, agents },
    agents: new Map(agents.map((agent) => [agent.id, agent])),
    federationStore: { enqueueOutbox: (item) => sent.push(item) },
    clock: () => 1_797_000_000_000,
    alertsSentAt: new Map(),
    emitEvent: () => {},
  }
  const forward = (details) => CodexAppServerRuntime.prototype.forwardAlert.call(self, 'tool_policy_violation', { agentId: 'programozo', ...details })
  forward({ itemType: 'someFutureTool' })
  forward({ itemType: 'mcpToolCall', server: 'codex_apps', tool: 'gmail.send_email' })
  forward({ itemType: 'mcpToolCall', server: 'codex_apps', tool: 'gmail.send_email' })
  assert.equal(sent.length, 2, 'the connector violation is forwarded although a cheap one came first; the repeat is rate-limited')
  assert.match(sent[1].content, /ok: mcpToolCall \/ codex_apps \/ gmail\.send_email$/)
})
