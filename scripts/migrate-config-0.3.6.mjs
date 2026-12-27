#!/usr/bin/env node
// 0.3.5 -> 0.3.6 offline config migration: never edits the source, writes a new private file
// (wx) and validates it with the 0.3.6 loader. Everything not listed here is preserved.
// - Connectors: every agent gets no ChatGPT-account connector and no web search, except the Gmail-read agent,
//   which gets the Gmail READ tools only (search, id list, message and thread read).
// - No sandbox escalation: every agent gets approvalPolicy "never".
// - Git worktree workspaces: when the git-read agent's workspace is a worktree whose git
//   directory lies outside it, the repository's common git directory is added to that agent's readOnlyRoots,
//   so status/log/diff work in the sandbox while add/commit stay denied.
//   node scripts/migrate-config-0.3.6.mjs SOURCE_CONFIG OUTPUT_CONFIG [--gmail-read-agent ID] [--git-read-agent ID]
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadServiceConfig } from '../src/config.mjs'
import { sandboxContext } from '../src/sandbox-profile.mjs'

export const GMAIL_CONNECTOR_ID = 'connector_2128aebfecb84f64a069897515042a44'
export const GMAIL_READ_ACTIONS = ['batch_read_email', 'batch_read_email_threads', 'read_email', 'read_email_thread', 'search_email_ids', 'search_emails']

/**
 * The common git directory a worktree workspace needs for reading, or null when the workspace has its own
 * `.git` directory (or is not a repository).
 *
 * The workspace (and so its `.git` pointer file) is writable by the agent, so the pointer is never trusted on
 * its own (security audit run-2): the result must be a real `.git` repository directory, the worktree's git
 * directory must lie in its `worktrees/` folder, and git's back-reference stored THERE (outside the workspace)
 * must name exactly this workspace's `.git`. A pointer the agent planted to any other directory fails.
 */
export const MARVEEN_GIT_DIR = join(homedir(), 'marveen', '.git')

export function worktreeCommonGitDir(workspace, { allowedCommonDir = MARVEEN_GIT_DIR } = {}) {
  const dotGit = join(workspace, '.git')
  let stat
  try {
    stat = lstatSync(dotGit)
  } catch {
    return null
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) return null
  if (!stat.isFile()) throw Error(`${dotGit} must be a regular file or directory`)
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))
  if (!match) throw Error(`${dotGit} is not a git worktree pointer`)
  const gitDir = realpathSync(resolve(workspace, match[1]))
  let common = gitDir
  try {
    common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())
  } catch {}
  common = realpathSync(common)
  const refuse = (reason) => { throw Error(`${dotGit} does not point to a genuine worktree of a repository: ${reason}`) }
  // Only the one repository the deployment expects: an exact match after realpath.
  let allowed
  try {
    allowed = realpathSync(allowedCommonDir)
  } catch {
    refuse(`the allowed repository ${allowedCommonDir} does not exist`)
  }
  if (common !== allowed) refuse(`only ${allowedCommonDir} is accepted, not ${common}`)
  if (basename(common) !== '.git') refuse('the common git directory is not named .git')
  const isRepository = () => {
    try {
      return lstatSync(join(common, 'HEAD')).isFile() && lstatSync(join(common, 'objects')).isDirectory()
    } catch {
      return false
    }
  }
  if (!isRepository()) refuse('not a git repository')
  if (dirname(gitDir) !== join(common, 'worktrees')) refuse('the worktree git directory is not in <common>/worktrees')
  const backReference = realpathSync(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()))
  if (backReference !== realpathSync(dotGit)) refuse('the repository does not register this workspace as its worktree')
  return common
}

function parseOptions(args) {
  const options = { gmailAgent: 'programozo', gitAgent: 'programozo' }
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]]
    if (!value) throw Error(`missing value for ${flag}`)
    if (flag === '--gmail-read-agent') options.gmailAgent = value
    else if (flag === '--git-read-agent') options.gitAgent = value
    else throw Error(`unknown option ${flag}`)
  }
  return options
}

export function migrate(data, { gmailAgent, gitAgent, allowedGitDir = MARVEEN_GIT_DIR }) {
  if (!data || data.version !== 1 || !Array.isArray(data.agents)) throw Error('invalid Bridge config structure')
  const notes = []
  // Alert events go to BELA as a short Federation message; an existing setting stays.
  data.alerts ??= { to: 'bela' }
  for (const agent of data.agents) {
    agent.webSearchEnabled = false
    agent.appTools = agent.id === gmailAgent
      ? [{ connectorId: GMAIL_CONNECTOR_ID, slug: 'gmail', actions: GMAIL_READ_ACTIONS }]
      : []
    agent.approvalPolicy = 'never'
    if (agent.id === gitAgent && typeof agent.workspacePath === 'string') {
      const common = worktreeCommonGitDir(agent.workspacePath, { allowedCommonDir: allowedGitDir })
      if (common) {
        const roots = Array.isArray(agent.readOnlyRoots) ? agent.readOnlyRoots : []
        if (!roots.includes(common)) agent.readOnlyRoots = [...roots, common]
        notes.push(`${agent.id}: git worktree, read-only ${common}`)
      }
    }
  }
  return notes
}

async function main() {
  const [source, destination, ...rest] = process.argv.slice(2)
  if (!source || !destination) throw Error('usage: migrate-config-0.3.6.mjs SOURCE_CONFIG OUTPUT_CONFIG [--gmail-read-agent ID] [--git-read-agent ID]')
  const options = parseOptions(rest)
  if (resolve(source) === resolve(destination)) throw Error('source and destination must differ')
  const stat = lstatSync(source)
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw Error('source config must be private, owned by the user and not a symlink')
  }
  if (stat.size > 1024 * 1024) throw Error('source config is too large')
  const data = JSON.parse(readFileSync(source, 'utf8'))
  const notes = migrate(data, options)
  writeFileSync(destination, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    const loaded = loadServiceConfig(destination)
    // the same sandbox validation the runtime runs at start (readOnlyRoots, overlaps, protected paths)
    sandboxContext({ config: loaded, configPath: destination })
    console.log(`PASS: alerts to ${loaded.alerts.to ?? 'nobody'}; ${loaded.agents.map((agent) => `${agent.id}: ${agent.appTools.map((app) => `${app.slug}[${app.actions.length} read tools]`).join(', ') || 'no connectors'}, approval never`).join('; ')}; web search off${notes.length ? `; ${notes.join('; ')}` : ''}; source unchanged`)
  } catch (error) {
    unlinkSync(destination)
    throw Error(`migrated config does not load: ${error.message}`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
