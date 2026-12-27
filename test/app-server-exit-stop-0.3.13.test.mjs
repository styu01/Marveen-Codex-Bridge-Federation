// KISPROGI 0.3.12 I1: an App Server that exits while a grandchild still holds its stdout/stderr. 'close' comes only
// when the grandchild ends, so the exit has to be noticed on 'exit', stop() must not wait for an event that already
// happened, and the recovery chain has a time limit.
import assert from 'node:assert/strict'
import './helpers/fake-codex-env.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { CodexAppServerRuntime } from '../src/codex-app-server-runtime.mjs'
import { CodexProtocolClient } from '../src/codex-protocol-client.mjs'
import { CodexRuntimeState } from '../src/codex-runtime-state.mjs'
import { FederationDurabilityStore } from '../src/durability-store.mjs'
import { BASE_TOOL_NAMES } from '../src/sandbox-profile.mjs'

const betterSqlite3Path = process.env.MARVEEN_CODEX_BRIDGE_BETTER_SQLITE3_PATH
const fakeCodex = resolve('test/fixtures/fake-codex-app-server.mjs')
const allowedList = JSON.stringify([...BASE_TOOL_NAMES].sort())
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const waitFor = async (predicate, ms = 5_000) => { for (let i = 0; i < ms / 25 && !predicate(); i += 1) await sleep(25) }

