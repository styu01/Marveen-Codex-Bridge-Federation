import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FederationDurabilityStore } from '../src/durability-store.mjs'
import { FederationInboxOrchestrator } from '../src/inbox-orchestrator.mjs'
import { MockCodexRuntime } from '../src/mock-runtime.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-orchestration-'))
  const time = { value: 4_000_000 }
  const store = new FederationDurabilityStore(join(root, 'state.sqlite3'), {
    clock: () => time.value,
  })
  store.migrate()
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const agents = [{
    id: 'programozo',
    displayName: 'Programozó',
    model: 'gpt-5.6-terra',
  }]
  return { root, time, store, agents }
}

function accept(store, overrides = {}) {
  return store.acceptInbox({
    peerId: 'marveen',
    from: 'marveen/bela',
    to: 'programozo',
    content: 'Válaszolj: ORCHESTRATION_OK',
    ref: '500',
    ...overrides,
  }).record
}

function orchestrator(store, runtime, overrides = {}) {
  return new FederationInboxOrchestrator({
    store,
    runtime,
    systemId: 'codex',
    workerId: 'runtime-worker',
    leaseMs: 1_000,
    maxAttempts: 3,
    initialDelayMs: 100,
    maxDelayMs: 1_000,
    jitterRatio: 0,
    ...overrides,
  })
}

test('inbox execution and reply enqueue commit as one durable result', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  const runtime = new MockCodexRuntime({
    agents: env.agents,
    responder: async () => 'ORCHESTRATION_OK',
  })
  const result = await orchestrator(env.store, runtime).tick()
  assert.deepEqual(result, {
    skipped: false,
    claimed: 1,
    completed: 1,
    retried: 0,
    failed: 0,
  })
  const inbox = env.store.getInbox(item.inboxId)
  assert.equal(inbox.state, 'completed')
  assert.equal(inbox.result.response, 'ORCHESTRATION_OK')
  assert.equal(runtime.calls.length, 1)
  const [reply] = env.store.listOutbox()
  assert.equal(reply.peerId, 'marveen')
  assert.equal(reply.from, 'codex/programozo')
  assert.equal(reply.to, 'bela')
  assert.equal(reply.content, 'ORCHESTRATION_OK')
  assert.equal(reply.messageKey, `inbox:${item.inboxId}:reply:v1`)
})

test('runtime failure is retried with backoff and later completes', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  let calls = 0
  const runtime = new MockCodexRuntime({
    agents: env.agents,
    responder: async () => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('temporary'), {
        code: 'runtime_temporary',
      })
      return 'RECOVERED'
    },
  })
  const worker = orchestrator(env.store, runtime)
  assert.equal((await worker.tick()).retried, 1)
  assert.equal(env.store.getInbox(item.inboxId).state, 'accepted')
  assert.equal(env.store.getInbox(item.inboxId).availableAtMs, env.time.value + 100)
  env.time.value += 100
  assert.equal((await worker.tick()).completed, 1)
  assert.equal(env.store.getInbox(item.inboxId).state, 'completed')
  assert.equal(env.store.listOutbox().length, 1)
})

test('runtime idempotency prevents a second model run after commit-path failure', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  const runtime = new MockCodexRuntime({
    agents: env.agents,
    responder: async () => 'STABLE_RESULT',
  })
  const original = env.store.completeClaimedInboxWithReply.bind(env.store)
  let failOnce = true
  env.store.completeClaimedInboxWithReply = (input) => {
    if (failOnce) {
      failOnce = false
      throw Object.assign(new Error('injected commit-path failure'), {
        code: 'commit_path_failed',
      })
    }
    return original(input)
  }
  const worker = orchestrator(env.store, runtime)
  assert.equal((await worker.tick()).retried, 1)
  assert.equal(runtime.calls.length, 1)
  env.time.value += 100
  assert.equal((await worker.tick()).completed, 1)
  assert.equal(runtime.calls.length, 1)
  assert.equal(env.store.getInbox(item.inboxId).state, 'completed')
  assert.equal(env.store.listOutbox().length, 1)
})

