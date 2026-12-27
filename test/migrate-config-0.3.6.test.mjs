import './fixtures/isolated-home.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { GMAIL_CONNECTOR_ID, migrate, worktreeCommonGitDir } from '../scripts/migrate-config-0.3.6.mjs'
import { validateReadOnlyRoots } from '../src/sandbox-profile.mjs'

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-migrate-036-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
}

function worktreeLayout(t) {
  const dir = root(t)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
  const workspace = join(dir, 'review-worktree')
  git(repo, 'worktree', 'add', '-q', '--detach', workspace)
  return { dir, repo, workspace }
}

test('0.3.6 migration: a git worktree workspace gets its common git directory as read-only root (M1)', (t) => {
  const { repo, workspace } = worktreeLayout(t)
  const allowed = { allowedCommonDir: join(repo, '.git') }
  assert.equal(worktreeCommonGitDir(workspace, allowed), realpathSync(join(repo, '.git')))
  assert.equal(worktreeCommonGitDir(repo, allowed), null, 'a normal repository has its own .git directory')
  assert.throws(() => worktreeCommonGitDir(workspace), /only .*marveen\/\.git is accepted/, 'by default only the Marveen repository')
  const data = { version: 1, agents: [
    { id: 'programozo', workspacePath: workspace, approvalPolicy: 'manual', readOnlyRoots: [] },
    { id: 'okoska', workspacePath: repo, approvalPolicy: 'manual' },
  ] }
  const notes = migrate(data, { gmailAgent: 'programozo', gitAgent: 'programozo', allowedGitDir: join(repo, '.git') })
  assert.deepEqual(data.agents[0].readOnlyRoots, [realpathSync(join(repo, '.git'))])
  assert.equal(data.agents[1].readOnlyRoots, undefined)
  assert.match(notes[0], /git worktree/)
  // a second run does not duplicate the entry
  migrate(data, { gmailAgent: 'programozo', gitAgent: 'programozo', allowedGitDir: join(repo, '.git') })
  assert.equal(data.agents[0].readOnlyRoots.length, 1)
})

test('0.3.6 migration: every agent gets approvalPolicy never, connectors only for the Gmail-read agent (M2)', (t) => {
  const dir = root(t)
  const data = { version: 1, agents: [
    { id: 'programozo', workspacePath: join(dir, 'a'), approvalPolicy: 'manual' },
    { id: 'okoska', workspacePath: join(dir, 'b'), approvalPolicy: 'manual', webSearchEnabled: true },
  ] }
  migrate(data, { gmailAgent: 'programozo', gitAgent: 'programozo' })
  assert.deepEqual(data.agents.map((agent) => agent.approvalPolicy), ['never', 'never'])
  assert.deepEqual(data.alerts, { to: 'bela' })
  assert.equal(data.agents[0].appTools[0].connectorId, GMAIL_CONNECTOR_ID)
  assert.deepEqual(data.agents[1].appTools, [])
  assert.deepEqual(data.agents.map((agent) => agent.webSearchEnabled), [false, false])
})

test('0.3.6 migration script: the output loads, passes the sandbox validation, the source is unchanged', (t) => {
  const { dir, workspace } = worktreeLayout(t)
  // production layout: the config folder is separate from the repository (it is a protected path)
  const cfg = join(dir, 'cfg')
  mkdirSync(cfg)
  const token = (name, char) => { writeFileSync(join(cfg, name), char.repeat(40), { mode: 0o600 }); chmodSync(join(cfg, name), 0o600) }
  token('admin.token', 'a'); token('inbound.token', 'b'); token('outbound.token', 'c')
  mkdirSync(join(dir, 'runtime'))
  const source = join(cfg, 'config.json')
  const config = {
    version: 1, systemId: 'codex', listen: { host: '127.0.0.1', port: 0 }, storage: { database: join(dir, 'state', 'federation.sqlite3') },
    codex: { binary: process.execPath, expectedVersion: '0.171.0', runtimeRoot: join(dir, 'runtime') },
    admin: { tokenFile: './admin.token' },
    agents: [{ id: 'programozo', displayName: 'P', model: 'gpt-5.6-terra', workspacePath: workspace, sandboxMode: 'workspace-write', approvalPolicy: 'manual', reasoningEffort: 'high' }],
    peers: [{ id: 'marveen', baseUrl: 'http://127.0.0.1:9', inboundTokenFile: './inbound.token', outboundTokenFile: './outbound.token' }],
  }
  writeFileSync(source, JSON.stringify(config, null, 2), { mode: 0o600 })
  chmodSync(source, 0o600)
  const before = readFileSync(source)
  const output = join(cfg, 'config-0.3.6.json')
  // The CLI accepts only the Marveen repository: a worktree of any other repository is refused, nothing is written.
  assert.throws(() => execFileSync(process.execPath, [resolve('scripts/migrate-config-0.3.6.mjs'), source, output], { stdio: 'pipe' }), /only .*marveen\/\.git is accepted/)
  assert.equal(existsSync(output), false)
  // With a plain workspace (no worktree) the CLI migrates and validates.
  const plain = JSON.parse(readFileSync(source, 'utf8'))
  mkdirSync(join(dir, 'plain-ws'))
  plain.agents[0].workspacePath = join(dir, 'plain-ws')
  writeFileSync(source, JSON.stringify(plain, null, 2), { mode: 0o600 })
  const before2 = readFileSync(source)
  const stdout = execFileSync(process.execPath, [resolve('scripts/migrate-config-0.3.6.mjs'), source, output], { encoding: 'utf8' })
  assert.match(stdout, /^PASS: alerts to bela; programozo: gmail\[6 read tools\], approval never; web search off; source unchanged/)
  assert.deepEqual(readFileSync(source), before2)
  const migrated = JSON.parse(readFileSync(output, 'utf8')).agents[0]
  assert.equal(migrated.approvalPolicy, 'never')
  assert.equal(migrated.readOnlyRoots, undefined)
  assert.throws(() => execFileSync(process.execPath, [resolve('scripts/migrate-config-0.3.6.mjs'), source, output], { stdio: 'ignore' }), 'wx: an existing output is never overwritten')
  void before
})

