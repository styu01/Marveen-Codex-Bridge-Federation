import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isValidSegment } from './federation-contract.mjs'
import { requiredPeerConfiguration } from './peer-config.mjs'
import { BRIDGE_ALLOWED_MODELS, isValidModelEffort } from './model-policy.mjs'

const MAX_CONFIG_BYTES = 128 * 1024
const MIN_TOKEN_LENGTH = 32
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])
const SANDBOX_MODES = new Set(['read-only', 'workspace-write'])
const APPROVAL_POLICIES = new Set(['never', 'manual'])
const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const DEFAULT_ALLOWED_MODELS = BRIDGE_ALLOWED_MODELS
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/
// 0.4.0: stable, lower-case agent ids; an archived id is a tombstone and can never be reused.
// KISPROGI 0.4.0 M1: per-agent intake allowlist of qualified federation senders (lowercase system/agent)
export const DEFAULT_ALLOWED_SENDER = 'bela/bela'
// the owner agent on the agent's own peer (the Marveen main agent); live peer id 'bela', so bela/bela
const OWNER_AGENT = 'bela'
const QUALIFIED_SENDER = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}$/

export const AGENT_ID = /^[a-z][a-z0-9_-]{1,31}$/
export const HARD_MAX_AGENTS = 10
export const AGENT_LIFECYCLES = Object.freeze(['active', 'paused'])
// One Codex turn may take up to 60 minutes; the runtime lease is renewed while it runs.
export const DEFAULT_TURN_TIMEOUT_MS = 3_600_000
export const DEFAULT_RUNTIME_LEASE_MS = 3_600_000

function privateRegularFile(path, label) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file and not a symbolic link`)
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${label} permissions must not grant group/other access`)
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the service user`)
  }
}

function resolveFile(configPath, value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} is required`)
  }
  return isAbsolute(value) ? resolve(value) : resolve(dirname(configPath), value)
}

function readToken(path, label) {
  privateRegularFile(path, label)
  const token = readFileSync(path, 'utf8').trim()
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`${label} must contain at least ${MIN_TOKEN_LENGTH} characters`)
  }
  if (/[\r\n]/.test(token)) throw new Error(`${label} must contain exactly one line`)
  return token
}

function integer(value, fallback, { min, max }, label) {
  const selected = value ?? fallback
  if (!Number.isSafeInteger(selected) || selected < min || selected > max) {
    throw new Error(`${label} must be between ${min} and ${max}`)
  }
  return selected
}

function boolean(value, fallback, label) {
  const selected = value ?? fallback
  if (typeof selected !== 'boolean') throw new Error(`${label} must be a boolean`)
  return selected
}

function boundedNonEmptyString(value, fallback, max, label) {
  const selected = value ?? fallback
  if (
    typeof selected !== 'string'
    || selected.length === 0
    || selected.length > max
  ) {
    throw new Error(`${label} is invalid`)
  }
  return selected
}

function modelAllowlist(value) {
  const selected = value ?? DEFAULT_ALLOWED_MODELS
  if (!Array.isArray(selected) || selected.length === 0 || selected.length > 20) {
    throw new Error('codex.allowedModels must contain between 1 and 20 models')
  }
  const models = selected.map((model) => {
    if (typeof model !== 'string' || !MODEL_NAME.test(model)) {
      throw new Error('codex.allowedModels contains an invalid model name')
    }
    return model
  })
  if (new Set(models).size !== models.length) {
    throw new Error('codex.allowedModels must not contain duplicates')
  }
  return models
}

function absoluteExistingDirectory(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute directory`)
  }
  const path = resolve(value)
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error(`${label} must be a real directory without symbolic-link traversal`)
  }
  return path
}

function executable(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute executable path`)
  }
  const path = realpathSync(resolve(value))
  const stat = statSync(path)
  if (!stat.isFile() || (stat.mode & 0o111) === 0) {
    throw new Error(`${label} must resolve to an executable regular file`)
  }
  return path
}