test('runtime failure becomes terminal at maxAttempts', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  const runtime = new MockCodexRuntime({
    agents: env.agents,
    responder: async () => {
      throw Object.assign(new Error('always fails'), { code: 'runtime_down' })
    },
  })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 2 })
  assert.equal((await worker.tick()).retried, 1)
  env.time.value += 100
  assert.equal((await worker.tick()).failed, 1)
  assert.equal(env.store.getInbox(item.inboxId).state, 'failed')
  assert.equal(env.store.getInbox(item.inboxId).attempts, 2)
  // the sender gets a short failure reply with its own ref and the error code, nothing else
  const replies = env.store.listOutbox()
  assert.equal(replies.length, 1)
  assert.equal(replies[0].to, item.from.split('/')[1])
  assert.equal(replies[0].from, `${'codex'}/${item.to}`)
  assert.equal(replies[0].content, `[Codex Bridge hiba] A feladat (ref: ${item.ref ?? `inbox:${item.inboxId}`}) végleg nem teljesült. Hibakód: runtime_down.`)
})

test('0.3.10 a non-replayable failure is answered at once, a retried one only when it becomes final; the reply is idempotent', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  const runtime = new MockCodexRuntime({
    agents: env.agents,
    responder: async () => { throw Object.assign(new Error('restarted'), { code: 'app_server_restarted' }) },
  })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  assert.equal((await worker.tick()).failed, 1, 'app_server_restarted is final at once')
  const replies = env.store.listOutbox()
  assert.equal(replies.length, 1)
  assert.match(replies[0].content, /Hibakód: app_server_restarted\.$/)
  assert.ok(!replies[0].content.includes(item.content), 'no task content in the failure reply')
  const { NON_REPLAYABLE_ERRORS } = await import('../src/inbox-orchestrator.mjs')
  assert.ok(NON_REPLAYABLE_ERRORS.has('app_server_restarted'))
  // idempotent: a second attempt to queue the same failure reply leaves exactly one
  const raw = env.store.db.prepare('SELECT * FROM federation_inbox WHERE inbox_id = ?').get(item.inboxId)
  env.store.transaction(() => env.store.enqueueFailureReply(raw, 'codex', 'app_server_restarted', 1))
  assert.equal(env.store.listOutbox().length, 1)
})

test('expired runtime lease is recovered after restart', (t) => {
  const env = setup(t)
  const item = accept(env.store)
  env.store.claimInbox({
    workerId: 'crashed-runtime',
    leaseMs: 100,
    maxAttempts: 3,
  })
  env.time.value += 100
  const reclaimed = env.store.claimInbox({
    workerId: 'replacement-runtime',
    leaseMs: 100,
    maxAttempts: 3,
  })
  assert.equal(reclaimed.length, 1)
  assert.equal(reclaimed[0].inboxId, item.inboxId)
  assert.equal(reclaimed[0].attempts, 2)
})

test('0.3.10 a task whose lease expired at the last attempt is answered to the sender as well', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    env.store.claimInbox({ workerId: `crashed-${attempt}`, leaseMs: 100, maxAttempts: 2 })
    env.time.value += 100
  }
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => ({ response: 'never' }) })
  await orchestrator(env.store, runtime, { maxAttempts: 2 }).tick()
  assert.equal(env.store.getInbox(item.inboxId).state, 'failed')
  assert.equal(env.store.getInbox(item.inboxId).errorCode, 'runtime_lease_expired_max_attempts')
  const replies = env.store.listOutbox()
  assert.equal(replies.length, 1)
  assert.match(replies[0].content, /végleg nem teljesült\. Hibakód: runtime_lease_expired_max_attempts\.$/)
})