test('0.3.6 readOnlyRoots: the Marveen tree only as exactly marveen/.git, no credential store (L4)', () => {
  const home = homedir()
  const context = { protectedList: [], workspaces: [], toolchain: [resolve(dirname(process.execPath), '..')] }
  const check = (path) => () => validateReadOnlyRoots({ id: 'programozo', readOnlyRoots: [path] }, context)
  assert.doesNotThrow(check(join(home, 'marveen', '.git')))
  assert.doesNotThrow(check(resolve(dirname(process.execPath), '..', 'lib')), 'inside the Node installation (a toolchain root)')
  // KISPROGI r3 I4: other Node versions or the nvm folder itself are no longer allowed
  assert.throws(check(join(home, '.nvm')), /readOnlyRoots/)
  assert.throws(check(join(home, '.nvm', 'versions', 'node', 'v0.0.0-not-the-running-one')), /readOnlyRoots/)
  for (const path of [
    join(home, 'marveen'), join(home, 'marveen', 'agents'), join(home, 'marveen', 'agents', 'progi'), join(home, 'marveen', '.env'),
    join(home, 'marveen', 'store'), join(home, 'marveen', 'src'), join(home, 'marveen', '.git', 'worktrees'),
    join(home, '.claude'), join(home, '.config', 'x'), join(home, '.ssh'), join(home, '.codex'), join(home, '.aws'), join(home, '.local', 'share', 'keyrings'),
    // KISPROGI r2 R-L2: allowlist, so stores nobody listed are refused too
    join(home, '.gemini'), join(home, '.local', 'share', 'marveen-gemini-bridge'), join(home, '.local', 'state'), join(home, '.bash_history'),
    '/mnt/c', '/etc', join(home, '.cache'), join(home, 'Documents'),
  ]) {
    assert.throws(check(path), /readOnlyRoots/, path)
  }
})

test('0.3.6 migration script: an output the runtime sandbox validation would refuse is removed, not left behind', (t) => {
  const dir = root(t)
  const cfg = join(dir, 'cfg')
  mkdirSync(cfg)
  const token = (name, char) => { writeFileSync(join(cfg, name), char.repeat(40), { mode: 0o600 }); chmodSync(join(cfg, name), 0o600) }
  token('admin.token', 'a'); token('inbound.token', 'b'); token('outbound.token', 'c')
  mkdirSync(join(dir, 'runtime'))
  mkdirSync(join(dir, 'ws'))
  const source = join(cfg, 'config.json')
  // The loader accepts an existing readOnlyRoots directory; the sandbox validation refuses the config folder.
  writeFileSync(source, JSON.stringify({
    version: 1, systemId: 'codex', listen: { host: '127.0.0.1', port: 0 }, storage: { database: join(dir, 'state', 'federation.sqlite3') },
    codex: { binary: process.execPath, expectedVersion: '0.171.0', runtimeRoot: join(dir, 'runtime') },
    admin: { tokenFile: './admin.token' },
    agents: [{ id: 'programozo', displayName: 'P', model: 'gpt-5.6-terra', workspacePath: join(dir, 'ws'), sandboxMode: 'workspace-write', reasoningEffort: 'high', readOnlyRoots: [cfg] }],
    peers: [{ id: 'marveen', baseUrl: 'http://127.0.0.1:9', inboundTokenFile: './inbound.token', outboundTokenFile: './outbound.token' }],
  }, null, 2), { mode: 0o600 })
  chmodSync(source, 0o600)
  const output = join(cfg, 'config-0.3.6.json')
  assert.throws(() => execFileSync(process.execPath, [resolve('scripts/migrate-config-0.3.6.mjs'), source, output], { stdio: 'pipe' }), /readOnlyRoots overlaps a protected path/)
  assert.equal(existsSync(output), false, 'no half-valid config is left for deployment')
})

