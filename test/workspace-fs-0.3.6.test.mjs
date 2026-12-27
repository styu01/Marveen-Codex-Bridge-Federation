import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  copyIntoDirectory,
  ensureFileContentAt,
  ensureOwnedFileContentAt,
  entryPath,
  openDirectoryAt,
  openDirectoryBeneath,
  openOwnedDirectoryAt,
  openRootDirectory,
  withDirectory,
} from '../src/workspace-fs.mjs'

// Security audit marveen-codex-bridge run-1 (lead: mirrorGeneratedImage path-based copy + chmod). Measured with
// the real Codex 0.171.0 sandbox: the agent CAN rename `.codex-bridge` and recreate it next to the read-only
// generated_images bind. These tests replay that rename/link swap at every step the Bridge relies on.

function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-wsfs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(join(workspace, '.codex-bridge', 'generated_images'), { recursive: true })
  mkdirSync(outside)
  chmodSync(outside, 0o755)
  writeFileSync(join(outside, 'keep.txt'), 'outside\n')
  chmodSync(join(outside, 'keep.txt'), 0o644)
  const source = join(root, 'image.png')
  writeFileSync(source, Buffer.alloc(3000, 7))
  return { root, workspace, outside, source }
}

const outsideUnchanged = (w) => {
  assert.equal(statSync(w.outside).mode & 0o777, 0o755, 'the outside directory mode is unchanged')
  assert.deepEqual(readdirSync(w.outside).sort(), ['keep.txt', ...(w.outsideExtra ?? [])].sort(), 'nothing was created outside the workspace')
  assert.equal(statSync(join(w.outside, 'keep.txt')).mode & 0o777, 0o644)
}

test('workspace-fs: a .codex-bridge that is a link is never followed', (t) => {
  const w = world(t)
  rmSync(join(w.workspace, '.codex-bridge'), { recursive: true })
  symlinkSync(w.outside, join(w.workspace, '.codex-bridge'))
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  assert.throws(() => openDirectoryBeneath(rootFd, ['.codex-bridge', 'generated_images']), (error) => error.code === 'sandbox_workspace_path_unsafe')
  assert.throws(() => openDirectoryAt(rootFd, '.codex-bridge', { create: true, mode: 0o700 }), (error) => error.code === 'sandbox_workspace_path_unsafe')
  outsideUnchanged(w)
})

test('workspace-fs: the agent renames .codex-bridge and plants a link while the Bridge copies; the copy stays in the real directory', (t) => {
  const w = world(t)
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  const imagesFd = openDirectoryBeneath(rootFd, ['.codex-bridge', 'generated_images'])
  // The swap happens after the Bridge opened the directory (the old code checked, then used the path).
  renameSync(join(w.workspace, '.codex-bridge'), join(w.workspace, 'cb-moved'))
  symlinkSync(w.outside, join(w.workspace, '.codex-bridge'))
  const sourceFd = openSync(w.source, 'r')
  t.after(() => closeSync(sourceFd))
  withDirectory(imagesFd, (fd) => copyIntoDirectory(sourceFd, fd, 'ig_1.png', { maxBytes: 1024 * 1024 }))
  const copy = join(w.workspace, 'cb-moved', 'generated_images', 'ig_1.png')
  assert.deepEqual(readFileSync(copy), readFileSync(w.source))
  assert.equal(statSync(copy).mode & 0o777, 0o600)
  outsideUnchanged(w)
})

test('workspace-fs: a pre-planted link at the destination name is refused, the link target is untouched', (t) => {
  const w = world(t)
  symlinkSync(join(w.outside, 'keep.txt'), join(w.workspace, '.codex-bridge', 'generated_images', 'ig_2.png'))
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  const sourceFd = openSync(w.source, 'r')
  t.after(() => closeSync(sourceFd))
  assert.throws(() => withDirectory(openDirectoryBeneath(rootFd, ['.codex-bridge', 'generated_images']),
    (fd) => copyIntoDirectory(sourceFd, fd, 'ig_2.png', { maxBytes: 1024 * 1024 })), (error) => error.code === 'EEXIST')
  assert.equal(readFileSync(join(w.outside, 'keep.txt'), 'utf8'), 'outside\n')
  outsideUnchanged(w)
})

test('workspace-fs: a source over the limit leaves no partial copy; invalid names are refused', (t) => {
  const w = world(t)
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  const sourceFd = openSync(w.source, 'r')
  t.after(() => closeSync(sourceFd))
  withDirectory(openDirectoryBeneath(rootFd, ['.codex-bridge', 'generated_images']), (fd) => {
    assert.throws(() => copyIntoDirectory(sourceFd, fd, 'big.png', { maxBytes: 1000 }), (error) => error.code === 'sandbox_workspace_path_unsafe')
    for (const name of ['..', '.', '', 'a/b', 'x\0y']) assert.throws(() => entryPath(fd, name), (error) => error.code === 'sandbox_workspace_path_unsafe')
  })
  assert.equal(existsSync(join(w.workspace, '.codex-bridge', 'generated_images', 'big.png')), false)
})