function root(t) {
  const path = mkdtempSync(join(tmpdir(), 'bridge-0313-exit-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** Ends the grandchildren a fake App Server left behind (their pids are in the file). */
function killHolders(t, pidFile) {
  t.after(() => {
    let text = ''
    try { text = readFileSync(pidFile, 'utf8') } catch { return }
    for (const pid of text.split('\n').filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL') } catch {}
    }
  })
}

/**
 * A minimal App Server: answers initialize; then, depending on the mode, leaves a grandchild on its stdout/stderr
 * and exits, or ignores SIGTERM.
 */
function fakeServer(t, mode) {
  const dir = root(t)
  const pidFile = join(dir, 'holders.pid')
  const script = join(dir, 'server.mjs')
  writeFileSync(script, `
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const mode = ${JSON.stringify(mode)}
// ignores SIGTERM and stays alive after stdin closes
if (mode === 'ignore-term') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000) }
const holder = (args) => {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], detached: true })
  child.unref()
  appendFileSync(${JSON.stringify(pidFile)}, child.pid + '\\n')
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method !== 'initialize') return
  process.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: 'fake' } }) + '\\n')
  if (mode === 'grandchild-exit') {
    holder(['-e', 'setTimeout(() => {}, 8000)'])
    setTimeout(() => process.exit(0), 200)
  }
  if (mode === 'grandchild-late-line') {
    holder(['-e', 'setTimeout(() => process.stdout.write(JSON.stringify({ method: "late/notification", params: {} }) + "\\\\n"), 1200); setTimeout(() => {}, 4000)'])
    setTimeout(() => process.exit(0), 200)
  }
})
`)
  killHolders(t, pidFile)
  const client = new CodexProtocolClient({ binary: process.execPath, args: [script], cwd: dir, requestTimeoutMs: 5_000, startupTimeoutMs: 5_000 })
  client.on('error', () => {})
  return client
}

test('0.3.13 I1: the exit of the App Server is noticed although a grandchild keeps its stdout open', async (t) => {
  const client = fakeServer(t, 'grandchild-exit')
  let exitEvent = null
  client.on('exit', (error) => { exitEvent = error })
  const started = Date.now()
  await client.start()
  await waitFor(() => exitEvent !== null, 4_000)
  assert.ok(exitEvent, 'the exit event came')
  assert.equal(exitEvent.code, 'app_server_exit')
  assert.ok(Date.now() - started < 3_000, `noticed after ${Date.now() - started} ms, not after the grandchild's 8 s`)
  assert.equal(client.running, false)
  assert.equal(client.child, null)
})

test('0.3.13 I1: stop() called after the exit but before close returns at once', async (t) => {
  const client = fakeServer(t, 'grandchild-exit')
  client.on('exit', () => {})
  await client.start()
  const child = client.child
  await new Promise((done) => (child.exitCode !== null ? done() : child.once('exit', done)))
  // stop() from inside the drain window, before the client marked the session as ended
  const started = Date.now()
  const result = await Promise.race([client.stop().then(() => 'resolved'), sleep(3_000).then(() => 'pending')])
  assert.equal(result, 'resolved')
  assert.ok(Date.now() - started < 1_000, `stop took ${Date.now() - started} ms`)
})

test('0.3.13 I1: stop() on an App Server that ignores SIGTERM ends with SIGKILL after the grace period', async (t) => {
  const client = fakeServer(t, 'ignore-term')
  await client.start()
  const child = client.child
  const started = Date.now()
  const result = await Promise.race([client.stop(300).then(() => 'resolved'), sleep(5_000).then(() => 'pending')])
  assert.equal(result, 'resolved')
  assert.ok(Date.now() - started < 3_000, `stop took ${Date.now() - started} ms`)
  assert.equal(child.signalCode, 'SIGKILL')
})

test('0.3.13 I1: a line a grandchild writes after the exit never reaches the client', async (t) => {
  const client = fakeServer(t, 'grandchild-late-line')
  const notifications = []
  client.on('notification', (notification) => notifications.push(notification))
  client.on('exit', () => {})
  await client.start()
  await sleep(2_000)
  assert.deepEqual(notifications, [], 'the dead session\'s pipe is closed')
})

test('0.3.13: an EPIPE on the App Server stdin (a write just as it died) does not end the Bridge process; the request is rejected', async (t) => {
  // The real race (a write between the death of the App Server and Node handling its exit) ended the Bridge process
  // with an unhandled 'error' event; measured with the real Codex (rec313, rec312). Node drops a queued write when it
  // handles the exit first, so the test raises the stream error the race produces directly.
  const client = fakeServer(t, 'ignore-term')
  const protocolErrors = []
  client.on('protocol-error', (details) => protocolErrors.push(details))
  client.on('exit', () => {})
  await client.start()
  const request = client.request('model/list', {}, 5_000)
  const child = client.child
  child.kill('SIGKILL')
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }))
  await assert.rejects(request, (error) => error.code === 'app_server_exit')
  assert.deepEqual(protocolErrors.filter((details) => details.code === 'app_server_stdin_error'), [{ code: 'app_server_stdin_error', message: 'EPIPE' }])
  for (const name of ['stdout', 'stderr']) assert.ok(child[name].listenerCount('error') > 0, `${name} has an error listener`)
})

function runtimeSetup(t, { environment = {} } = {}) {
  const base = root(t)
  const runtimeRoot = join(base, 'runtime')
  mkdirSync(runtimeRoot)
  mkdirSync(join(base, 'ws'))
  const database = join(base, 'state', 'federation.sqlite3')
  const store = new FederationDurabilityStore(database, { driver: 'better-sqlite3', betterSqlite3Path })
  store.migrate()
  store.close()
  const events = []
  const runtime = new CodexAppServerRuntime({
    config: {
      storage: { database },
      codex: { binary: fakeCodex, expectedVersion: '0.171.0', runtimeRoot, allowedModels: ['gpt-5.6-terra'], startupTimeoutMs: 5_000, requestTimeoutMs: 5_000, turnTimeoutMs: 5_000 },
      agents: [{ id: 'programozo', displayName: 'P', model: 'gpt-5.6-terra', workspacePath: join(base, 'ws'), sandboxMode: 'workspace-write', approvalPolicy: 'never', reasoningEffort: 'high', networkEnabled: false, developerInstructions: 'P', webSearchEnabled: false }],
    },
    environment: { ...process.env, FAKE_CODEX_TOOLS: allowedList, FAKE_CODEX_PROTOCOL_LOG: join(base, 'protocol.jsonl'), ...environment },
    betterSqlite3Path,
    onEvent: (name, details) => events.push({ name, details }),
  })
  t.after(() => runtime.stop())
  return { runtime, events, base }
}