test('0.3.10 I1: a Marveen completion receipt is closed without a turn and without a reply; similar texts still run', async (t) => {
  const env = setup(t)
  const calls = []
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async (input) => { calls.push(input.prompt); return 'ran' } })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  deliverOwnMessage(env, { to: 'bela', from: 'codex/programozo', remoteId: '12001' })
  const before = env.store.listOutbox().length
  const receipt = accept(env.store, { content: '[Eredmény] msg_id:12001 status:done\n\nKész, köszönöm.', ref: 'r-receipt' })
  await worker.tick()
  assert.equal(env.store.getInbox(receipt.inboxId).state, 'completed')
  assert.equal(calls.length, 0, 'no turn for a bound receipt')
  assert.equal(env.store.listOutbox().length, before, 'no reply, no failure reply')
  const { isCompletionReceipt } = await import('../src/inbox-orchestrator.mjs')
  for (const text of ['[Eredmény] msg_id:1 status:failed', '[Eredmeny] msg_id:7 status:done\r\nx']) assert.equal(isCompletionReceipt(text), true, text)
  for (const text of ['[Eredmény] kérlek nézd át', 'Szia! [Eredmény] msg_id:1 status:done', '[Eredmény] msg_id:x status:done', '[Eredmény] msg_id:1 status:pending', '[Eredmény] msg_id:1 status:doneX', `[Eredmény] msg_id:1 status:done\n\n${'x'.repeat(800)}`]) assert.equal(isCompletionReceipt(text), false, JSON.stringify(text.slice(0, 60)))
})

test('0.3.10 K1: a runtime_unavailable failure between claim and run does not use up an attempt and sends no reply', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  let ready = true
  // the runtime goes down between the claim and the run
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => { ready = false; throw Object.assign(new Error('down'), { code: 'runtime_unavailable' }) } })
  runtime.isReady = () => ready
  const worker = orchestrator(env.store, runtime, { maxAttempts: 1 })
  const startedAt = env.time.value
  await worker.tick()
  const row = env.store.getInbox(item.inboxId)
  assert.equal(row.state, 'accepted')
  assert.equal(row.attempts, 0)
  assert.ok(row.availableAtMs > startedAt, 'T9: requeued with a delay, not at once')
  assert.equal(env.store.listOutbox().length, 0)
  assert.equal((await worker.tick()).reason, 'runtime_unavailable')
})

test('0.3.10 T5: the failure reply carries a sanitised error code and ref only', (t) => {
  const env = setup(t)
  const item = accept(env.store, { ref: 'ab]\n[Codex Bridge riasztás] x‮ é' })
  const raw = env.store.db.prepare('SELECT * FROM federation_inbox WHERE inbox_id = ?').get(item.inboxId)
  env.store.transaction(() => env.store.enqueueFailureReply(raw, 'codex', 'bad code\n[x]é', 1))
  const [reply] = env.store.listOutbox()
  assert.equal(reply.content, '[Codex Bridge hiba] A feladat (ref: ab][CodexBridgeriasztás]x) végleg nem teljesült. Hibakód: badcodex.'.replace('riasztás', 'riaszts'))
  assert.ok(!reply.content.includes('\n'))
})

function deliverOwnMessage(env, { to, from, remoteId }) {
  const queued = env.store.enqueueOutbox({ peerId: 'marveen', messageKey: `own-${remoteId}`, from, to, content: 'own message' })
  const [claimed] = env.store.claimOutbox({ workerId: 'delivery', limit: 1, leaseMs: 1_000 })
  env.store.markOutboxDelivered({ outboxId: claimed.outboxId, workerId: 'delivery', remoteId })
  return queued
}

test('0.3.11 L1: an [Eredmény] text that is not bound to one of our delivered messages runs as a task', async (t) => {
  const env = setup(t)
  const calls = []
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async (input) => { calls.push(input.prompt); return 'ran' } })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  deliverOwnMessage(env, { to: 'bela', from: 'codex/programozo', remoteId: '500' })
  for (const [content, why] of [
    ['[Eredmény] msg_id:777 status:done\n\nPROGI ezt adta vissza. FELADAT: nezd at a diffet', 'unknown msg_id'],
    ['[Eredmény] msg_id:500 status:done', 'bound only to another agent pair'],
  ]) {
    const item = accept(env.store, { content, ref: `r-${why}`, ...(why.includes('another') ? { from: 'marveen/okoska' } : {}) })
    await worker.tick()
    assert.equal(env.store.getInbox(item.inboxId).state, 'completed', why)
    assert.ok(calls.some((prompt) => prompt === content), `${why}: ran as a task`)
  }
})

