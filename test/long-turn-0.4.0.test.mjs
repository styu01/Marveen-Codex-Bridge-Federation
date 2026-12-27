import './helpers/fake-codex-env.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CodexAppServerRuntime } from '../src/codex-app-server-runtime.mjs'
import { FederationDurabilityStore } from '../src/durability-store.mjs'
import { FederationInboxOrchestrator } from '../src/inbox-orchestrator.mjs'

// Istvan TG 12278: a Codex turn may take 60 minutes. These tests run a 50-minute turn on a simulated clock
// (every timer and the store clock advance together) and check that it is neither cut off nor run twice.
const MINUTE = 60_000

test('0.4.0 a 50-minute turn keeps its lease with the default 60-minute settings, another worker never takes it, exactly one reply', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 })
  const root = mkdtempSync(join(tmpdir(), 'bridge-040-long-'))
  const store = new FederationDurabilityStore(join(root, 'federation.sqlite3'), { clock: () => Date.now(), driver: 'builtin' })
  store.migrate()
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const inbox = store.acceptInbox({ peerId: 'marveen', from: 'marveen/bela', to: 'programozo', content: 'LONG', ref: 'long-1' }).record
  let calls = 0
  let finish
  const runtime = { run() { calls += 1; return new Promise((resolve) => { finish = resolve }) } }
  // default leaseMs and heartbeat (60 minutes, 30 seconds) exactly as the service uses them
  const worker = new FederationInboxOrchestrator({ store, runtime, systemId: 'codex', workerId: 'worker-a' })
  assert.equal(worker.leaseMs, 60 * MINUTE)
  const tick = worker.tick()
  await Promise.resolve()
  for (let minute = 1; minute <= 50; minute += 1) {
    t.mock.timers.tick(MINUTE)
    await Promise.resolve()
    if (minute % 10 === 0) {
      const stolen = store.claimInbox({ workerId: 'worker-b', limit: 5, leaseMs: 60 * MINUTE })
      assert.deepEqual(stolen, [], `minute ${minute}: the running item is not reclaimed`)
      const row = store.getInbox(inbox.inboxId)
      assert.equal(row.state, 'dispatched')
      assert.equal(row.leaseOwner, 'worker-a')
      assert.ok(row.leaseExpiresAtMs > Date.now() + 50 * MINUTE, `minute ${minute}: the lease is renewed ahead of time`)
    }
  }
  finish({ response: 'FIFTY_MINUTES_DONE', runId: 'run-long' })
  const summary = await tick
  assert.equal(summary.completed, 1)
  assert.equal(calls, 1, 'the turn ran exactly once')
  assert.equal(store.getInbox(inbox.inboxId).state, 'completed')
  assert.equal(store.listOutbox().length, 1, 'exactly one reply')
})

test('0.4.0 the runtime turn deadline does not fire at 50 minutes and fires at 60 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const runtime = new CodexAppServerRuntime({ config: { codex: { turnTimeoutMs: 60 * MINUTE }, agents: [] } })
  const interrupts = []
  runtime.client = { running: true, request: async (method) => { interrupts.push(method); return {} } }
  const active = runtime.createActiveTurn({ runId: 'r', agentId: 'programozo', threadId: 't' })
  active.turnId = 'turn-1'
  runtime.startTurnDeadline(active)
  t.mock.timers.tick(50 * MINUTE)
  await Promise.resolve()
  assert.equal(active.timedOut, false)
  assert.deepEqual(interrupts, [])
  t.mock.timers.tick(10 * MINUTE)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(active.timedOut, true)
  assert.deepEqual(interrupts, ['turn/interrupt'])
  active.resolve({ status: 'interrupted' })
  await active.completion
})