test('0.3.13 I1: the runtime recovers from an App Server crash while a grandchild holds the pipes', async (t) => {
  const pidDir = root(t)
  const pidFile = join(pidDir, 'holders.pid')
  killHolders(t, pidFile)
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_GRANDCHILD_HOLDS_STDIO: '20', FAKE_CODEX_GRANDCHILD_PIDS: pidFile } })
  env.runtime.config.codex.recovery = { backoffBaseMs: 10 }
  await env.runtime.start()
  const generation = env.runtime.generation
  const crashed = Date.now()
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 6_000)
  assert.ok(env.events.some((event) => event.name === 'app_server_recovered'), 'recovered')
  assert.ok(Date.now() - crashed < 5_000, `recovered after ${Date.now() - crashed} ms, not after the grandchild's 20 s`)
  assert.ok(env.runtime.generation > generation)
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'AFTER_GRANDCHILD_CRASH', idempotencyKey: 'gc-1' })
  assert.match(result.response, /AFTER_GRANDCHILD_CRASH/)
})

test('0.3.13 I1: a restart that does not finish in time fails the attempt; the late start changes nothing when it wakes', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  env.runtime.config.codex.recovery = { backoffBaseMs: 10, restartTimeoutMs: 300 }
  const realProbe = env.runtime.probeBinary.bind(env.runtime)
  let probes = 0
  let lateStartWoke = false
  env.runtime.probeBinary = async () => {
    probes += 1
    if (probes === 1) {
      // the first restart hangs beyond the limit, then wakes up after the next attempt succeeded
      await sleep(1_200)
      lateStartWoke = true
    }
    return realProbe()
  }
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 5_000)
  const failed = env.events.find((event) => event.name === 'app_server_recovery_failed')
  assert.equal(failed?.details.code, 'app_server_restart_timeout')
  assert.equal(failed?.details.attempt, 1)
  assert.match(failed?.details.message, /did not finish within 300 ms/)
  assert.ok(env.events.some((event) => event.name === 'app_server_recovered' && event.details.attempt === 2))
  const client = env.runtime.client
  const generation = env.runtime.generation
  const state = env.runtime.state
  await waitFor(() => lateStartWoke, 3_000)
  await sleep(300)
  assert.equal(lateStartWoke, true)
  assert.equal(env.runtime.client, client, 'the late start did not install its own App Server')
  assert.equal(env.runtime.generation, generation)
  assert.equal(env.runtime.state, state, 'the state of the current session stays open and in place')
  assert.equal(env.runtime.isReady(), true)
  assert.equal(env.events.filter((event) => event.name === 'app_server_ready').length, 2, 'the first start and the recovery only')
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'AFTER_ABANDONED_START', idempotencyKey: 'ab-1' })
  assert.match(result.response, /AFTER_ABANDONED_START/)
})

test('0.3.13 I1: the App Server of an abandoned start is stopped at the time limit, and the next attempt takes over', async (t) => {
  const flagDir = root(t)
  const flag = join(flagDir, 'delay-init-once')
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_INIT_DELAY_ONCE: `${flag}:4000` } })
  await env.runtime.start()
  env.runtime.config.codex.recovery = { backoffBaseMs: 10, restartTimeoutMs: 600 }
  writeFileSync(flag, '1')
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.runtime.startingClient?.child, 3_000)
  const hungPid = env.runtime.startingClient.child.pid
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovery_failed'), 3_000)
  assert.equal(env.events.find((event) => event.name === 'app_server_recovery_failed')?.details.code, 'app_server_restart_timeout')
  const alive = () => { try { process.kill(hungPid, 0); return true } catch { return false } }
  await waitFor(() => !alive(), 2_000)
  assert.equal(alive(), false, 'the hanging App Server was stopped at the limit, not when its initialize answered')
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 5_000)
  assert.ok(env.events.some((event) => event.name === 'app_server_recovered' && event.details.attempt === 2))
  await sleep(500)
  assert.equal(env.runtime.isReady(), true)
  assert.ok(env.runtime.state, 'the state of the current session is in place')
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'AFTER_HUNG_INIT', idempotencyKey: 'hi-1' })
  assert.match(result.response, /AFTER_HUNG_INIT/)
})

