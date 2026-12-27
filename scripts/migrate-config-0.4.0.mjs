#!/usr/bin/env node
// 0.3.x -> 0.4.0 offline config migration: never edits the source, writes a new private file (wx), then
// validates it with the 0.4.0 loader. Changes: 60-minute turn and runtime lease, explicit
// limits (10 agents, 3 concurrent turns, queue 20 per agent / 60 total), lifecycle "active" and approvalPolicy
// "never" on every agent; the output also passes the runtime sandbox validation.
// Agents, models, efforts, instructions, workspaces, peers and tokens are preserved byte for byte in meaning.
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadServiceConfig } from '../src/config.mjs'
import { sandboxContext } from '../src/sandbox-profile.mjs'

const [source, destination] = process.argv.slice(2)
if (!source || !destination) throw Error('usage: migrate-config-0.4.0.mjs SOURCE_CONFIG OUTPUT_CONFIG')
if (resolve(source) === resolve(destination)) throw Error('source and destination must differ')
const stat = lstatSync(source)
if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
  || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
  throw Error('source config must be private, owned by the user and not a symlink')
}
const buffer = readFileSync(source)
if (buffer.length > 128 * 1024) throw Error('config file exceeds size limit')
const data = JSON.parse(buffer.toString('utf8'))
if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 || !Array.isArray(data.agents) || !data.codex) {
  throw Error('invalid Bridge config structure')
}
const SIXTY_MINUTES = 60 * 60 * 1000
const before = { turn: data.codex.turnTimeoutMs ?? null, lease: data.workers?.runtimeLeaseMs ?? null }
data.codex.turnTimeoutMs = SIXTY_MINUTES
data.workers ??= {}
data.workers.runtimeLeaseMs = SIXTY_MINUTES
data.limits = { maxAgents: 10, maxConcurrentTurns: 3, maxQueuedPerAgent: 20, maxQueuedTotal: 60, ...(data.limits ?? {}) }
// Alert events to BELA, also when a config skips the 0.3.6 migration; an existing setting stays.
data.alerts ??= { to: 'bela' }
// Who may give each agent work: written explicitly; an existing list stays. The
// programozo also takes work from PROGI, PROGI2 and KISPROGI (its review requests, BELA 12131); every other agent only
// from the owner.
const singlePeer = Array.isArray(data.peers) && data.peers.length === 1 ? data.peers[0].id : null
for (const agent of data.agents) {
  const peer = String(agent.federationPeer ?? singlePeer ?? '').toLowerCase()
  if (agent.allowedSenders === undefined && peer) {
    agent.allowedSenders = agent.id === 'programozo'
      ? [`${peer}/bela`, `${peer}/progi`, `${peer}/progi2`, `${peer}/kisprogi`]
      : [`${peer}/bela`]
  }
}
for (const agent of data.agents) {
  agent.lifecycle ??= 'active'
  // No sandbox escalation, also when a config skips the 0.3.6 migration.
  agent.approvalPolicy = 'never'
}
writeFileSync(destination, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
try {
  const loaded = loadServiceConfig(destination)
  sandboxContext({ config: loaded, configPath: destination })
  console.log(`PASS: turn ${before.turn} -> ${SIXTY_MINUTES} ms; lease ${before.lease} -> ${SIXTY_MINUTES} ms; limits ${JSON.stringify(loaded.limits)}; approval never; alerts to ${loaded.alerts.to ?? 'nobody'}; agents ${loaded.agents.map((agent) => `${agent.id} (senders ${agent.allowedSenders.join(' ')})`).join(', ')}; source unchanged`)
} catch (error) {
  unlinkSync(destination)
  throw Error(`migrated config does not load: ${error.message}`)
}
