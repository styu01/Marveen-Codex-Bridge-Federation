import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { openDirectoryAt, openRootDirectory } from './workspace-fs.mjs'

// 0.4.0, F3. Skills reach an agent only as a copy in its workspace (`.agents/skills/<name>/`), which Codex
// 0.171.0 reads as repository-level skills of that working directory and of no other (measured by BELA;
// `skills/extraRoots/set` is global and cannot separate agents). The library is admin-managed and immutable
// per version; every installed copy carries a marker and is hash-checked before each turn.
export const SKILL_NAME = /^[a-z][a-z0-9-]{1,63}$/
export const SKILL_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const SKILL_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3}$/
const MAX_FILES = 50
const MAX_TOTAL_BYTES = 512 * 1024
const MAX_DESCRIPTION = 300
const MARKER = '.bridge-skill.json'
// Claude Code tool names and constructs that do not exist in Codex: a skill that relies on them would
// silently misbehave, so the admin must remove them from the Codex version first.
const CLAUDE_ONLY = [
  /\bTodoWrite\b/, /\bAskUserQuestion\b/, /\bWebFetch\b/, /\bWebSearch\b/, /\bNotebookEdit\b/,
  /\bSkill tool\b/i, /\bTask tool\b/i, /\bmcp__[A-Za-z0-9_]+/, /\bsubagent_type\b/, /\bExitPlanMode\b/,
  /\bCLAUDE\.md\b/, /\$CLAUDE_[A-Z_]+/, /\.claude\/skills/,
]

function fail(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function filesHash(entries) {
  const lines = [...entries].sort((a, b) => (a.path < b.path ? -1 : 1)).map((entry) => `${entry.path}\0${entry.sha256}`)
  return sha256(lines.join('\n'))
}

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  // Checked and re-moded through one descriptor: a path-based chmod could follow a link swapped in between.
  let descriptor
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
    if (!fstatSync(descriptor).isDirectory()) throw new Error('not a directory')
    fchmodSync(descriptor, 0o700)
  } catch (error) {
    throw fail('unsafe_path', `${path} must be a real directory`, 500)
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

// A workspace copy is agent-reachable: it is read with the same bounds an upload has (plus the marker), so an
// oversized or exploded tree is treated as tampered instead of being read into memory.
const TREE_MAX_ENTRIES = MAX_FILES + 1
const TREE_MAX_BYTES = MAX_TOTAL_BYTES + 4096
const TREE_MAX_DEPTH = 5

/** Reads a regular file through one non-blocking, no-follow descriptor: a FIFO or link swapped in is refused. */
function readRegularFile(path, rel, maxBytes) {
  let descriptor
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    throw fail('skill_tampered', `unreadable entry inside skill: ${rel}`, 409)
  }
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile()) throw fail('skill_tampered', `special file inside skill: ${rel}`, 409)
    if (stat.size > maxBytes) throw fail('skill_tampered', 'skill tree exceeds the size limits', 409)
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(descriptor, bytes, offset, bytes.length - offset, offset)
      if (read === 0) break
      offset += read
    }
    if (offset !== stat.size) throw fail('skill_tampered', `skill file changed while read: ${rel}`, 409)
    return bytes
  } finally {
    closeSync(descriptor)
  }
}

/** Directory names, at most `limit` of them, without reading a huge listing into memory first. */
function listDirectory(directory, limit) {
  const handle = opendirSync(directory)
  const names = []
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      names.push(entry.name)
      if (names.length > limit) throw fail('skill_tampered', 'skill tree has too many entries', 409)
    }
  } finally {
    handle.closeSync()
  }
  return names.sort()
}

/** Reads every regular file below `root` (no links, no special files, bounded) as { path, bytes }. */
function readTree(root) {
  const out = []
  let entries = 0
  let bytes = 0
  const walk = (directory, depth) => {
    if (depth > TREE_MAX_DEPTH) throw fail('skill_tampered', 'skill tree is too deep', 409)
    for (const name of listDirectory(directory, TREE_MAX_ENTRIES * 4)) {
      entries += 1
      if (entries > TREE_MAX_ENTRIES * 4) throw fail('skill_tampered', 'skill tree has too many entries', 409)
      const path = join(directory, name)
      const stat = lstatSync(path)
      const rel = relative(root, path).split(sep).join('/')
      if (stat.isSymbolicLink()) throw fail('skill_tampered', `link inside skill: ${rel}`, 409)
      if (stat.isDirectory()) walk(path, depth + 1)
      else if (stat.isFile()) {
        if (out.length + 1 > TREE_MAX_ENTRIES || bytes + stat.size > TREE_MAX_BYTES) throw fail('skill_tampered', 'skill tree exceeds the size limits', 409)
        const content = readRegularFile(path, rel, TREE_MAX_BYTES - bytes)
        bytes += content.length
        out.push({ path: rel, bytes: content })
      } else throw fail('skill_tampered', `special file inside skill: ${rel}`, 409)
    }
  }
  walk(root, 0)
  return out
}

