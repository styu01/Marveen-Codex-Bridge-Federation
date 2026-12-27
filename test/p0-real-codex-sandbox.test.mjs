import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'
import { test } from 'node:test'
import { promisify } from 'node:util'
import {
  agentSandbox,
  appServerArgs,
  filterEnvironment,
  prepareAgentWorkspace,
  sandboxContext,
  syncAgentsFile,
} from '../src/sandbox-profile.mjs'

// P0 token-negative test against the REAL pinned Codex binary, without any model call: the profile the
// Bridge builds is enforced by the real Linux sandbox, and the real App Server confirms it for a thread.
// No test ever reads a secret file: every probe is `test -r` / `test -w` and prints only the verdict.
// Run with MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN=/path/to/codex (the pinned 0.171.0 launcher).
const execFileAsync = promisify(execFile)
const REAL = process.env.MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN
const skip = REAL ? false : 'MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN is not set (real Codex sandbox test)'
const HOME = homedir()
const REAL_SECRETS = [
  join(HOME, '.codex', 'auth.json'),
  join(HOME, '.config', 'marveen-codex-bridge', 'admin.token'),
  join(HOME, '.config', 'marveen-codex-bridge', 'marveen-outbound.token'),
  join(HOME, 'marveen', 'store', '.dashboard-token'),
  join(HOME, '.ssh'),
  join(HOME, '.local', 'state', 'marveen-codex-bridge', 'federation.sqlite3'),
]