test('0.3.6 migration: a .git pointer the agent forged never becomes a read-only root (security audit run-2)', (t) => {
  const { dir, repo, workspace } = worktreeLayout(t)
  // a second, genuine worktree of the same repository (another workspace)
  const other = join(dir, 'other-worktree')
  git(repo, 'worktree', 'add', '-q', '--detach', other)
  const secret = join(dir, 'private-documents')
  mkdirSync(secret)
  const otherRepo = join(dir, 'other-repo')
  mkdirSync(otherRepo)
  git(otherRepo, 'init', '-q')
  const forge = (target) => writeFileSync(join(workspace, '.git'), `gitdir: ${target}\n`)
  for (const [target, reason] of [
    [secret, /not named \.git|not a git repository|genuine worktree/],
    [join(otherRepo, '.git'), /worktrees|genuine worktree/],
    [readFileSync(join(other, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim(), /does not register this workspace/],
  ]) {
    forge(target)
    assert.throws(() => worktreeCommonGitDir(workspace, { allowedCommonDir: join(repo, '.git') }), reason, target)
  }
  // a forged structure named .git with a back-reference, but no repository (HEAD, objects) behind it
  const fake = join(dir, 'fake', '.git')
  mkdirSync(join(fake, 'worktrees', 'x'), { recursive: true })
  writeFileSync(join(fake, 'worktrees', 'x', 'gitdir'), `${join(workspace, '.git')}\n`)
  writeFileSync(join(fake, 'worktrees', 'x', 'commondir'), '../..\n')
  forge(join(fake, 'worktrees', 'x'))
  assert.throws(() => worktreeCommonGitDir(workspace, { allowedCommonDir: fake }), /not a git repository/)
  // a symlinked .git is refused as well
  rmSync(join(workspace, '.git'))
  symlinkSync(join(repo, '.git'), join(workspace, '.git'))
  assert.throws(() => worktreeCommonGitDir(workspace, { allowedCommonDir: join(repo, '.git') }), /regular file or directory/)
})

test('0.3.6 migration: the KISPROGI r2 PoC (gitdir: ~/.gemini) is refused; only the git-read agent gets a read-only root', (t) => {
  const { repo, workspace } = worktreeLayout(t)
  writeFileSync(join(workspace, '.git'), `gitdir: ${join(homedir(), '.gemini')}\n`)
  assert.throws(() => worktreeCommonGitDir(workspace), /genuine worktree|does not exist|only .*accepted/)
  const data = { version: 1, agents: [{ id: 'programozo', workspacePath: workspace }] }
  assert.throws(() => migrate(data, { gmailAgent: 'programozo', gitAgent: 'programozo' }))
  // gitAgent narrowing: a worktree workspace of another agent gets nothing
  const second = worktreeLayout(t)
  const two = { version: 1, agents: [{ id: 'programozo', workspacePath: join(second.dir, 'plain') }, { id: 'okoska', workspacePath: second.workspace }] }
  mkdirSync(join(second.dir, 'plain'))
  migrate(two, { gmailAgent: 'programozo', gitAgent: 'programozo', allowedGitDir: join(second.repo, '.git') })
  assert.equal(two.agents[1].readOnlyRoots, undefined, 'okoska is not the git-read agent')
  void repo
})

test('0.3.6 migration: a gitdir planted inside the workspace that points at the real repository is refused by the worktrees check', (t) => {
  const { repo, workspace } = worktreeLayout(t)
  const planted = join(workspace, '.planted-gitdir')
  mkdirSync(planted)
  writeFileSync(join(planted, 'commondir'), `${join(repo, '.git')}\n`)
  writeFileSync(join(planted, 'gitdir'), `${join(workspace, '.git')}\n`)
  writeFileSync(join(workspace, '.git'), `gitdir: ${planted}\n`)
  assert.throws(() => worktreeCommonGitDir(workspace, { allowedCommonDir: join(repo, '.git') }), /not in <common>\/worktrees/)
})