test('0.3.13 I1: an abandoned start that fails only after the next start took over leaves the new session alone', async (t) => {
  // The hanging App Server ignores SIGTERM, so its stop (and the failure of the abandoned start) comes only after the
  // 5 s grace period, long after the second attempt installed a new session.
  const flagDir = root(t)
  const flag = join(flagDir, 'delay-init-once')
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_INIT_DELAY_ONCE: `${flag}:20000:ignore-term` } })
  await env.runtime.start()
  env.runtime.config.codex.recovery = { backoffBaseMs: 10, restartTimeoutMs: 600 }
  writeFileSync(flag, '1')
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.runtime.startingClient?.child, 3_000)
  const hungChild = env.runtime.startingClient.child
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 5_000)
  assert.ok(env.events.some((event) => event.name === 'app_server_recovered' && event.details.attempt === 2))
  assert.equal(hungChild.exitCode === null && hungChild.signalCode === null, true, 'the abandoned App Server is still in its grace period')
  const state = env.runtime.state
  await waitFor(() => hungChild.signalCode !== null, 8_000)
  assert.equal(hungChild.signalCode, 'SIGKILL')
  await sleep(300)
  assert.equal(env.runtime.state, state, 'the late failure did not clear the state of the new session')
  assert.equal(env.runtime.isReady(), true)
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'AFTER_LATE_FAILURE', idempotencyKey: 'lf-1' })
  assert.match(result.response, /AFTER_LATE_FAILURE/)
})

test('0.3.13 I1: a failed recovery attempt logs the error message, with secrets removed', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  env.runtime.config.codex.recovery = { backoffBaseMs: 10 }
  const realProbe = env.runtime.probeBinary.bind(env.runtime)
  let probes = 0
  env.runtime.probeBinary = async () => {
    probes += 1
    if (probes === 1) {
      const error = new Error('login check failed: Authorization: Bearer sk-secret-123 OPENAI_API_KEY=abc\u0007')
      error.code = 'auth_required'
      throw error
    }
    return realProbe()
  }
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 5_000)
  const failed = env.events.find((event) => event.name === 'app_server_recovery_failed')
  assert.equal(failed?.details.code, 'auth_required')
  assert.match(failed.details.message, /^login check failed/)
  assert.doesNotMatch(failed.details.message, /sk-secret-123|=abc|\u0007/)
  assert.match(failed.details.message, /\[REDACTED\]/)
})

test('0.3.13: an App Server that is gone between the awaits of a run fails it as runtime_unavailable before submission; the task can run again', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  // a verified thread first, so the next run goes straight from the thread to turn/start (no tool-policy check)
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'warm-1' })
  const realClient = env.runtime.client
  const realEnsure = env.runtime.ensureThread.bind(env.runtime)
  let drop = true
  env.runtime.ensureThread = async (agent) => {
    const threadId = await realEnsure(agent)
    // as the exit handler does when the App Server dies while the thread is being prepared
    if (drop) env.runtime.client = null
    return threadId
  }
  await assert.rejects(
    env.runtime.run({ agentId: 'programozo', prompt: 'GONE_BETWEEN_AWAITS', idempotencyKey: 'gone-1' }),
    (error) => error.code === 'runtime_unavailable',
  )
  assert.equal(env.runtime.state.getRun('gone-1').state, 'failed', 'failed before submission, not interrupted_unknown')
  drop = false
  env.runtime.client = realClient
  // never submitted, so not indeterminate: the same task runs when the App Server is back
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'GONE_BETWEEN_AWAITS', idempotencyKey: 'gone-1' })
  assert.match(result.response, /GONE_BETWEEN_AWAITS/)
})