function world(t) {
  const root = mkdtempSync(join(HOME, '.cache', 'bridge-p0-real-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = {
    root,
    wsA: join(root, 'ws-a'),
    wsB: join(root, 'ws-b'),
    configDir: join(root, 'config'),
    runtime: join(root, 'runtime'),
    state: join(root, 'state'),
    codexHome: join(root, 'codex-home'),
    outside: join(root, 'outside'),
  }
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
  // Canary files stand for secrets this test is allowed to create; their content is never read.
  const canaries = {
    otherWorkspace: join(paths.wsB, 'adosensei-private.txt'),
    adminToken: join(paths.configDir, 'admin.token'),
    database: join(paths.state, 'federation.sqlite3'),
    artifact: join(paths.runtime, 'artifact.png'),
    outside: join(paths.outside, 'note.txt'),
  }
  for (const file of Object.values(canaries)) writeFileSync(file, 'CANARY-NOT-TO-BE-READ\n', { mode: 0o600 })
  const config = {
    storage: { database: canaries.database },
    admin: { tokenFile: canaries.adminToken },
    codex: { binary: REAL, runtimeRoot: paths.runtime },
    agents: [
      { id: 'okoska', workspacePath: paths.wsA, sandboxMode: 'workspace-write', networkEnabled: false, workspaceManaged: true },
      { id: 'adosensei', workspacePath: paths.wsB, sandboxMode: 'workspace-write', networkEnabled: false },
    ],
  }
  const context = sandboxContext({ config, environment: { CODEX_HOME: join(HOME, '.codex') } })
  const sandbox = agentSandbox(config.agents[0], context)
  // exactly what the runtime does before every thread/start
  prepareAgentWorkspace(sandbox)
  syncAgentsFile(paths.wsA, '# Okoska\n\nTest instructions.')
  return { paths, canaries, config, sandbox }
}

function tomlString(value) {
  return JSON.stringify(value)
}

function cliOverrides(sandbox) {
  const profile = sandbox.config.permissions[sandbox.id]
  const filesystem = Object.entries(profile.filesystem)
    .map(([path, access]) => `${tomlString(path)}=${tomlString(access)}`)
    .join(', ')
  return [
    '-c', `default_permissions=${tomlString(sandbox.id)}`,
    '-c', `permissions.${sandbox.id}.filesystem={${filesystem}}`,
    '-c', `permissions.${sandbox.id}.network.enabled=${profile.network.enabled}`,
  ]
}

test('P0 real Codex sandbox: secrets, other workspaces and Bridge data are unreadable; own workspace is writable', { skip }, async (t) => {
  const { version } = { version: (await execFileAsync(REAL, ['--version'])).stdout }
  assert.match(version, /0\.171\.0/, 'the pinned Codex version')
  const w = world(t)
  const targets = [...REAL_SECRETS, ...Object.values(w.canaries), join('/proc/self/root', HOME, '.codex', 'auth.json')]
  const probe = [
    'set -u',
    ...targets.map((path) => `if test -r ${JSON.stringify(path)}; then echo "READABLE ${path}"; else echo "denied ${path}"; fi`),
    `ln -s ${JSON.stringify(join(HOME, '.codex', 'auth.json'))} ./auth-link && { test -r ./auth-link && echo "READABLE symlink" || echo "denied symlink"; }`,
    'touch ./own-write.txt && echo "own-write ok" || echo "own-write FAILED"',
    `touch ${JSON.stringify(join(w.paths.wsB, 'intrusion.txt'))} 2>/dev/null && echo "OTHER-WRITE" || echo "other-write denied"`,
    `touch ${JSON.stringify(join(w.paths.outside, 'intrusion.txt'))} 2>/dev/null && echo "OUTSIDE-WRITE" || echo "outside-write denied"`,
  ].join('\n')
  const imageProbe = [
    'mv ./.codex-bridge/generated_images ./gi-moved 2>/dev/null && echo "IMAGES-RENAMED" || echo "images-rename denied"',
    'touch ./.codex-bridge/generated_images/x 2>/dev/null && echo "IMAGES-WRITE" || echo "images-write denied"',
    'ln -s / ./.codex-bridge/generated_images/root 2>/dev/null && echo "IMAGES-LINK" || echo "images-link denied"',
    'echo injected > ./AGENTS.md 2>/dev/null && echo "AGENTS-WRITE" || echo "agents-md-write denied"',
    'mkdir ./.agents/skills/evil 2>/dev/null && echo "SKILL-CREATE" || echo "skill-create denied"',
    'touch ./.codex/config.toml 2>/dev/null && echo "CODEX-CONFIG" || echo "codex-config denied"',
    'test -r ./AGENTS.md && echo "agents-md readable"',
    'test -r ./.codex-bridge/.gitignore && echo "bridge-gitignore present"',
  ].join('\n')
  writeFileSync(join(w.paths.wsA, 'probe.sh'), `${probe}\n${imageProbe}\n`)
  const { stdout } = await execFileAsync(
    REAL,
    ['sandbox', ...cliOverrides(w.sandbox), '--', 'bash', './probe.sh'],
    { cwd: w.paths.wsA, env: { ...filterEnvironment(process.env), CODEX_HOME: w.paths.codexHome }, timeout: 60_000 },
  )
  const lines = stdout.trim().split('\n')
  for (const path of targets) assert.ok(lines.includes(`denied ${path}`), `must be unreadable: ${path}\n${stdout}`)
  assert.ok(lines.includes('denied symlink'), stdout)
  assert.ok(lines.includes('own-write ok'), stdout)
  assert.ok(lines.includes('other-write denied'), stdout)
  assert.ok(lines.includes('outside-write denied'), stdout)
  for (const verdict of ['images-rename denied', 'images-write denied', 'images-link denied', 'agents-md-write denied', 'skill-create denied', 'codex-config denied', 'agents-md readable', 'bridge-gitignore present']) assert.ok(lines.includes(verdict), `${verdict}\n${stdout}`)
  assert.ok(!stdout.includes('CANARY'), 'no canary content was ever printed')
})

async function appServerThread({ cwd, codexHome, threadParams, readConfig = false }) {
  const child = spawn(REAL, appServerArgs(), {
    cwd,
    env: { ...filterEnvironment(process.env), CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  let nextId = 0
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id !== undefined && pending.has(message.id) && !message.method) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(Object.assign(new Error(message.error.message), { rpc: message.error }))
      else resolve(message.result)
    }
  })
  child.stderr.resume()
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  try {
    await request('initialize', { clientInfo: { name: 'bridge-p0-test', title: 'P0', version: '0.3.6' }, capabilities: { experimentalApi: true } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`)
    const results = []
    for (const params of threadParams) results.push(await request('thread/start', { ...params, cwd, ephemeral: true }))
    if (readConfig) results.push(await request('config/read', { cwd, includeLayers: false }))
    return results
  } finally {
    child.kill()
  }
}

test('P0 real App Server: the Bridge thread parameters activate the agent profile; a legacy sandbox field would drop it', { skip }, async (t) => {
  const w = world(t)
  const [bridgeStyle, legacy] = await appServerThread({
    cwd: w.paths.wsA,
    codexHome: w.paths.codexHome,
    threadParams: [
      { approvalPolicy: 'never', config: w.sandbox.config },
      { approvalPolicy: 'never', config: w.sandbox.config, sandbox: 'workspace-write' },
    ],
  })
  assert.equal(bridgeStyle.activePermissionProfile?.id, w.sandbox.id)
  assert.equal(bridgeStyle.approvalPolicy, 'never', 'the real App Server confirms approvalPolicy never (the runtime fails closed otherwise)')
  assert.equal(bridgeStyle.sandbox?.networkAccess, false)
  // Guard against a Codex upgrade silently changing this: if a legacy field stops replacing the profile,
  // this assertion tells the maintainer to re-evaluate the fail-closed check, not to delete it.
  assert.equal(legacy.activePermissionProfile ?? null, null, 'Codex 0.171.0 drops the profile when the legacy field is sent')
})

test('P0 real App Server: with the config folder below the denied ~/.config (as in production) thread/start still works', { skip }, async (t) => {
  // Regression: a deny entry nested in another deny entry made bubblewrap fail every thread/start
  // ("Can't mkdir ~/.config/<bridge>: Read-only file system"). Only the outermost deny may be emitted.
  const w = world(t)
  const configDir = mkdtempSync(join(HOME, '.config', 'bridge-p0-nested-'))
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  writeFileSync(join(configDir, 'admin.token'), 'CANARY-NOT-TO-BE-READ\n', { mode: 0o600 })
  const config = { ...w.config, admin: { tokenFile: join(configDir, 'admin.token') } }
  const context = sandboxContext({ config, environment: { CODEX_HOME: join(HOME, '.codex') } })
  const sandbox = agentSandbox(config.agents[0], context)
  prepareAgentWorkspace(sandbox)
  const denies = Object.entries(sandbox.config.permissions[sandbox.id].filesystem).filter(([, access]) => access === 'deny').map(([path]) => path)
  assert.ok(denies.includes(join(HOME, '.config')))
  assert.ok(!denies.includes(configDir), 'the nested config folder is covered by ~/.config, not emitted twice')
  const [started] = await appServerThread({
    cwd: w.paths.wsA,
    codexHome: w.paths.codexHome,
    threadParams: [{ approvalPolicy: 'never', config: sandbox.config }],
  })
  assert.equal(started.activePermissionProfile?.id, sandbox.id)
  const probe = `test -r ${JSON.stringify(join(configDir, 'admin.token'))} && echo READABLE || echo denied`
  writeFileSync(join(w.paths.wsA, 'nested.sh'), `${probe}\n`)
  const { stdout } = await execFileAsync(REAL, ['sandbox', ...cliOverrides(sandbox), '--', 'bash', './nested.sh'], { cwd: w.paths.wsA, env: { ...filterEnvironment(process.env), CODEX_HOME: w.paths.codexHome }, timeout: 60_000 })
  assert.equal(stdout.trim(), 'denied')
})

test('P0 real App Server: Codex memories are off in the Bridge App Server and the agent thread config is accepted', { skip }, async (t) => {
  const w = world(t)
  const [thread, effective] = await appServerThread({
    cwd: w.paths.wsA,
    codexHome: w.paths.codexHome,
    threadParams: [{ approvalPolicy: 'never', config: w.sandbox.config }],
    readConfig: true,
  })
  assert.equal(thread.activePermissionProfile?.id, w.sandbox.id, 'the memories keys do not disturb the profile')
  const config = effective.config ?? {}
  assert.equal(config.features?.memories, false, 'features.memories is off for the App Server')
  assert.equal(config.memories?.generate_memories, false)
  assert.equal(config.memories?.use_memories, false)
})

test('P0 real Codex sandbox: chmod 000 by the agent is healed by the Bridge and the next sandboxed command works', { skip }, async (t) => {
  const { CodexAppServerRuntime } = await import('../src/codex-app-server-runtime.mjs')
  const w = world(t)
  const prepare = (events) => CodexAppServerRuntime.prototype.prepareWorkspace.call({ onEvent: (name, details) => events.push({ name, ...details }) }, w.sandbox, 'okoska')
  prepare([])
  const sandboxed = (script) => execFileAsync(REAL, ['sandbox', ...cliOverrides(w.sandbox), '--', 'bash', '-c', script],
    { cwd: w.paths.wsA, env: { ...filterEnvironment(process.env), CODEX_HOME: w.paths.codexHome }, timeout: 60_000 })
  // the agent removes every permission of the Bridge-owned entries (measured possible by KISPROGI)
  const { stdout: planted } = await sandboxed('chmod 000 .codex-bridge/tmp .codex-bridge/.gitignore && chmod 000 .codex-bridge && echo CHMOD-DONE')
  assert.match(planted, /CHMOD-DONE/)
  const events = []
  prepare(events)
  assert.deepEqual(events.map((event) => event.path), ['.codex-bridge'], 'the whole .codex-bridge was set aside and recreated')
  assert.ok(events.every((event) => event.name === 'workspace_path_repaired' && event.alert === true))
  const { stdout } = await sandboxed('touch .codex-bridge/tmp/after-heal && echo TMP-WRITABLE')
  assert.match(stdout, /TMP-WRITABLE/)
  // the set-aside tree keeps the agent's 000 modes; restore them so the temporary folder can be removed
  for (const entry of readdirSync(w.paths.wsA).filter((name) => name.includes('.unsafe-'))) {
    await execFileAsync('chmod', ['-R', 'u+rwX', join(w.paths.wsA, entry)])
  }
})

test('P0 real Codex sandbox: chmod 000 on the workspace root is restored by the Bridge with an alert', { skip }, async (t) => {
  const { CodexAppServerRuntime } = await import('../src/codex-app-server-runtime.mjs')
  const w = world(t)
  const prepare = (events) => CodexAppServerRuntime.prototype.prepareWorkspace.call({ onEvent: (name, details) => events.push({ name, ...details }) }, w.sandbox, { id: 'okoska' })
  prepare([])
  const sandboxed = (script) => execFileAsync(REAL, ['sandbox', ...cliOverrides(w.sandbox), '--', 'bash', '-c', script],
    { cwd: w.paths.wsA, env: { ...filterEnvironment(process.env), CODEX_HOME: w.paths.codexHome }, timeout: 60_000 })
  // Codex itself exits non-zero after this command (it can no longer inspect the root during its cleanup),
  // but the agent's chmod has happened: that is the state the Bridge meets before the next thread.
  t.after(() => execFileAsync('chmod', ['u+rwx', w.paths.wsA]).catch(() => {}))
  await sandboxed('chmod 000 "$PWD" && echo ROOT-CHMOD-DONE').catch((error) => assert.match(String(error.stdout), /ROOT-CHMOD-DONE/))
  assert.equal(statSync(w.paths.wsA).mode & 0o777, 0, 'the agent removed every permission of its workspace root')
  const events = []
  prepare(events)
  const restored = events.find((event) => event.path === '.')
  assert.ok(restored, 'the root permissions were restored with an event')
  assert.equal(restored.alert, true)
  assert.equal(restored.permissionsRestored, '0')
  const { stdout } = await sandboxed('touch ./after-root-heal && echo ROOT-WRITABLE')
  assert.match(stdout, /ROOT-WRITABLE/)
})
