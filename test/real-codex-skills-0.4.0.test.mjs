import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'
import { test } from 'node:test'
import { appServerArgs, filterEnvironment } from '../src/sandbox-profile.mjs'
import { SkillLibrary } from '../src/skill-library.mjs'

// F3 against the REAL pinned Codex 0.171.0 App Server, no model call: a skill installed by the Bridge in one
// agent workspace is a repo-level skill of that workspace only. Run with MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN.
const REAL = process.env.MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN
const skip = REAL ? false : 'MARVEEN_CODEX_BRIDGE_REAL_CODEX_BIN is not set (real Codex skills test)'

test('F3 real App Server: okoska sees its Bridge-installed skill, adosensei does not', { skip }, async (t) => {
  const base = mkdtempSync(join(homedir(), '.cache', 'bridge-skills-real-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const wsA = join(base, 'ws-okoska')
  const wsB = join(base, 'ws-adosensei')
  const codexHome = join(base, 'codex-home')
  for (const dir of [wsA, wsB, codexHome]) mkdirSync(dir, { recursive: true })
  const library = new SkillLibrary({ root: join(base, 'skill-library') })
  const meta = library.add({
    name: 'magyar-nyelvi-minoseg-teszt',
    version: '1.0.0',
    description: 'Teszt skill a hidas izolaciohoz.',
    files: { 'SKILL.md': '---\nname: magyar-nyelvi-minoseg-teszt\ndescription: Teszt skill a hidas izolaciohoz.\n---\n# Teszt\n' },
    actor: 'test',
  })
  library.install(wsA, meta)
  const child = spawn(REAL, appServerArgs(), { cwd: base, env: { ...filterEnvironment(process.env), CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => child.kill())
  const pending = new Map()
  let nextId = 0
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id !== undefined && pending.has(message.id) && !message.method) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
  })
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  await request('initialize', { clientInfo: { name: 'bridge-f3-test', title: 'F3', version: '0.4.0' }, capabilities: { experimentalApi: true } })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`)
  const result = await request('skills/list', { cwds: [wsA, wsB], forceReload: true })
  const repoSkills = (cwd) => (result.data.find((entry) => entry.cwd === cwd)?.skills ?? []).filter((skill) => skill.scope === 'repo').map((skill) => skill.name)
  assert.deepEqual(repoSkills(wsA), ['magyar-nyelvi-minoseg-teszt'])
  assert.deepEqual(repoSkills(wsB), [])
})