test('0.3.14 L1: a client whose process exited but whose exit is still in the drain window fails the run before submission', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'warm-l1' })
  const realClient = env.runtime.client
  const realEnsure = env.runtime.ensureThread.bind(env.runtime)
  let sent = 0
  let exited = true
  env.runtime.ensureThread = async (agent) => {
    const threadId = await realEnsure(agent)
    // the process is gone (exitCode set) but the client is still installed: running is false
    if (exited) env.runtime.client = { running: false, request: (...args) => { sent += 1; return realClient.request(...args) } }
    return threadId
  }
  await assert.rejects(
    env.runtime.run({ agentId: 'programozo', prompt: 'IN_DRAIN_WINDOW', idempotencyKey: 'drain-1' }),
    (error) => error.code === 'runtime_unavailable',
  )
  assert.equal(sent, 0, 'nothing was sent')
  assert.equal(env.runtime.state.getRun('drain-1').state, 'failed', 'failed before submission, not interrupted_unknown')
  exited = false
  env.runtime.client = realClient
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'IN_DRAIN_WINDOW', idempotencyKey: 'drain-1' })
  assert.match(result.response, /IN_DRAIN_WINDOW/)
})

test('0.3.14 T1: a thread/resume that fails because the App Server died leaves thread/start behind the guard (runtime_unavailable, not indeterminate)', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'warm-t1' })
  const realClient = env.runtime.client
  const realRequest = realClient.request.bind(realClient)
  let died = true
  const methods = []
  realClient.request = async (method, params, timeout) => {
    methods.push(method)
    if (died && method === 'thread/resume') {
      // as the exit handler does: the client is removed, the pending request rejected
      env.runtime.client = null
      throw Object.assign(new Error('Codex App Server exited unexpectedly'), { code: 'app_server_exit' })
    }
    return realRequest(method, params, timeout)
  }
  await assert.rejects(
    env.runtime.run({ agentId: 'programozo', prompt: 'RESUME_DIED', idempotencyKey: 'resume-died-1' }),
    (error) => error.code === 'runtime_unavailable',
  )
  assert.deepEqual(methods, ['thread/resume'], 'no thread/start on a missing client')
  assert.equal(env.runtime.state.getRun('resume-died-1').state, 'failed')
  died = false
  env.runtime.client = realClient
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'RESUME_DIED', idempotencyKey: 'resume-died-1' })
  assert.match(result.response, /RESUME_DIED/)
})

test('0.3.14 L2: an abandoned start that fails in the capability probe with imageGenerationRequired false does not come up', async (t) => {
  const flagDir = root(t)
  const flag = join(flagDir, 'delay-caps-once')
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_CAPS_DELAY_ONCE: `${flag}:4000` } })
  env.runtime.config.codex.imageGenerationRequired = false
  await env.runtime.start()
  env.runtime.config.codex.recovery = { backoffBaseMs: 200, restartTimeoutMs: 600 }
  writeFileSync(flag, '1')
  env.runtime.client.child.kill('SIGKILL')
  await waitFor(() => env.events.some((event) => event.name === 'app_server_recovered'), 6_000)
  assert.equal(env.events.find((event) => event.name === 'app_server_recovery_failed')?.details.code, 'app_server_restart_timeout')
  await sleep(500)
  assert.equal(env.events.filter((event) => event.name === 'app_server_ready').length, 2, 'the first start and the recovery only, not the abandoned start')
  assert.equal(env.runtime.isReady(), true)
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'AFTER_CAPS_HANG', idempotencyKey: 'caps-1' })
  assert.match(result.response, /AFTER_CAPS_HANG/)
})