test('workspace-fs: the workspace root must be canonical; .gitignore through a link is refused', (t) => {
  const w = world(t)
  symlinkSync(w.workspace, join(w.root, 'ws-link'))
  assert.throws(() => openRootDirectory(join(w.root, 'ws-link')), (error) => error.code === 'sandbox_workspace_path_unsafe')
  // A link in an earlier component is not caught by O_NOFOLLOW (last component only): the canonical check is.
  symlinkSync(w.root, join(w.root, 'root-link'))
  assert.throws(() => openRootDirectory(join(w.root, 'root-link', 'ws')), (error) => error.code === 'sandbox_workspace_path_unsafe')
  symlinkSync(join(w.outside, 'keep.txt'), join(w.workspace, '.codex-bridge', '.gitignore'))
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  assert.throws(() => withDirectory(openDirectoryAt(rootFd, '.codex-bridge'), (fd) => ensureFileContentAt(fd, '.gitignore', '*\n')),
    (error) => error.code === 'sandbox_workspace_path_unsafe')
  assert.equal(readFileSync(join(w.outside, 'keep.txt'), 'utf8'), 'outside\n')
  outsideUnchanged(w)
})

test('workspace-fs: ensureFileContentAt creates, keeps and repairs the file with mode 600', (t) => {
  const w = world(t)
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  const path = join(w.workspace, '.codex-bridge', '.gitignore')
  withDirectory(openDirectoryAt(rootFd, '.codex-bridge'), (fd) => ensureFileContentAt(fd, '.gitignore', '*\n'))
  assert.equal(readFileSync(path, 'utf8'), '*\n')
  writeFileSync(path, '!important\n*\nmore\n')
  chmodSync(path, 0o644)
  withDirectory(openDirectoryAt(rootFd, '.codex-bridge'), (fd) => ensureFileContentAt(fd, '.gitignore', '*\n'))
  assert.equal(readFileSync(path, 'utf8'), '*\n')
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('workspace-fs: an existing regular destination file is never overwritten (L6, COPYFILE_EXCL equivalent)', (t) => {
  const w = world(t)
  const existing = join(w.workspace, '.codex-bridge', 'generated_images', 'ig_3.png')
  writeFileSync(existing, 'agent wrote this\n')
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  const sourceFd = openSync(w.source, 'r')
  t.after(() => closeSync(sourceFd))
  assert.throws(() => withDirectory(openDirectoryBeneath(rootFd, ['.codex-bridge', 'generated_images']),
    (fd) => copyIntoDirectory(sourceFd, fd, 'ig_3.png', { maxBytes: 1024 * 1024 })), (error) => error.code === 'EEXIST')
  assert.equal(readFileSync(existing, 'utf8'), 'agent wrote this\n')
})

test('workspace-fs: self-healing moves a file, a link, a hard link, a FIFO or a directory aside and recreates the Bridge entry (L3)', (t) => {
  const w = world(t)
  const bridge = join(w.workspace, '.codex-bridge')
  writeFileSync(join(w.outside, 'shared.txt'), 'outside\n')
  const plant = {
    tmp: () => writeFileSync(join(bridge, 'tmp'), 'a file where a directory belongs'),
    generated_images: () => { rmSync(join(bridge, 'generated_images'), { recursive: true }); symlinkSync(w.outside, join(bridge, 'generated_images')) },
  }
  for (const create of Object.values(plant)) create()
  const repairs = []
  const rootFd = openRootDirectory(w.workspace)
  t.after(() => closeSync(rootFd))
  withDirectory(openOwnedDirectoryAt(rootFd, '.codex-bridge', { onRepair: (item) => repairs.push(item) }), (bridgeFd) => {
    for (const name of Object.keys(plant)) closeSync(openOwnedDirectoryAt(bridgeFd, name, { onRepair: (item) => repairs.push(item) }))
    // .gitignore variants: a hard link to an outside file, then a directory, then a FIFO
    linkSync(join(w.outside, 'shared.txt'), join(bridge, '.gitignore'))
    ensureOwnedFileContentAt(bridgeFd, '.gitignore', '*\n', { onRepair: (item) => repairs.push(item) })
    assert.equal(readFileSync(join(w.outside, 'shared.txt'), 'utf8'), 'outside\n', 'the hard-linked outside file is untouched')
    rmSync(join(bridge, '.gitignore'))
    mkdirSync(join(bridge, '.gitignore'))
    ensureOwnedFileContentAt(bridgeFd, '.gitignore', '*\n', { onRepair: (item) => repairs.push(item) })
    rmSync(join(bridge, '.gitignore'))
    execFileSync('mkfifo', [join(bridge, '.gitignore')])
    ensureOwnedFileContentAt(bridgeFd, '.gitignore', '*\n', { onRepair: (item) => repairs.push(item) })
    // a unix socket (open() gives ENXIO) is moved aside as well (security audit run-2 hardening)
    rmSync(join(bridge, '.gitignore'))
    const server = createServer().listen(join(bridge, '.gitignore'))
    t.after(() => server.close())
    ensureOwnedFileContentAt(bridgeFd, '.gitignore', '*\n', { onRepair: (item) => repairs.push(item) })
  })
  assert.deepEqual(repairs.map((item) => item.name), ['tmp', 'generated_images', '.gitignore', '.gitignore', '.gitignore', '.gitignore'])
  for (const item of repairs) assert.match(item.movedTo, /\.unsafe-\d+-[0-9a-f]+$/)
  assert.ok(statSync(join(bridge, 'tmp')).isDirectory())
  assert.ok(lstatSync(join(bridge, 'generated_images')).isDirectory())
  assert.equal(readFileSync(join(bridge, '.gitignore'), 'utf8'), '*\n')
  outsideUnchanged({ ...w, outsideExtra: ['shared.txt'] })
})