export function loadServiceConfig(path) {
  const configPath = resolve(path)
  privateRegularFile(configPath, 'config file')
  const raw = readFileSync(configPath)
  if (raw.length > MAX_CONFIG_BYTES) throw new Error('config file is too large')
  let input
  try {
    input = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('config file is not valid JSON')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('config root must be an object')
  }
  if (input.version !== 1) throw new Error('unsupported config version')
  if (!isValidSegment(input.systemId)) throw new Error('systemId is invalid')
  if (!input.listen || !LOOPBACK.has(input.listen.host)) {
    throw new Error('listen.host must be loopback')
  }
  const port = integer(input.listen.port, 0, { min: 0, max: 65535 }, 'listen.port')
  const database = resolveFile(configPath, input.storage?.database, 'storage.database')
  if (!input.codex || typeof input.codex !== 'object') {
    throw new Error('codex configuration is required')
  }
  const codexBinary = executable(input.codex.binary, 'codex.binary')
  if (
    typeof input.codex.expectedVersion !== 'string'
    || !/^\d+\.\d+\.\d+$/.test(input.codex.expectedVersion)
  ) {
    throw new Error('codex.expectedVersion must be an exact semantic version')
  }
  const runtimeRoot = absoluteExistingDirectory(input.codex.runtimeRoot, 'codex.runtimeRoot')
  const allowedModels = modelAllowlist(input.codex.allowedModels)
  const adminTokenFile = resolveFile(configPath, input.admin?.tokenFile, 'admin.tokenFile')
  const adminToken = readToken(adminTokenFile, 'admin token file')
  const maxAgents = integer(input.limits?.maxAgents, HARD_MAX_AGENTS, { min: 1, max: HARD_MAX_AGENTS }, 'limits.maxAgents')
  const maxQueuedPerAgent = integer(input.limits?.maxQueuedPerAgent, 20, { min: 1, max: 100 }, 'limits.maxQueuedPerAgent')
  const limits = {
    maxAgents,
    maxConcurrentTurns: integer(input.limits?.maxConcurrentTurns, 3, { min: 1, max: HARD_MAX_AGENTS }, 'limits.maxConcurrentTurns'),
    maxQueuedPerAgent,
    maxQueuedTotal: integer(input.limits?.maxQueuedTotal, 60, { min: maxQueuedPerAgent, max: 1000 }, 'limits.maxQueuedTotal'),
  }
  if (!Array.isArray(input.agents) || input.agents.length === 0 || input.agents.length > maxAgents) {
    throw new Error(`agents must contain between 1 and ${maxAgents} entries`)
  }
  const tombstones = input.agentTombstones ?? []
  if (!Array.isArray(tombstones) || tombstones.length > 1000 || tombstones.some((id) => typeof id !== 'string' || !AGENT_ID.test(id))) {
    throw new Error('agentTombstones must be a list of agent ids')
  }
  const tombstoneSet = new Set(tombstones)
  const agentIds = new Set()
  const agents = input.agents.map((agent) => {
    if (!agent || typeof agent !== 'object' || !isValidSegment(agent.id) || !AGENT_ID.test(agent.id)) {
      throw new Error('agent id is invalid')
    }
    if (agentIds.has(agent.id)) throw new Error(`duplicate agent '${agent.id}'`)
    if (tombstoneSet.has(agent.id)) throw new Error(`agent id '${agent.id}' belongs to an archived agent and cannot be reused`)
    const lifecycle = agent.lifecycle ?? 'active'
    if (!AGENT_LIFECYCLES.includes(lifecycle)) throw new Error(`agent '${agent.id}' lifecycle is invalid`)
    agentIds.add(agent.id)
    if (typeof agent.displayName !== 'string' || agent.displayName.length > 120) {
      throw new Error(`agent '${agent.id}' displayName is invalid`)
    }
    if (typeof agent.model !== 'string' || !MODEL_NAME.test(agent.model)) {
      throw new Error(`agent '${agent.id}' model is invalid`)
    }
    if (!allowedModels.includes(agent.model)) {
      throw new Error(`agent '${agent.id}' model is not present in codex.allowedModels`)
    }
    const workspacePath = absoluteExistingDirectory(
      agent.workspacePath,
      `agent '${agent.id}' workspacePath`,
    )
    const sandboxMode = agent.sandboxMode ?? 'read-only'
    if (!SANDBOX_MODES.has(sandboxMode)) {
      throw new Error(`agent '${agent.id}' sandboxMode is invalid`)
    }
    const approvalPolicy = agent.approvalPolicy ?? 'never'
    if (!APPROVAL_POLICIES.has(approvalPolicy)) {
      throw new Error(`agent '${agent.id}' approvalPolicy is invalid`)
    }
    const reasoningEffort = agent.reasoningEffort ?? 'high'
    if (!REASONING_EFFORTS.has(reasoningEffort) && reasoningEffort !== 'none') {
      throw new Error(`agent '${agent.id}' reasoningEffort is invalid`)
    }
    if (!isValidModelEffort(agent.model, reasoningEffort, { existingConfig: true })) {
      throw new Error(`agent '${agent.id}' reasoningEffort is unsupported for model '${agent.model}'`)
    }
    if (
      agent.developerInstructions !== undefined
      && (
        typeof agent.developerInstructions !== 'string'
        || Buffer.byteLength(agent.developerInstructions) > 100 * 1024
      )
    ) {
      throw new Error(`agent '${agent.id}' developerInstructions is invalid`)
    }
    let readOnlyRoots = []
    if (agent.readOnlyRoots !== undefined) {
      if (!Array.isArray(agent.readOnlyRoots) || agent.readOnlyRoots.length > 10) {
        throw new Error(`agent '${agent.id}' readOnlyRoots must be an array of at most 10 directories`)
      }
      readOnlyRoots = agent.readOnlyRoots.map((root, index) => {
        const label = `agent '${agent.id}' readOnlyRoots[${index}]`
        try {
          return absoluteExistingDirectory(root, label)
        } catch (error) {
          if (String(error.message).startsWith(label)) throw error
          throw new Error(`${label} must be an existing directory`)
        }
      })
    }
    const skills = agent.skills ?? []
    if (!Array.isArray(skills) || skills.length > 12) throw new Error(`agent '${agent.id}' skills must be a list of at most 12 skills`)
    const skillNames = new Set()
    for (const skill of skills) {
      if (
        !skill || typeof skill !== 'object'
        || typeof skill.name !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(skill.name)
        || typeof skill.version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(skill.version)
        || typeof skill.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(skill.sha256)
        || skillNames.has(skill.name)
      ) {
        throw new Error(`agent '${agent.id}' skills entry is invalid`)
      }
      skillNames.add(skill.name)
    }
    // ChatGPT-account connectors (codex_apps) the agent may use: tool-level allowlist, everything else off.
    const appTools = agent.appTools ?? []
    if (!Array.isArray(appTools) || appTools.length > 5) throw new Error(`agent '${agent.id}' appTools must be a list of at most 5 apps`)
    const connectorIds = new Set()
    for (const app of appTools) {
      if (
        !app || typeof app !== 'object'
        || typeof app.connectorId !== 'string' || !/^[a-z][a-z0-9_]{2,79}$/.test(app.connectorId)
        || typeof app.slug !== 'string' || !/^[a-z][a-z0-9_]{1,40}$/.test(app.slug)
        || !Array.isArray(app.actions) || app.actions.length === 0 || app.actions.length > 30
        || app.actions.some((action) => typeof action !== 'string' || !/^[a-z][a-z0-9_]{1,80}$/.test(action))
        || connectorIds.has(app.connectorId)
      ) {
        throw new Error(`agent '${agent.id}' appTools entry is invalid`)
      }
      connectorIds.add(app.connectorId)
    }
    if (agent.webSearchEnabled !== undefined && typeof agent.webSearchEnabled !== 'boolean') {
      throw new Error(`agent '${agent.id}' webSearchEnabled must be a boolean`)
    }
    // Who may give this agent work: qualified federation senders, checked at intake before any
    // turn. Default (below, once the peer is known): only the owner, `<federationPeer>/bela` (live: bela/bela);
    // extendable here in the configuration, not through the admin API.
    const allowedSenders = agent.allowedSenders ?? [DEFAULT_ALLOWED_SENDER]
    if (!Array.isArray(allowedSenders) || allowedSenders.length === 0 || allowedSenders.length > 20
      || allowedSenders.some((sender) => typeof sender !== 'string' || !QUALIFIED_SENDER.test(sender))) {
      throw new Error(`agent '${agent.id}' allowedSenders must be a non-empty list of at most 20 qualified senders like bela/bela`)
    }
    // Web reading and connectors never together: a connector's content (an e-mail) could leave in a
    // search query or a fetched URL.
    if (agent.webSearchEnabled === true && appTools.length > 0) {
      throw new Error(`agent '${agent.id}' cannot have web search together with connectors (appTools)`)
    }
    return {
      id: agent.id,
      displayName: agent.displayName || agent.id,
      lifecycle,
      skills: skills.map((skill) => ({ name: skill.name, version: skill.version, sha256: skill.sha256 })),
      workspaceManaged: agent.workspaceManaged === true,
      appTools: appTools.map((app) => ({ connectorId: app.connectorId, slug: app.slug, actions: [...new Set(app.actions)].sort() })),
      webSearchEnabled: agent.webSearchEnabled === true,
      allowedSenders: agent.allowedSenders === undefined ? null : [...new Set(allowedSenders)],
      readOnlyRoots,
      model: agent.model,
      workspacePath,
      sandboxMode,
      approvalPolicy,
      federationPeer: agent.federationPeer,
      reasoningEffort,
      networkEnabled: agent.networkEnabled === true,
      developerInstructions: agent.developerInstructions ?? '',
      capabilitySummary: typeof agent.capabilitySummary === 'string'
        ? agent.capabilitySummary.slice(0, 600)
        : undefined,
    }
  })
  for (const agent of agents) {
    for (const other of agents) {
      if (other === agent) continue
      const rel = relative(agent.workspacePath, other.workspacePath)
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        throw new Error(`agent '${other.id}' workspacePath overlaps the workspace of agent '${agent.id}'`)
      }
    }
  }
  if (!Array.isArray(input.peers) || input.peers.length === 0) {
    throw new Error('at least one Federation peer is required')
  }
  const peerIds = new Set()
  const tokenSet = new Set([adminToken])
  const peers = input.peers.map((peer) => {
    if (!peer || typeof peer !== 'object' || !isValidSegment(peer.id)) {
      throw new Error('peer id is invalid')
    }
    const id = peer.id.toLowerCase()
    if (id === input.systemId.toLowerCase()) throw new Error('peer id equals systemId')
    if (peerIds.has(id)) throw new Error(`duplicate peer '${id}'`)
    peerIds.add(id)
    const inboundTokenFile = resolveFile(
      configPath,
      peer.inboundTokenFile,
      `peer '${id}' inboundTokenFile`,
    )
    const outboundTokenFile = resolveFile(
      configPath,
      peer.outboundTokenFile,
      `peer '${id}' outboundTokenFile`,
    )
    const inboundToken = readToken(inboundTokenFile, `peer '${id}' inbound token file`)
    const outboundToken = readToken(outboundTokenFile, `peer '${id}' outbound token file`)
    for (const token of [inboundToken, outboundToken]) {
      if (tokenSet.has(token)) throw new Error('admin and Federation tokens must all be distinct')
      tokenSet.add(token)
    }
    const validated = requiredPeerConfiguration({
      id,
      baseUrl: peer.baseUrl,
      outboundToken,
    }, id)
    return {
      id,
      baseUrl: validated.baseUrl,
      inboundToken,
      outboundToken,
    }
  })
  const effectiveAgents = agents.map((agent) => {
    const federationPeer = agent.federationPeer ?? (peers.length === 1 ? peers[0].id : null)
    if (
      typeof federationPeer !== 'string'
      || !peers.some((peer) => peer.id === federationPeer.toLowerCase())
    ) {
      throw new Error(
        `agent '${agent.id}' federationPeer must identify a configured peer`,
      )
    }
    const peerId = federationPeer.toLowerCase()
    return { ...agent, federationPeer: peerId, allowedSenders: agent.allowedSenders ?? [`${peerId}/${OWNER_AGENT}`] }
  })

  return {
    version: 1,
    systemId: input.systemId,
    listen: { host: input.listen.host, port },
    storage: { database },
    codex: {
      binary: codexBinary,
      expectedVersion: input.codex.expectedVersion,
      runtimeRoot,
      allowedModels,
      startupTimeoutMs: integer(
        input.codex.startupTimeoutMs,
        60_000,
        { min: 1_000, max: 300_000 },
        'codex.startupTimeoutMs',
      ),
      requestTimeoutMs: integer(
        input.codex.requestTimeoutMs,
        60_000,
        { min: 1_000, max: 600_000 },
        'codex.requestTimeoutMs',
      ),
      turnTimeoutMs: integer(
        input.codex.turnTimeoutMs,
        DEFAULT_TURN_TIMEOUT_MS,
        { min: 10_000, max: 3_600_000 },
        'codex.turnTimeoutMs',
      ),
      approvalTimeoutMs: integer(
        input.codex.approvalTimeoutMs,
        300_000,
        { min: 1_000, max: 3_600_000 },
        'codex.approvalTimeoutMs',
      ),
      toolPolicyCanary: boolean(input.codex.toolPolicyCanary, true, 'codex.toolPolicyCanary'),
      imageGenerationRequired: boolean(
        input.codex.imageGenerationRequired,
        true,
        'codex.imageGenerationRequired',
      ),
      imageModel: boundedNonEmptyString(
        input.codex.imageModel,
        'gpt-image-2',
        120,
        'codex.imageModel',
      ),
      artifactMaxBytes: integer(
        input.codex.artifactMaxBytes,
        20 * 1024 * 1024,
        { min: 1024, max: 50 * 1024 * 1024 },
        'codex.artifactMaxBytes',
      ),
      imageMaxPixels: integer(
        input.codex.imageMaxPixels,
        16_777_216,
        { min: 1, max: 100_000_000 },
        'codex.imageMaxPixels',
      ),
    },
    admin: { tokenFile: adminTokenFile, token: adminToken },
    limits,
    agentTombstones: [...tombstoneSet],
    agents: effectiveAgents,
    peers,
    alerts: alertsConfig(input.alerts),
    workers: {
      intervalMs: integer(
        input.workers?.intervalMs,
        250,
        { min: 50, max: 60_000 },
        'workers.intervalMs',
      ),
      runtimeLeaseMs: integer(
        input.workers?.runtimeLeaseMs,
        DEFAULT_RUNTIME_LEASE_MS,
        { min: 1_000, max: 4_000_000 },
        'workers.runtimeLeaseMs',
      ),
      runtimeMaxAttempts: integer(
        input.workers?.runtimeMaxAttempts,
        3,
        { min: 1, max: 20 },
        'workers.runtimeMaxAttempts',
      ),
      // How long a task may wait in the queue while the runtime is down before it fails for good.
      runtimeMaxWaitMs: integer(
        input.workers?.runtimeMaxWaitMs,
        2_700_000,
        { min: 60_000, max: 86_400_000 },
        'workers.runtimeMaxWaitMs',
      ),
      deliveryTimeoutMs: integer(
        input.workers?.deliveryTimeoutMs,
        5_000,
        { min: 100, max: 120_000 },
        'workers.deliveryTimeoutMs',
      ),
      deliveryLeaseMs: integer(
        input.workers?.deliveryLeaseMs,
        30_000,
        { min: 1_000, max: 3_600_000 },
        'workers.deliveryLeaseMs',
      ),
      deliveryMaxAttempts: integer(
        input.workers?.deliveryMaxAttempts,
        8,
        { min: 1, max: 50 },
        'workers.deliveryMaxAttempts',
      ),
    },
  }
}