export class SkillLibrary {
  constructor({ root, clock = Date.now }) {
    this.root = root
    this.clock = clock
  }

  versionDir(name, version) {
    return join(this.root, name, version)
  }

  /** Validates an upload; returns the normalized file list and a lint report (Claude-only constructs). */
  validate({ name, version, description, files }) {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw fail('invalid_skill_name', 'name must match ^[a-z][a-z0-9-]{1,63}$')
    if (typeof version !== 'string' || !SKILL_VERSION.test(version)) throw fail('invalid_skill_version', 'version must be MAJOR.MINOR.PATCH')
    if (typeof description !== 'string' || description.trim().length === 0 || description.length > MAX_DESCRIPTION || /[\r\n\0]/.test(description)) {
      throw fail('invalid_skill_description', 'description must be a single line of at most 300 characters')
    }
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw fail('invalid_skill_files', 'files must be an object of path -> text')
    const entries = Object.entries(files)
    if (entries.length === 0 || entries.length > MAX_FILES) throw fail('invalid_skill_files', `a skill has 1 to ${MAX_FILES} files`)
    let total = 0
    const normalized = []
    for (const [path, content] of entries) {
      if (typeof path !== 'string' || !SKILL_PATH.test(path) || path.split('/').some((part) => part === '..' || part === '.' || part === MARKER)) {
        throw fail('invalid_skill_path', `invalid file path: ${String(path).slice(0, 120)}`)
      }
      if (typeof content !== 'string' || content.includes('\0')) throw fail('invalid_skill_content', `${path} must be text`)
      const bytes = Buffer.from(content, 'utf8')
      total += bytes.length
      normalized.push({ path, bytes, sha256: sha256(bytes) })
    }
    if (total > MAX_TOTAL_BYTES) throw fail('skill_too_large', `a skill is at most ${MAX_TOTAL_BYTES} bytes`)
    if (!normalized.some((entry) => entry.path === 'SKILL.md')) throw fail('skill_md_missing', 'SKILL.md is required')
    const lint = []
    for (const entry of normalized) {
      const text = entry.bytes.toString('utf8')
      for (const pattern of CLAUDE_ONLY) {
        const match = pattern.exec(text)
        if (match) lint.push({ path: entry.path, construct: match[0] })
      }
    }
    return { normalized, lint, sha256: filesHash(normalized) }
  }

  add({ name, version, description, files, actor }) {
    const { normalized, lint, sha256: hash } = this.validate({ name, version, description, files })
    if (lint.length > 0) {
      throw Object.assign(fail('skill_has_claude_only_constructs', 'remove the Claude-specific tool references before adding the Codex version', 422), { lint })
    }
    const target = this.versionDir(name, version)
    if (existsSync(target)) {
      const existing = this.get(name, version)
      if (existing.sha256 === hash) return { ...existing, duplicate: true }
      throw fail('skill_version_exists', `${name}@${version} already exists with different content; publish a new version`, 409)
    }
    privateDir(this.root)
    privateDir(join(this.root, name))
    const staging = join(this.root, name, `.${version}.${randomUUID()}.tmp`)
    privateDir(join(staging, 'files'))
    for (const entry of normalized) {
      const path = join(staging, 'files', ...entry.path.split('/'))
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, entry.bytes, { mode: 0o600, flag: 'wx' })
    }
    const meta = {
      name,
      version,
      description: description.trim(),
      sha256: hash,
      files: normalized.map((entry) => ({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes.length })),
      addedAtMs: this.clock(),
      addedBy: typeof actor === 'string' ? actor.slice(0, 80) : 'admin',
    }
    writeFileSync(join(staging, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(staging, target)
    return { ...meta, duplicate: false }
  }

  get(name, version) {
    if (!SKILL_NAME.test(name) || !SKILL_VERSION.test(version)) throw fail('skill_not_found', 'skill not found', 404)
    const path = join(this.versionDir(name, version), 'meta.json')
    if (!existsSync(path)) throw fail('skill_not_found', `${name}@${version} is not in the library`, 404)
    return JSON.parse(readFileSync(path, 'utf8'))
  }

  list() {
    if (!existsSync(this.root)) return []
    const out = []
    for (const name of readdirSync(this.root).sort()) {
      if (!SKILL_NAME.test(name)) continue
      for (const version of readdirSync(join(this.root, name)).sort()) {
        if (SKILL_VERSION.test(version)) out.push(this.get(name, version))
      }
    }
    return out
  }

  /** Re-reads a library version from disk and checks it against its recorded hash. */
  verifyLibrary(name, version) {
    const meta = this.get(name, version)
    const files = readTree(join(this.versionDir(name, version), 'files'))
    const actual = filesHash(files.map((file) => ({ path: file.path, sha256: sha256(file.bytes) })))
    if (actual !== meta.sha256) throw fail('skill_library_tampered', `${name}@${version} in the library does not match its hash`, 409)
    return { meta, files }
  }

  /**
   * Runs `callback(skills)` with `skills` = the workspace's `.agents/skills` reached through descriptors from the
   * workspace root, every step O_NOFOLLOW (security audit run-4). In an external workspace `.agents` belongs to the
   * project and is writable by the agent: a link swapped in after the workspace preparation can no longer point the
   * Bridge's install, quarantine or removal at another agent's skills. `.agents` is created if missing and never
   * re-moded; `skills` is Bridge-owned (700).
   */
  withSkillsDir(workspace, callback) {
    let rootFd
    let agentsFd
    let skillsFd
    try {
      try {
        rootFd = openRootDirectory(realpathSync(workspace))
        agentsFd = openDirectoryAt(rootFd, '.agents', { create: true })
        skillsFd = openDirectoryAt(agentsFd, 'skills', { create: true, mode: 0o700 })
      } catch (error) {
        throw fail('unsafe_path', '.agents/skills must be a real directory chain inside the workspace', 409)
      }
      return callback(`/proc/self/fd/${skillsFd}`)
    } finally {
      for (const fd of [skillsFd, agentsFd, rootFd]) if (fd !== undefined) closeSync(fd)
    }
  }

  /** Copies a verified library version into the workspace (replacing only a Bridge-installed copy). */
  install(workspace, skill) {
    return this.withSkillsDir(workspace, (skills) => this.installInto(skills, skill))
  }

  installInto(skills, { name, version }) {
    const { meta, files } = this.verifyLibrary(name, version)
    const target = join(skills, name)
    if (existsSync(target) && !existsSync(join(target, MARKER))) {
      throw fail('skill_name_conflict', `.agents/skills/${name} exists and was not installed by the Bridge`, 409)
    }
    const staging = join(skills, `.${name}.${randomUUID()}.tmp`)
    privateDir(staging)
    for (const file of files) {
      const path = join(staging, ...file.path.split('/'))
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, file.bytes, { mode: 0o600, flag: 'wx' })
    }
    writeFileSync(join(staging, MARKER), `${JSON.stringify({ name, version, sha256: meta.sha256 })}\n`, { mode: 0o600, flag: 'wx' })
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
    return { name, version, sha256: meta.sha256 }
  }