test('0.3.14 T2: closing the runtime state twice is harmless', (t) => {
  const dir = root(t)
  const database = join(dir, 'state.sqlite3')
  const store = new FederationDurabilityStore(database, { driver: 'better-sqlite3', betterSqlite3Path })
  store.migrate()
  store.close()
  const state = new CodexRuntimeState(database, { betterSqlite3Path })
  state.close()
  assert.doesNotThrow(() => state.close())
})

test('0.3.14 L1: after an outside SIGKILL, inside the exit drain window, the client no longer counts as running and runs fail before submission', async (t) => {
  const pidDir = root(t)
  const pidFile = join(pidDir, 'holders.pid')
  killHolders(t, pidFile)
  // a grandchild holds the pipes, so 'close' does not come and the client stays installed for the drain window
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_GRANDCHILD_HOLDS_STDIO: '20', FAKE_CODEX_GRANDCHILD_PIDS: pidFile } })
  await env.runtime.start()
  const client = env.runtime.client
  const child = client.child
  process.kill(child.pid, 'SIGKILL')
  await new Promise((done) => (child.signalCode !== null ? done() : child.once('exit', done)))
  assert.equal(child.killed, false, 'killed from outside, not by the client')
  assert.equal(env.runtime.client, client, 'still installed: inside the drain window')
  assert.equal(client.running, false)
  assert.throws(() => env.runtime.requireClient(), (error) => error.code === 'runtime_unavailable')
})

test('0.3.14 (security audit run-5): a turn/start that send() refused before writing is a retryable failure, not indeterminate', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'warm-offline' })
  const realClient = env.runtime.client
  const realRequest = realClient.request.bind(realClient)
  let refuse = true
  realClient.request = (method, params, timeout) => {
    // the process died between the guard and the write: send() throws app_server_offline, nothing is written
    if (refuse && method === 'turn/start') return Promise.reject(Object.assign(new Error('Codex App Server is not running'), { code: 'app_server_offline' }))
    return realRequest(method, params, timeout)
  }
  await assert.rejects(
    env.runtime.run({ agentId: 'programozo', prompt: 'REFUSED_WRITE', idempotencyKey: 'offline-1' }),
    (error) => error.code === 'runtime_unavailable',
  )
  const stored = env.runtime.state.getRun('offline-1')
  assert.equal(stored.state, 'failed', 'not interrupted_unknown')
  assert.equal(stored.turnId, null)
  refuse = false
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'REFUSED_WRITE', idempotencyKey: 'offline-1' })
  assert.match(result.response, /REFUSED_WRITE/)
})

const turnStarts = (base) => { try { return readFileSync(join(base, 'protocol.jsonl'), 'utf8').split('\n').filter((line) => line.includes('"turn/start"')).length } catch { return 0 } }

test('0.4.0 T4: a turn/start that was WRITTEN and then lost to a SIGKILL stays interrupted_unknown and is never replayed', async (t) => {
  const env = runtimeSetup(t)
  env.runtime.config.codex.recovery = { backoffBaseMs: 10 }
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'pc-warm' })
  const client = env.runtime.client
  const realRequest = client.request.bind(client)
  client.request = (method, params, timeout) => {
    const pending = realRequest(method, params, timeout)
    // the turn is written to the App Server, which dies before it answers: Codex may already be running it
    if (method === 'turn/start') process.kill(client.child.pid, 'SIGKILL')
    return pending
  }
  await assert.rejects(env.runtime.run({ agentId: 'programozo', prompt: 'POC_C', idempotencyKey: 'pc-1' }))
  const stored = env.runtime.state.getRun('pc-1')
  assert.equal(stored.turnId, null)
  assert.equal(stored.state, 'interrupted_unknown', 'a written turn is never classified as unsent')
  await waitFor(() => env.runtime.isReady(), 6_000)
  await assert.rejects(
    env.runtime.run({ agentId: 'programozo', prompt: 'POC_C', idempotencyKey: 'pc-1' }),
    (error) => error.code === 'runtime_indeterminate',
    'never replayed, so it cannot run twice',
  )
})