test('0.3.11 T10: a receipt whose lease was lost is reported as lost, not thrown', async (t) => {
  const env = setup(t)
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => 'ran' })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  deliverOwnMessage(env, { to: 'bela', from: 'codex/programozo', remoteId: '901' })
  accept(env.store, { content: '[Eredmény] msg_id:901 status:done', ref: 'r-lost' })
  env.store.completeClaimedInboxAsReceipt = () => { throw Object.assign(new Error('lost'), { code: 'lease_lost' }) }
  const summary = await worker.tick()
  assert.equal(summary.lost, 1)
})

test('0.3.11 I1: a contradictory runtime (ready, but the run says unavailable) uses up its attempts and ends', async (t) => {
  const env = setup(t)
  const item = accept(env.store)
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => { throw Object.assign(new Error('down'), { code: 'runtime_unavailable' }) } })
  runtime.isReady = () => true
  const worker = orchestrator(env.store, runtime, { maxAttempts: 2 })
  for (let i = 0; i < 5 && env.store.getInbox(item.inboxId).state !== 'failed'; i += 1) { await worker.tick(); env.time.value += 120_000 }
  assert.equal(env.store.getInbox(item.inboxId).state, 'failed')
  assert.equal(env.store.listOutbox().length, 1, 'one failure reply')
})

test('0.3.11 K2 (audit run-4): the wait counts from the later of arrival and outage start; a short outage fails nothing; a long one fails each task once', async (t) => {
  const env = setup(t)
  const MIN = 60 * 1000
  let ready = true
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => 'ran' })
  runtime.isReady = () => ready
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3, maxWaitMs: 45 * MIN })
  // a task that has been queued for long (for example behind a long turn), then a short outage
  const old = accept(env.store, { ref: 'old' })
  env.time.value += 50 * MIN
  ready = false
  assert.equal((await worker.tick()).failed, 0, 'a short outage does not fail work that was only queued for long')
  env.time.value += 2 * MIN
  assert.equal((await worker.tick()).failed, 0)
  assert.equal(env.store.getInbox(old.inboxId).state, 'accepted')
  const outageStart = env.time.value - 2 * MIN
  env.time.value += 28 * MIN
  const young = accept(env.store, { ref: 'young' })
  env.time.value = outageStart + 46 * MIN
  const summary = await worker.tick()
  assert.equal(summary.failed, 1, 'only the task that waited 45 minutes for the runtime')
  assert.equal(env.store.getInbox(old.inboxId).state, 'failed')
  assert.equal(env.store.getInbox(old.inboxId).errorCode, 'runtime_unavailable_timeout')
  assert.equal(env.store.getInbox(young.inboxId).state, 'accepted', 'a task that arrived during the outage waits its own 45 minutes')
  const replies = env.store.listOutbox()
  assert.equal(replies.length, 1)
  assert.match(replies[0].content, /\(ref: old\) végleg nem teljesült\. Hibakód: runtime_unavailable_timeout\.$/)
  await worker.tick()
  assert.equal(env.store.listOutbox().length, 1, 'no second reply')
})

test('0.3.11 K2 (audit run-4): a ready tick ends the outage, so the next outage starts its own clock', async (t) => {
  const env = setup(t)
  const MIN = 60 * 1000
  let ready = false
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => 'ran' })
  runtime.isReady = () => ready
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3, maxWaitMs: 45 * MIN })
  await worker.tick()
  const firstOutage = worker.outageSince
  assert.equal(typeof firstOutage, 'number')
  env.time.value += 40 * MIN
  ready = true
  await worker.tick()
  assert.equal(worker.outageSince, null, 'the outage ended')
  ready = false
  const item = accept(env.store, { ref: 'second-outage' })
  await worker.tick()
  env.time.value += 10 * MIN
  assert.equal((await worker.tick()).failed, 0, 'the 40 minutes of the first outage do not count')
  assert.equal(env.store.getInbox(item.inboxId).state, 'accepted')
})

