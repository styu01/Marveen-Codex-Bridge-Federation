import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker, isMainThread, workerData } from 'node:worker_threads'
import { deflateSync } from 'node:zlib'

// Racer thread: agent A's own process swapping a directory of its workspace for a link to agent B's workspace.
if (!isMainThread) {
  const { wsA, stopAt } = workerData
  while (Date.now() < stopAt) {
    try { renameSync(`${wsA}/docs`, `${wsA}/docs.real`) } catch {}
    try { renameSync(`${wsA}/evil`, `${wsA}/docs`) } catch {}
    try { renameSync(`${wsA}/docs`, `${wsA}/evil`) } catch {}
    try { renameSync(`${wsA}/docs.real`, `${wsA}/docs`) } catch {}
  }
  process.exit(0)
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) { crc ^= byte; for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)) }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const name = Buffer.from(type, 'ascii'); const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name, data])))
  return Buffer.concat([length, name, data, crc])
}
function png(gray) {
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 0
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, gray]))), chunk('IEND', Buffer.alloc(0))])
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('0.3.12 artifact registration never reads another agent workspace, even while the agent swaps a directory for a link (security audit run-4)', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'bridge-artifact-race-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const wsA = join(base, 'agents', 'a', 'workspace')
  const wsB = join(base, 'agents', 'b', 'workspace')
  mkdirSync(join(wsA, 'docs'), { recursive: true })
  mkdirSync(join(wsB, 'private'), { recursive: true })
  mkdirSync(join(base, 'runtime'))
  const own = png(0x11)
  const secret = png(0xee)
  writeFileSync(join(wsA, 'docs', 'scan.png'), own)
  writeFileSync(join(wsB, 'private', 'scan.png'), secret)
  symlinkSync(join(wsB, 'private'), join(wsA, 'evil'))
  const { ArtifactManager } = await import('../src/artifact-manager.mjs')
  const inserted = []
  const state = { findArtifact: () => null, insertArtifact: (record) => { inserted.push(record); return record }, getArtifact: (id) => inserted.find((record) => record.artifactId === id) ?? null }
  const manager = new ArtifactManager({ state, runtimeRoot: join(base, 'runtime'), agents: [{ id: 'a', workspacePath: wsA }, { id: 'b', workspacePath: wsB }] })
  assert.throws(() => manager.register({ runId: 'r0', agentId: 'a', workspaceRelativePath: 'evil/scan.png' }), (error) => error.code === 'image_artifact_symlink_rejected')
  const stopAt = Date.now() + 4_000
  const worker = new Worker(new URL(import.meta.url), { workerData: { wsA, stopAt } })
  const outcomes = {}
  let attempts = 0
  while (Date.now() < stopAt) {
    attempts += 1
    try {
      const { record } = manager.register({ runId: `r${attempts}`, agentId: 'a', workspaceRelativePath: 'docs/scan.png' })
      const key = record.sha256 === sha(secret) ? 'AGENT_B_FILE' : record.sha256 === sha(own) ? 'own' : 'other'
      outcomes[key] = (outcomes[key] ?? 0) + 1
    } catch (error) {
      outcomes[error.code ?? 'error'] = (outcomes[error.code ?? 'error'] ?? 0) + 1
    }
  }
  await new Promise((resolve) => worker.once('exit', resolve))
  assert.ok(attempts > 200, `enough attempts (${attempts})`)
  assert.equal(outcomes.AGENT_B_FILE ?? 0, 0, `never agent B's file: ${JSON.stringify(outcomes)}`)
  assert.ok((outcomes.own ?? 0) > 0, `the own file still registers: ${JSON.stringify(outcomes)}`)
})