test('0.4.0 T5: with the real client and a destroyed stdin at turn/start, nothing is written, the run fails as runtime_unavailable and runs exactly once on retry', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'pa2-warm' })
  const client = env.runtime.client
  const realRequest = client.request.bind(client)
  const before = turnStarts(env.base)
  let armed = true
  client.request = (method, params, timeout) => {
    if (armed && method === 'turn/start') {
      armed = false
      // the EPIPE window: the process still runs (no signalCode yet) but its stdin is already destroyed
      const stdin = client.child.stdin
      client.child.stdin = { destroyed: true, write: () => { throw new Error('must not write') } }
      try { return realRequest(method, params, timeout) } finally { client.child.stdin = stdin }
    }
    return realRequest(method, params, timeout)
  }
  const error = await env.runtime.run({ agentId: 'programozo', prompt: 'POC_A2', idempotencyKey: 'pa2-1' }).then(() => null, (failure) => failure)
  assert.equal(error?.code, 'runtime_unavailable')
  const stored = env.runtime.state.getRun('pa2-1')
  assert.equal(stored.state, 'failed')
  assert.equal(stored.turnId, null)
  assert.equal(turnStarts(env.base) - before, 0, 'the App Server never saw the turn')
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'POC_A2', idempotencyKey: 'pa2-1' })
  assert.match(result.response, /POC_A2/)
  assert.equal(turnStarts(env.base) - before, 1, 'exactly one turn/start in total')
})

test('0.4.0 T5: a client that is not running makes the runtime not ready', async (t) => {
  const pidDir = root(t)
  const pidFile = join(pidDir, 'holders.pid')
  killHolders(t, pidFile)
  // a grandchild holds the pipes: the client stays installed for the drain window, so isReady must use running
  const env = runtimeSetup(t, { environment: { FAKE_CODEX_GRANDCHILD_HOLDS_STDIO: '20', FAKE_CODEX_GRANDCHILD_PIDS: pidFile } })
  await env.runtime.start()
  assert.equal(env.runtime.isReady(), true)
  const client = env.runtime.client
  const child = client.child
  process.kill(child.pid, 'SIGKILL')
  await new Promise((done) => (child.signalCode !== null ? done() : child.once('exit', done)))
  assert.equal(env.runtime.client, client, 'still installed: inside the drain window')
  assert.equal(client.running, false)
  assert.equal(env.runtime.isReady(), false, 'isReady follows client.running')
})

test('0.4.0 I1: app_server_offline before submission (thread/resume in the EPIPE window) becomes runtime_unavailable and the task can run again', async (t) => {
  const env = runtimeSetup(t)
  await env.runtime.start()
  await env.runtime.run({ agentId: 'programozo', prompt: 'WARM_UP', idempotencyKey: 'i1-warm' })
  const client = env.runtime.client
  const realRequest = client.request.bind(client)
  let refuse = true
  client.request = (method, params, timeout) => {
    if (refuse && method === 'thread/resume') return Promise.reject(Object.assign(new Error('Codex App Server is not running'), { code: 'app_server_offline' }))
    return realRequest(method, params, timeout)
  }
  // a refused resume falls back to thread/start; refuse that too, as a dead App Server would
  const realStart = client.request
  client.request = (method, params, timeout) => (refuse && method === 'thread/start'
    ? Promise.reject(Object.assign(new Error('Codex App Server is not running'), { code: 'app_server_offline' }))
    : realStart(method, params, timeout))
  await assert.rejects(env.runtime.run({ agentId: 'programozo', prompt: 'I1_TASK', idempotencyKey: 'i1-1' }), (error) => error.code === 'runtime_unavailable')
  const stored = env.runtime.state.getRun('i1-1')
  assert.equal(stored.state, 'failed')
  assert.equal(stored.errorCode, 'runtime_unavailable')
  refuse = false
  const result = await env.runtime.run({ agentId: 'programozo', prompt: 'I1_TASK', idempotencyKey: 'i1-1' })
  assert.match(result.response, /I1_TASK/)
})