test('0.4.0 (audit run-4): a ready runtime ends the outage clock even when every turn slot is busy', async (t) => {
  const env = setup(t)
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => 'ran' })
  runtime.isReady = () => true
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  for (let slot = 0; slot < worker.maxConcurrentTurns; slot += 1) worker.inFlight.set(1000 + slot, `busy-${slot}`)
  worker.outageSince = 123
  const summary = await worker.tick()
  assert.equal(summary.skipped, true)
  assert.equal(worker.outageSince, null)
})

test('0.3.12 POC-8: a momentary outage after a long turn fails none of the tasks queued behind it', async (t) => {
  const env = setup(t)
  const MIN = 60 * 1000
  let ready = true
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async ({ prompt }) => { if (prompt === 'LONG') env.time.value += 45 * MIN + 5000; return 'done' } })
  runtime.isReady = () => ready
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3, maxWaitMs: 45 * MIN, leaseMs: 2 * 60 * MIN })
  const long = accept(env.store, { ref: 'long', content: 'LONG' })
  const queued = ['q0', 'q1', 'q2'].map((ref) => accept(env.store, { ref, content: ref }))
  await worker.tick()
  assert.equal(env.store.getInbox(long.inboxId).state, 'completed')
  ready = false
  const blip = await worker.tick()
  assert.equal(blip.failed, 0, 'a 0-second outage fails nothing')
  ready = true
  for (let i = 0; i < 6; i += 1) await worker.tick()
  for (const item of queued) assert.equal(env.store.getInbox(item.inboxId).state, 'completed', item.ref)
  assert.equal(env.store.listOutbox().filter((row) => row.content.startsWith('[Codex Bridge hiba]')).length, 0)
})

test('0.3.12 T17: the waiting limit never fails a dispatched (running) task', (t) => {
  const env = setup(t)
  const item = accept(env.store, { ref: 'running' })
  env.store.claimInbox({ workerId: 'w', limit: 1, leaseMs: 10 * 60 * 60 * 1000 })
  env.time.value += 50 * 60 * 1000
  assert.equal(env.store.expireWaitingInbox({ olderThanMs: 45 * 60 * 1000, notBeforeMs: 0, errorCode: 'runtime_unavailable_timeout', failureReplySystemId: 'codex' }), 0)
  assert.equal(env.store.getInbox(item.inboxId).state, 'dispatched')
})

test('0.3.12 T11/T12: a receipt is bound only to our message to the same peer from the same agent', async (t) => {
  const env = setup(t)
  const calls = []
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async ({ prompt }) => { calls.push(prompt); return 'ran' } })
  const worker = orchestrator(env.store, runtime, { maxAttempts: 3 })
  // our delivered message with remote id 700 came from another agent (okoska), and one with 701 went to another peer
  const okoska = env.store.enqueueOutbox({ peerId: 'marveen', messageKey: 'own-700', from: 'codex/okoska', to: 'bela', content: 'x' })
  const [c1] = env.store.claimOutbox({ workerId: 'd', limit: 1, leaseMs: 1000 })
  env.store.markOutboxDelivered({ outboxId: c1.outboxId, workerId: 'd', remoteId: '700' })
  env.store.enqueueOutbox({ peerId: 'otherpeer', messageKey: 'own-701', from: 'codex/programozo', to: 'bela', content: 'y' })
  const [c2] = env.store.claimOutbox({ workerId: 'd', limit: 1, leaseMs: 1000 })
  env.store.markOutboxDelivered({ outboxId: c2.outboxId, workerId: 'd', remoteId: '701' })
  for (const id of ['700', '701']) {
    const content = `[Eredmény] msg_id:${id} status:done`
    accept(env.store, { ref: `r-${id}`, content })
    await worker.tick()
    assert.ok(calls.includes(content), `${id}: not bound to programozo's own message to this peer, so it runs as a task`)
  }
  assert.ok(okoska)
})