// Optional forwarding of alert events (refused escalation, repaired workspace path, tool-policy violation) as a
// short Federation message to one Marveen agent.
function alertsConfig(value) {
  if (value === undefined || value === null) return { to: null, intervalMs: 15 * 60 * 1000 }
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('alerts must be an object')
  const to = value.to ?? null
  if (to !== null && (typeof to !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(to))) throw new Error('alerts.to must be a Marveen agent id')
  return { to, intervalMs: integer(value.intervalMs, 15 * 60 * 1000, { min: 60_000, max: 24 * 3_600_000 }, 'alerts.intervalMs') }
}

export function publicConfig(config) {
  return {
    version: config.version,
    systemId: config.systemId,
    listen: config.listen,
    storage: { configured: true },
    codex: {
      expectedVersion: config.codex.expectedVersion,
      allowedModels: config.codex.allowedModels,
      runtimeRootConfigured: true,
      startupTimeoutMs: config.codex.startupTimeoutMs,
      requestTimeoutMs: config.codex.requestTimeoutMs,
      turnTimeoutMs: config.codex.turnTimeoutMs,
      approvalTimeoutMs: config.codex.approvalTimeoutMs,
      imageGenerationRequired: config.codex.imageGenerationRequired,
      imageModel: config.codex.imageModel,
      artifactMaxBytes: config.codex.artifactMaxBytes,
      imageMaxPixels: config.codex.imageMaxPixels,
    },
    agents: config.agents.map((agent) => ({
      id: agent.id,
      displayName: agent.displayName,
      model: agent.model,
      capabilitySummary: agent.capabilitySummary,
      sandboxMode: agent.sandboxMode,
      approvalPolicy: agent.approvalPolicy,
      reasoningEffort: agent.reasoningEffort,
      networkEnabled: agent.networkEnabled,
      federationPeer: agent.federationPeer,
      workspaceConfigured: true,
    })),
    peers: config.peers.map((peer) => ({
      id: peer.id,
      baseUrl: peer.baseUrl.toString(),
      hasInboundToken: true,
      hasOutboundToken: true,
    })),
    workers: config.workers,
  }
}
