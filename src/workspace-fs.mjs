import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'

// The Bridge runs as the same user as the agent and writes into the agent's workspace from outside the
// sandbox. Every directory below the workspace root may be renamed or replaced by the agent at any moment
// (measured with Codex 0.171.0: `.codex-bridge` can be renamed and recreated next to the read-only
// `generated_images` bind). A path-based operation could therefore be redirected outside the workspace.
// These helpers give openat(2) semantics through /proc/self/fd: each component is resolved relative to an
// already opened directory and opened with O_NOFOLLOW, so a component that is (or becomes) a link is never
// followed, and a renamed directory keeps being addressed through its descriptor.

const DIRECTORY_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW

function unsafe(message, cause) {
  const error = new Error(message)
  error.code = 'sandbox_workspace_path_unsafe'
  if (cause) error.cause = cause
  return error
}

function checkedName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255 || name === '.' || name === '..'
    || name.includes('/') || name.includes('\0')) {
    throw unsafe(`invalid workspace entry name '${String(name)}'`)
  }
  return name
}

/** The path of an entry inside an opened directory, resolved by the kernel relative to that descriptor. */
export function entryPath(directoryFd, name) {
  return `/proc/self/fd/${directoryFd}/${checkedName(name)}`
}

/**
 * Opens a trusted root (an agent workspace from the configuration). The root itself must be a real
 * directory reached without any link: its parent lies outside the agent's writable area.
 */
export function openRootDirectory(path) {
  let descriptor
  try {
    if (realpathSync(path) !== path) throw new Error('path is not canonical')
    descriptor = openSync(path, DIRECTORY_FLAGS)
    if (!fstatSync(descriptor).isDirectory()) throw new Error('not a directory')
    return descriptor
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor)
    throw unsafe('the workspace root must be a real directory', error)
  }
}

/**
 * Opens (and with `create`, first creates) one directory inside an opened directory without following a
 * link. `mode` is applied with fchmod when given (Bridge-owned directories are 700).
 */
export function openDirectoryAt(parentFd, name, { create = false, mode = null } = {}) {
  const path = entryPath(parentFd, name)
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw unsafe(`cannot create workspace directory '${name}'`, error)
    }
  }
  let descriptor
  try {
    descriptor = openSync(path, DIRECTORY_FLAGS)
    if (!fstatSync(descriptor).isDirectory()) throw new Error('not a directory')
    if (mode !== null) fchmodSync(descriptor, mode)
    return descriptor
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor)
    throw unsafe(`A Bridge-managed workspace path must be a real directory: ${name}`, error)
  }
}

/** Walks `parts` below an opened directory; every step is O_NOFOLLOW. The caller closes the result. */
export function openDirectoryBeneath(rootFd, parts, options = {}) {
  if (!Array.isArray(parts) || parts.length === 0) throw unsafe('a workspace directory path needs at least one component')
  let current = rootFd
  try {
    for (const part of parts) {
      const next = openDirectoryAt(current, part, options)
      if (current !== rootFd) closeSync(current)
      current = next
    }
    return current
  } catch (error) {
    if (current !== rootFd) closeSync(current)
    throw error
  }
}

export function withDirectory(fd, callback) {
  try {
    return callback(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Copies an already opened regular source file into a new file `name` of an opened directory: created
 * exclusively, never through a link, mode 600, at most `maxBytes`. A partial copy is removed.
 */
export function copyIntoDirectory(sourceFd, directoryFd, name, { maxBytes }) {
  const target = entryPath(directoryFd, name)
  const output = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  let complete = false
  try {
    const outputStat = fstatSync(output)
    if (!outputStat.isFile() || outputStat.nlink !== 1) throw unsafe('the mirrored file is not a new regular file')
    // Created exclusively with mode 600; the umask can only remove bits, so no chmod is needed.
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let total = 0
    let position = 0
    for (;;) {
      const read = readSync(sourceFd, buffer, 0, buffer.length, position)
      if (read === 0) break
      total += read
      if (total > maxBytes) throw unsafe('the source file grew past the size limit')
      let written = 0
      while (written < read) written += writeSync(output, buffer, written, read - written)
      position += read
    }
    complete = true
    return total
  } finally {
    closeSync(output)
    if (!complete) {
      try { unlinkSync(target) } catch {}
    }
  }
}

/** Ensures a small regular file `name` in an opened directory has exactly `content` (mode 600, no link). */
export function ensureFileContentAt(directoryFd, name, content) {
  const wanted = Buffer.from(content)
  let descriptor
  try {
    descriptor = openSync(entryPath(directoryFd, name), fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600)
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('not a single-link regular file')
    fchmodSync(descriptor, 0o600)
    const current = Buffer.alloc(Math.min(stat.size, wanted.length + 1))
    const read = current.length > 0 ? readSync(descriptor, current, 0, current.length, 0) : 0
    if (read !== wanted.length || !current.subarray(0, read).equals(wanted)) {
      ftruncateSync(descriptor, 0)
      let written = 0
      while (written < wanted.length) written += writeSync(descriptor, wanted, written, wanted.length - written, written)
    }
  } catch (error) {
    throw unsafe(`The workspace file '${name}' must be a regular file`, error)
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function isUnsafeEntry(error) {
  const code = error?.cause?.code ?? error?.code
  // ENXIO: a unix socket where a regular file belongs (open() of a socket); also a foreign entry to move aside
  // EACCES/EPERM: the agent removed the permissions (chmod 000) of an entry the Bridge owns; moving
  // it aside needs write access to the parent only, which the Bridge has.
  return code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ENXIO' || code === 'EACCES' || code === 'EPERM' || code === 'EEXIST' || /not a (directory|single-link regular file)/.test(String(error?.cause?.message ?? ''))
}

/**
 * Moves an unexpected entry (a link, a file where a directory belongs, a hard-linked file) out of the way inside
 * the same directory, without following it, so the Bridge can recreate its own entry. Returns the new name.
 */
export function moveAsideAt(parentFd, name) {
  const aside = `${checkedName(name)}.unsafe-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  renameSync(entryPath(parentFd, name), entryPath(parentFd, aside))
  return aside
}

/**
 * Self-healing variant for Bridge-owned entries: when the agent replaced the entry with a link or
 * something else, it is moved aside (never followed), recreated, and `onRepair` is told what happened. A task
 * therefore never fails for good because of a planted link.
 */
export function openOwnedDirectoryAt(parentFd, name, { mode = 0o700, onRepair = () => {} } = {}) {
  try {
    return openDirectoryAt(parentFd, name, { create: true, mode })
  } catch (error) {
    if (!isUnsafeEntry(error)) throw error
    const aside = moveAsideAt(parentFd, name)
    onRepair({ name, movedTo: aside })
    return openDirectoryAt(parentFd, name, { create: true, mode })
  }
}

export function ensureOwnedFileContentAt(directoryFd, name, content, { onRepair = () => {} } = {}) {
  try {
    ensureFileContentAt(directoryFd, name, content)
  } catch (error) {
    if (!isUnsafeEntry(error)) throw error
    const aside = moveAsideAt(directoryFd, name)
    onRepair({ name, movedTo: aside })
    ensureFileContentAt(directoryFd, name, content)
  }
}

/** Moves an entry that was set aside in one opened directory into another one (e.g. `.codex-bridge/unsafe`). */
export function moveBetween(fromFd, name, toFd) {
  renameSync(entryPath(fromFd, name), entryPath(toFd, name))
}