  uninstall(workspace, name) {
    return this.withSkillsDir(workspace, (skills) => {
      const target = join(skills, name)
      if (!existsSync(target)) return false
      if (!existsSync(join(target, MARKER))) throw fail('skill_name_conflict', `.agents/skills/${name} was not installed by the Bridge`, 409)
      rmSync(target, { recursive: true, force: true })
      return true
    })
  }

  /** Hash of the copy in the workspace (marker excluded), or null when it is missing or not a Bridge copy. */
  installedHash(workspace, name) {
    return this.withSkillsDir(workspace, (skills) => this.installedHashIn(skills, name))
  }

  installedHashIn(skills, name) {
    const target = join(skills, name)
    if (!existsSync(target) || !existsSync(join(target, MARKER))) return null
    const files = readTree(target).filter((file) => file.path !== MARKER)
    return filesHash(files.map((file) => ({ path: file.path, sha256: sha256(file.bytes) })))
  }

  /**
   * Before a turn: every assigned skill must be present and byte-identical to its library version. A changed
   * copy is moved to quarantine (outside the workspace) and replaced with a clean copy; Bridge-installed
   * skills that are no longer assigned are removed. Returns what was done, for the event log. Everything runs in
   * one `.agents/skills` directory opened through descriptors (withSkillsDir).
   */
  reconcile(workspace, assigned, { quarantineRoot }) {
    return this.withSkillsDir(workspace, (skills) => {
      const report = { installed: [], quarantined: [], removed: [] }
      const wanted = new Map(assigned.map((skill) => [skill.name, skill]))
      for (const skill of assigned) {
        let hash
        try {
          hash = this.installedHashIn(skills, skill.name)
        } catch (error) {
          if (error.code !== 'skill_tampered') throw error
          hash = 'tampered'
        }
        if (hash === skill.sha256) continue
        if (hash !== null) {
          privateDir(quarantineRoot)
          const destination = join(quarantineRoot, `${skill.name}-${this.clock()}-${randomUUID().slice(0, 8)}`)
          renameSync(join(skills, skill.name), destination)
          report.quarantined.push({ name: skill.name, quarantine: destination })
        }
        this.installInto(skills, skill)
        report.installed.push(skill.name)
      }
      for (const name of readdirSync(skills)) {
        if (wanted.has(name) || name.startsWith('.')) continue
        if (existsSync(join(skills, name, MARKER))) {
          rmSync(join(skills, name), { recursive: true, force: true })
          report.removed.push(name)
        }
      }
      return report
    })
  }
}

export function skillSetHash(skills = []) {
  return sha256(JSON.stringify([...skills].map((skill) => [skill.name, skill.version, skill.sha256]).sort()))
}