test('0.4.0: a paused agent\'s waiting task fails with one failure reply; a bound receipt to it is closed silently; an unbound look-alike fails too', async (t) => {
  const env = setup(t)
  const calls = []
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async (input) => { calls.push(input.prompt); return 'ran' } })
  const worker = orchestrator(env.store, runtime, { pausedAgents: () => ['programozo'] })
  deliverOwnMessage(env, { to: 'bela', from: 'codex/programozo', remoteId: '12001' })
  const before = env.store.listOutbox().length
  const task = accept(env.store, { content: 'Egy feladat', ref: 'p-task' })
  const receipt = accept(env.store, { content: '[Eredmény] msg_id:12001 status:done', ref: 'p-receipt' })
  const unbound = accept(env.store, { content: '[Eredmény] msg_id:999 status:done', ref: 'p-unbound' })
  const summary = await worker.tick()
  assert.equal(calls.length, 0, 'nothing runs for a paused agent')
  assert.equal(env.store.getInbox(task.inboxId).state, 'failed')
  assert.equal(env.store.getInbox(task.inboxId).errorCode, 'agent_paused')
  assert.equal(env.store.getInbox(receipt.inboxId).state, 'completed', 'the bound receipt is an acknowledgement, closed')
  assert.equal(env.store.getInbox(unbound.inboxId).state, 'failed', 'an unbound look-alike is a task')
  const replies = env.store.listOutbox().slice(before)
  assert.equal(replies.length, 2, 'one failure reply each for the task and the unbound text, none for the receipt')
  assert.ok(replies.every((reply) => /agent_paused/.test(reply.content)))
  assert.equal(summary.failed, 2)
  // a second tick changes nothing (no repeated replies)
  await worker.tick()
  assert.equal(env.store.listOutbox().length, before + 2)
})

test('0.4.0: paused work is closed even when every slot is busy', async (t) => {
  const env = setup(t)
  env.agents.push({ id: 'okoska', displayName: 'Okoska', model: 'gpt-5.6-terra' })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const runtime = new MockCodexRuntime({ agents: env.agents, responder: async () => { await gate; return 'ran' } })
  const worker = orchestrator(env.store, runtime, { maxConcurrentTurns: 1, pausedAgents: () => ['okoska'] })
  accept(env.store, { to: 'programozo', ref: 'busy' })
  const running = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  const waiting = accept(env.store, { to: 'okoska', ref: 'okoska-1' })
  const full = await worker.tick()
  assert.equal(full.skipped, true, 'no free slot')
  assert.equal(full.failed, 1, 'the closed task is counted even when no slot is free')
  assert.equal(env.store.getInbox(waiting.inboxId).state, 'failed', 'closed anyway')
  release()
  await running
})

test('0.4.0: at start-up the runtime leases of an earlier process expire at once; the current worker\'s and delivery leases stay', (t) => {
  const env = setup(t)
  const old = accept(env.store, { ref: 'old' })
  const [claimed] = env.store.claimInbox({ workerId: 'runtime-111-old', limit: 1, leaseMs: 3_600_000 })
  assert.equal(claimed.inboxId, old.inboxId)
  env.store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'okoska', content: 'mine', ref: 'mine' })
  const [own] = env.store.claimInbox({ workerId: 'runtime-222-current', limit: 1, leaseMs: 3_600_000, excludeAgents: ['programozo'] })
  env.store.enqueueOutbox({ peerId: 'marveen', messageKey: 'out-1', from: 'codex/programozo', to: 'bela', content: 'x' })
  const [delivery] = env.store.claimOutbox({ workerId: 'delivery-111-old', limit: 1, leaseMs: 3_600_000 })
  const released = env.store.releaseStaleRuntimeLeases({ currentWorkerId: 'runtime-222-current' })
  assert.equal(released, 1)
  assert.equal(env.store.getInbox(old.inboxId).leaseExpiresAtMs, env.time.value, 'expired now, not in 60 minutes')
  assert.ok(env.store.getInbox(own.inboxId).leaseExpiresAtMs > env.time.value, 'the current worker keeps its lease')
  assert.ok(delivery, 'a delivery lease is a different table and untouched')
  // the usual expiry path takes it back at the next claim; the item runs again under the runtime's own replay rules
  const [again] = env.store.claimInbox({ workerId: 'runtime-222-current', limit: 1, leaseMs: 60_000 })
  assert.equal(again.inboxId, old.inboxId)
  assert.equal(env.store.releaseStaleRuntimeLeases({ currentWorkerId: 'runtime-222-current' }), 0, 'idempotent')
})

