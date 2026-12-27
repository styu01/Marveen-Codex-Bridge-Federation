import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { AGENT_ID, AGENT_LIFECYCLES, loadServiceConfig } from './config.mjs'
import { effortsForModel, isValidModelEffort } from './model-policy.mjs'

const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const MAX_INSTRUCTIONS_BYTES = 100 * 1024
const MAX_ACTOR_LENGTH = 80
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

function fail(code, message, status = 400) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function ensurePrivateRegularFile(path, label) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw fail('unsafe_path', `${label} must be a regular file`, 500)
  }
  if ((stat.mode & 0o077) !== 0) {
    throw fail('unsafe_permissions', `${label} must be private`, 500)
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw fail('unsafe_owner', `${label} must be owned by the service user`, 500)
  }
  return stat
}

function ensurePrivateDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== resolve(path)) {
    throw fail('unsafe_path', 'settings backup path must be a real directory', 500)
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700)
}

function atomicPrivateWrite(path, bytes) {
  const directory = dirname(path)
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`)
  let descriptor
  try {
    descriptor = openSync(temporary, 'wx', 0o600)
    writeFileSync(descriptor, bytes)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporary, path)
    chmodSync(path, 0o600)
    const directoryDescriptor = openSync(directory, 'r')
    try {
      fsyncSync(directoryDescriptor)
    } finally {
      closeSync(directoryDescriptor)
    }
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor)
    try { unlinkSync(temporary) } catch {}
    throw error
  }
}

function validatedActor(value) {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.trim().length > MAX_ACTOR_LENGTH
    || /[\r\n\0]/.test(value)
  ) {
    throw fail('invalid_actor', 'actor must be a non-empty single-line name')
  }
  return value.trim()
}

function validatedInstructions(value) {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || Buffer.byteLength(value) > MAX_INSTRUCTIONS_BYTES
    || value.includes('\0')
  ) {
    throw fail('invalid_developer_instructions', 'developerInstructions must not be empty')
  }
  return value
}

function validatedEffort(value) {
  if (!EFFORTS.has(value)) {
    throw fail('invalid_reasoning_effort', 'reasoningEffort must be none, low, medium, high, xhigh or max')
  }
  return value
}

function validatedModel(value) {
  if (typeof value !== 'string' || !MODEL_NAME.test(value)) {
    throw fail('invalid_model', 'model is invalid')
  }
  return value
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const IDEMPOTENCY_MAX = 500
const MAX_DISPLAY_NAME = 120
const MAX_CAPABILITY_SUMMARY = 600
const RESTORABLE_FIELDS = ['displayName', 'model', 'reasoningEffort', 'developerInstructions', 'capabilitySummary', 'lifecycle', 'skills']
const AGENT_FIELDS = new Set(['displayName', 'model', 'reasoningEffort', 'developerInstructions', 'capabilitySummary', 'networkEnabled', 'webSearchEnabled', 'lifecycle'])

function validatedDisplayName(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_DISPLAY_NAME || /[\r\n\0]/.test(value)) {
    throw fail('invalid_display_name', 'displayName must be a non-empty single line of at most 120 characters')
  }
  return value.trim()
}

function validatedCapabilitySummary(value) {
  if (typeof value !== 'string' || value.length > MAX_CAPABILITY_SUMMARY || value.includes('\0')) {
    throw fail('invalid_capability_summary', 'capabilitySummary must be at most 600 characters')
  }
  return value
}

function auditChanges(beforeAgent, afterAgent) {
  return {
    model: {
      before: beforeAgent.model,
      after: afterAgent.model,
    },
    developerInstructions: {
      beforeSha256: sha256(beforeAgent.developerInstructions),
      afterSha256: sha256(afterAgent.developerInstructions),
      beforeBytes: Buffer.byteLength(beforeAgent.developerInstructions),
      afterBytes: Buffer.byteLength(afterAgent.developerInstructions),
    },
    reasoningEffort: {
      before: beforeAgent.reasoningEffort,
      after: afterAgent.reasoningEffort,
    },
  }
}

function parseRoot(bytes) {
  let value
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw fail('invalid_config', 'configuration is not valid JSON', 500)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('invalid_config', 'configuration root is invalid', 500)
  }
  return value
}

export class AgentSettingsManager {
  constructor({ configPath, config, runtime, clock = Date.now, agentsRoot = null, skillLibrary = null }) {
    this.configPath = resolve(configPath)
    this.config = config
    this.runtime = runtime
    this.clock = clock
    this.directory = join(dirname(this.configPath), 'agent-settings-history')
    this.auditPath = join(this.directory, 'audit.jsonl')
    this.idempotencyPath = join(this.directory, 'idempotency.json')
    // Bridge-managed agent workspaces: <agentsRoot>/<id>/workspace (0.4.0, F2).
    this.agentsRoot = agentsRoot ? resolve(agentsRoot) : resolve(dirname(config.codex?.runtimeRoot ?? this.configPath), 'agents')
    this.skillLibrary = skillLibrary ?? runtime?.skillLibrary ?? null
    this.operation = null
    this.lastTimestampMs = 0
    ensurePrivateRegularFile(this.configPath, 'config file')
    ensurePrivateDirectory(this.directory)
  }

  // ------------------------------------------------------------------ read side

  generation() {
    return sha256(readFileSync(this.configPath)).slice(0, 32)
  }

  agentView(agent) {
    return {
      agentId: agent.id,
      displayName: agent.displayName,
      lifecycle: agent.lifecycle ?? 'active',
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      developerInstructions: agent.developerInstructions,
      capabilitySummary: agent.capabilitySummary ?? '',
      networkEnabled: agent.networkEnabled === true,
      webSearchEnabled: agent.webSearchEnabled === true,
      connectors: (agent.appTools ?? []).map((app) => app.slug),
      sandboxMode: agent.sandboxMode,
      workspacePath: agent.workspacePath,
      skills: (agent.skills ?? []).map((skill) => ({ name: skill.name, version: skill.version })),
      runtimeStatus: typeof this.runtime.agentRuntimeStatus === 'function'
        ? this.runtime.agentRuntimeStatus(agent.id)
        : null,
    }
  }

  list() {
    const models = this.runtime.selectableModels()
    return {
      generation: this.generation(),
      limits: this.config.limits ?? null,
      agents: this.config.agents.map((agent) => this.agentView(agent)),
      archivedAgentIds: [...(this.config.agentTombstones ?? [])],
      selectableModels: models,
      effortsByModel: Object.fromEntries(models.map((model) => [model, effortsForModel(model)])),
      canRestore: this.backups().length > 0,
    }
  }

  current(agentId = null) {
    const agent = agentId
      ? this.config.agents.find((candidate) => candidate.id === agentId)
      : (this.config.agents.length === 1 ? this.config.agents[0] : null)
    if (!agent) {
      throw agentId
        ? fail('agent_not_found', `agent '${agentId}' does not exist`, 404)
        : fail('agent_id_required', 'agentId is required when more than one agent is configured', 409)
    }
    return {
      agentId: agent.id,
      displayName: agent.displayName,
      model: agent.model,
      selectableModels: this.runtime.selectableModels(),
      developerInstructions: agent.developerInstructions,
      reasoningEffort: agent.reasoningEffort,
      effortsByModel: Object.fromEntries(this.runtime.selectableModels().map((model) => [model, effortsForModel(model)])),
      canRestore: this.backups().length > 0,
      generation: this.generation(),
    }
  }

  backups() {
    return readdirSync(this.directory)
      .filter((name) => /^config-\d+-[0-9a-f-]+\.json$/.test(name))
      .sort()
      .reverse()
  }

  audit(limit = 100) {
    if (!existsSync(this.auditPath)) return []
    ensurePrivateRegularFile(this.auditPath, 'audit log')
    return readFileSync(this.auditPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-Math.max(1, Math.min(limit, 500)))
      .reverse()
      .map((line) => JSON.parse(line))
  }

  appendAudit(record) {
    if (existsSync(this.auditPath)) ensurePrivateRegularFile(this.auditPath, 'audit log')
    const descriptor = openSync(this.auditPath, 'a', 0o600)
    try {
      writeFileSync(descriptor, `${JSON.stringify(record)}\n`)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    chmodSync(this.auditPath, 0o600)
  }

  async exclusive(operation) {
    if (this.operation) throw fail('settings_busy', 'another settings change is running', 409)
    const pending = Promise.resolve().then(operation)
    this.operation = pending
    try {
      return await pending
    } finally {
      if (this.operation === pending) this.operation = null
    }
  }

  // ------------------------------------------------------------------ idempotency

  readIdempotency() {
    if (!existsSync(this.idempotencyPath)) return {}
    ensurePrivateRegularFile(this.idempotencyPath, 'idempotency record')
    try {
      const value = JSON.parse(readFileSync(this.idempotencyPath, 'utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
      return {}
    }
  }

  writeIdempotency(records) {
    const now = this.clock()
    const kept = Object.entries(records)
      .filter(([, record]) => now - record.atMs < IDEMPOTENCY_TTL_MS)
      .sort(([, a], [, b]) => b.atMs - a.atMs)
      .slice(0, IDEMPOTENCY_MAX)
    atomicPrivateWrite(this.idempotencyPath, Buffer.from(JSON.stringify(Object.fromEntries(kept))))
  }

  /**
   * Every 0.4.0 admin mutation: Idempotency-Key (a retried request returns the stored answer, a reused key
   * with another request is refused) and If-Match (the config generation the caller saw; a concurrent change
   * makes the second writer fail with 412 instead of silently overwriting the first).
   */
  async mutate({ idempotencyKey, ifMatch, actor, action, request, transform, afterSuccess = null }) {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw fail('idempotency_key_required', 'Idempotency-Key header (8-128 characters: letters, digits, _ or -) is required', 428)
    }
    if (typeof ifMatch !== 'string' || ifMatch.length === 0) {
      throw fail('if_match_required', 'If-Match header with the current settings generation is required', 428)
    }
    const validatedActorName = validatedActor(actor)
    const requestHash = sha256(JSON.stringify({ action, request }))
    return this.exclusive(async () => {
      const records = this.readIdempotency()
      const previous = records[idempotencyKey]
      if (previous && this.clock() - previous.atMs < IDEMPOTENCY_TTL_MS) {
        if (previous.requestHash !== requestHash) {
          throw fail('idempotency_key_reused', 'Idempotency-Key was already used for a different request', 409)
        }
        return { ...previous.response, replayed: true }
      }
      const generation = this.generation()
      if (ifMatch.replace(/^W\//, '').replace(/^"|"$/g, '') !== generation) {
        const error = fail('generation_mismatch', 'settings changed since they were read; reload and retry', 412)
        error.generation = generation
        throw error
      }
      const result = await this.apply({ actor: validatedActorName, action, transform, afterSuccess })
      const response = { ...result, generation: this.generation() }
      records[idempotencyKey] = { requestHash, atMs: this.clock(), response }
      this.writeIdempotency(records)
      return response
    })
  }

  // ------------------------------------------------------------------ 0.4.0 agent administration

  agentFields(payload, { partial }) {
    const fields = {}
    for (const key of Object.keys(payload)) {
      if (!AGENT_FIELDS.has(key)) throw fail('unknown_field', `field '${key}' cannot be changed here`)
    }
    if (payload.displayName !== undefined || !partial) fields.displayName = validatedDisplayName(payload.displayName)
    if (payload.model !== undefined || !partial) fields.model = validatedModel(payload.model)
    if (payload.reasoningEffort !== undefined || !partial) fields.reasoningEffort = validatedEffort(payload.reasoningEffort)
    if (payload.developerInstructions !== undefined || !partial) fields.developerInstructions = validatedInstructions(payload.developerInstructions)
    if (payload.capabilitySummary !== undefined) fields.capabilitySummary = validatedCapabilitySummary(payload.capabilitySummary)
    if (payload.networkEnabled !== undefined) {
      if (typeof payload.networkEnabled !== 'boolean') throw fail('invalid_network', 'networkEnabled must be a boolean')
      if (payload.networkEnabled === true) throw fail('network_requires_approval', 'network access is enabled only through a reviewed configuration change', 409)
      fields.networkEnabled = false
    }
    // Web reading through the Codex web tool (public pages; BELA 12068, okoska): no sandbox network, no connectors.
    if (payload.webSearchEnabled !== undefined) {
      if (typeof payload.webSearchEnabled !== 'boolean') throw fail('invalid_web_search', 'webSearchEnabled must be a boolean')
      fields.webSearchEnabled = payload.webSearchEnabled
    }
    if (payload.lifecycle !== undefined) {
      if (!AGENT_LIFECYCLES.includes(payload.lifecycle)) throw fail('invalid_lifecycle', 'lifecycle must be active or paused')
      fields.lifecycle = payload.lifecycle
    }
    return fields
  }

  managedWorkspace(agentId) {
    return join(this.agentsRoot, agentId, 'workspace')
  }

  async createAgent({ idempotencyKey, ifMatch, payload }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail('invalid_request', 'request body must be an object')
    const { agentId, actor, ...rest } = payload
    if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) {
      throw fail('invalid_agent_id', 'agentId must match ^[a-z][a-z0-9_-]{1,31}$')
    }
    const fields = this.agentFields(rest, { partial: false })
    if (!isValidModelEffort(fields.model, fields.reasoningEffort)) {
      throw fail('unsupported_model_effort', `reasoningEffort ${fields.reasoningEffort} is unsupported for model ${fields.model}`)
    }
    const workspacePath = this.managedWorkspace(agentId)
    let created = false
    try {
      return await this.mutate({
      idempotencyKey,
      ifMatch,
      actor,
      action: 'create',
      request: { agentId, ...fields },
      transform: (root) => {
        if (!Array.isArray(root.agents)) throw fail('invalid_config', 'configuration has no agent list', 500)
        if (root.agents.some((agent) => agent.id === agentId)) throw fail('agent_exists', `agent '${agentId}' already exists`, 409)
        if ((root.agentTombstones ?? []).includes(agentId)) {
          throw fail('agent_id_archived', `agent id '${agentId}' belonged to an archived agent and cannot be reused`, 409)
        }
        const maxAgents = this.config.limits?.maxAgents ?? 10
        if (root.agents.length >= maxAgents) throw fail('agent_limit_reached', `at most ${maxAgents} agents can be configured`, 409)
        this.prepareManagedWorkspace(agentId, fields.developerInstructions)
        created = true
        root.agents.push({
          id: agentId,
          displayName: fields.displayName,
          model: fields.model,
          reasoningEffort: fields.reasoningEffort,
          developerInstructions: fields.developerInstructions,
          ...(fields.capabilitySummary !== undefined ? { capabilitySummary: fields.capabilitySummary } : {}),
          workspacePath,
          workspaceManaged: true,
          sandboxMode: 'workspace-write',
          approvalPolicy: 'never',
          networkEnabled: false,
          webSearchEnabled: fields.webSearchEnabled === true,
          lifecycle: 'active',
          federationPeer: root.agents[0]?.federationPeer,
        })
        return root
      },
      })
    } catch (error) {
      // A workspace created for a request that did not complete is removed, so a retry can succeed. But only before
      // the configuration was committed: an error after the commit (audit, idempotency record) leaves a configured
      // agent, whose folder must stay; that case only raises an alert. When the configuration
      // cannot be read back, the folder is kept as well (the safe direction).
      if (created) {
        let committed = true
        try { committed = (parseRoot(readFileSync(this.configPath)).agents ?? []).some((agent) => agent.id === agentId) } catch {}
        if (committed) {
          this.runtime.onEvent?.('agent_create_post_commit_failed', { agentId, code: error?.code ?? 'unknown', alert: true })
        } else {
          rmSync(join(this.agentsRoot, agentId), { recursive: true, force: true })
        }
      }
      throw error
    }
  }

  async updateAgent({ agentId, idempotencyKey, ifMatch, payload }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail('invalid_request', 'request body must be an object')
    const { actor, ...rest } = payload
    const fields = this.agentFields(rest, { partial: true })
    if (Object.keys(fields).length === 0) throw fail('no_change', 'no field to change', 409)
    return this.mutate({
      idempotencyKey,
      ifMatch,
      actor,
      action: fields.lifecycle && Object.keys(fields).length === 1 ? (fields.lifecycle === 'paused' ? 'pause' : 'resume') : 'update',
      request: { agentId, ...fields },
      transform: (root) => {
        const agent = (root.agents ?? []).find((candidate) => candidate.id === agentId)
        if (!agent) throw fail('agent_not_found', `agent '${agentId}' does not exist`, 404)
        const next = { ...agent, ...fields }
        if (next.webSearchEnabled === true && (next.appTools ?? []).length > 0) {
          throw fail('web_search_with_connectors', 'web search cannot be enabled for an agent with connectors', 409)
        }
        if (!isValidModelEffort(next.model, next.reasoningEffort, { existingConfig: true })) {
          throw fail('unsupported_model_effort', `reasoningEffort ${next.reasoningEffort} is unsupported for model ${next.model}`)
        }
        Object.assign(agent, fields)
        if (fields.developerInstructions !== undefined && agent.workspaceManaged === true) {
          this.writeAgentsFile(agent.workspacePath, fields.developerInstructions)
        }
        return root
      },
    })
  }

  async archiveAgent({ agentId, idempotencyKey, ifMatch, payload }) {
    const actor = payload?.actor
    if (payload?.confirm !== true) throw fail('confirmation_required', 'confirm must be true', 409)
    let archivedFrom = null
    return this.mutate({
      idempotencyKey,
      ifMatch,
      actor,
      action: 'archive',
      request: { agentId },
      transform: (root) => {
        const index = (root.agents ?? []).findIndex((candidate) => candidate.id === agentId)
        if (index < 0) throw fail('agent_not_found', `agent '${agentId}' does not exist`, 404)
        if (root.agents.length === 1) throw fail('last_agent', 'the last agent cannot be archived', 409)
        archivedFrom = root.agents[index].workspacePath
        root.agents.splice(index, 1)
        root.agentTombstones = [...new Set([...(root.agentTombstones ?? []), agentId])]
        return root
      },
      afterSuccess: () => {
        // Only a Bridge-managed workspace moves to the archive; an external project folder is never touched.
        if (archivedFrom && archivedFrom === this.managedWorkspace(agentId) && existsSync(archivedFrom)) {
          const target = join(this.agentsRoot, agentId, `archived-workspace-${this.clock()}`)
          renameSync(archivedFrom, target)
          return { archivedWorkspace: target }
        }
        return { archivedWorkspace: null }
      },
    })
  }

  // ------------------------------------------------------------------ 0.4.0 skills (F3)

  requireLibrary() {
    if (!this.skillLibrary) throw fail('skill_library_unavailable', 'the skill library is not configured', 501)
    return this.skillLibrary
  }

  listSkills() {
    return this.requireLibrary().list()
  }

  /** Adds an admin-reviewed skill version to the library (immutable; identical re-upload is a no-op). */
  addSkill(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail('invalid_request', 'request body must be an object')
    const actor = validatedActor(payload.actor)
    const meta = this.requireLibrary().add({ ...payload, actor })
    if (!meta.duplicate) {
      this.appendAudit({
        timestamp: new Date(this.clock()).toISOString(),
        timestampMs: this.clock(),
        actor,
        authenticatedAs: 'admin-token',
        action: 'skill_add',
        outcome: 'succeeded',
        skill: { name: meta.name, version: meta.version, sha256: meta.sha256 },
      })
    }
    return meta
  }

  async assignSkills({ agentId, idempotencyKey, ifMatch, payload }) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.skills)) throw fail('invalid_request', 'skills must be a list')
    const library = this.requireLibrary()
    if (payload.skills.length > 12) throw fail('too_many_skills', 'an agent has at most 12 skills')
    const names = new Set()
    const resolved = payload.skills.map((skill) => {
      if (!skill || typeof skill !== 'object' || names.has(skill.name)) throw fail('invalid_skill_assignment', 'each skill once, as { name, version }')
      names.add(skill.name)
      const { meta } = library.verifyLibrary(skill.name, skill.version)
      return { name: meta.name, version: meta.version, sha256: meta.sha256 }
    })
    const result = await this.mutate({
      idempotencyKey,
      ifMatch,
      actor: payload.actor,
      action: 'skills_assign',
      request: { agentId, skills: resolved },
      transform: (root) => {
        const agent = (root.agents ?? []).find((candidate) => candidate.id === agentId)
        if (!agent) throw fail('agent_not_found', `agent '${agentId}' does not exist`, 404)
        agent.skills = resolved
        return root
      },
    })
    let verification = null
    if (!result.replayed && typeof this.runtime.verifySkills === 'function') {
      try {
        verification = await this.runtime.verifySkills(agentId)
      } catch (error) {
        verification = { error: error?.code ?? 'skills_list_failed' }
      }
    }
    return { ...result, verification }
  }

  prepareManagedWorkspace(agentId, instructions) {
    ensurePrivateDirectory(this.agentsRoot)
    const agentDirectory = join(this.agentsRoot, agentId)
    if (existsSync(agentDirectory)) {
      throw fail('workspace_exists', `the workspace folder of '${agentId}' already exists`, 409)
    }
    mkdirSync(agentDirectory, { mode: 0o700 })
    const workspace = join(agentDirectory, 'workspace')
    mkdirSync(workspace, { mode: 0o700 })
    this.writeAgentsFile(workspace, instructions)
    return workspace
  }

  writeAgentsFile(workspace, instructions) {
    const stat = lstatSync(workspace)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('unsafe_path', 'agent workspace must be a real directory', 500)
    const target = join(workspace, 'AGENTS.md')
    if (existsSync(target)) {
      const existing = lstatSync(target)
      if (!existing.isFile() || existing.isSymbolicLink()) throw fail('unsafe_path', 'AGENTS.md must be a regular file', 500)
    }
    atomicPrivateWrite(target, Buffer.from(`${instructions.trimEnd()}\n`))
  }

  // ------------------------------------------------------------------ 0.3.x compatible single-agent update

  async update(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw fail('invalid_request', 'request body must be an object')
    }
    if (payload.confirm !== true) {
      throw fail('confirmation_required', 'confirm must be true', 409)
    }
    const actor = validatedActor(payload.actor)
    const model = validatedModel(payload.model)
    const developerInstructions = validatedInstructions(payload.developerInstructions)
    const reasoningEffort = validatedEffort(payload.reasoningEffort)
    if (!isValidModelEffort(model, reasoningEffort)) {
      throw fail('unsupported_model_effort', `reasoningEffort ${reasoningEffort} is unsupported for model ${model}`)
    }
    const current = this.current(payload.agentId ?? null)
    if (
      current.model === model
      && current.developerInstructions === developerInstructions
      && current.reasoningEffort === reasoningEffort
    ) {
      throw fail('no_change', 'settings are unchanged', 409)
    }
    const agentId = current.agentId
    return this.exclusive(() => {
      this.runtime.assertModelSelectable(model)
      return this.apply({
        actor,
        action: 'update',
        transform(root) {
          const agent = Array.isArray(root.agents) ? root.agents.find((candidate) => candidate.id === agentId) : null
          if (!agent) throw fail('agent_not_found', `agent '${agentId}' does not exist`, 404)
          agent.model = model
          agent.developerInstructions = developerInstructions
          agent.reasoningEffort = reasoningEffort
          return root
        },
      })
    })
  }

  async restore(payload, { ifMatch = null } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw fail('invalid_request', 'request body must be an object')
    }
    if (payload.confirm !== true) {
      throw fail('confirmation_required', 'confirm must be true', 409)
    }
    const actor = validatedActor(payload.actor)
    return this.exclusive(async () => {
      // A restore that was decided on an older view must not undo a newer change (same rule as If-Match).
      if (typeof ifMatch !== 'string' || ifMatch.length === 0) {
        throw fail('if_match_required', 'If-Match header with the current settings generation is required', 428)
      }
      if (ifMatch.replace(/^W\//, '').replace(/^"|"$/g, '') !== this.generation()) {
        const error = fail('generation_mismatch', 'settings changed since they were read; reload and retry', 412)
        error.generation = this.generation()
        throw error
      }
      const [backupName] = this.backups()
      if (!backupName) throw fail('backup_not_found', 'no previous settings are available', 404)
      const backupPath = join(this.directory, backupName)
      ensurePrivateRegularFile(backupPath, 'settings backup')
      const backup = readFileSync(backupPath)
      const root = parseRoot(backup)
      if (!Array.isArray(root.agents) || root.agents.length === 0) {
        throw fail('invalid_backup', 'settings backup does not contain any agent', 409)
      }
      // Tombstones are permanent: a restore never brings an archived agent back and never forgets an archive.
      const tombstones = new Set([...(this.config.agentTombstones ?? []), ...(root.agentTombstones ?? [])])
      const revived = root.agents.filter((agent) => tombstones.has(agent.id)).map((agent) => agent.id)
      if (revived.length > 0) {
        throw fail('archived_agent_in_backup', `the previous settings contain archived agent(s) ${revived.join(', ')}; they cannot come back`, 409)
      }
      if (tombstones.size > 0) root.agentTombstones = [...tombstones]
      for (const agent of root.agents) {
        const model = validatedModel(agent.model)
        validatedInstructions(agent.developerInstructions)
        if (!isValidModelEffort(model, agent.reasoningEffort, { existingConfig: true })) {
          throw fail('unsupported_model_effort', 'backup reasoningEffort is unsupported for this model')
        }
        this.runtime.assertModelSelectable(model)
      }
      // Only the fields this API manages come back from the backup (security audit run-1). Everything else
      // (sandbox mode, approval policy, network, connectors, web search, read-only roots, workspace, peer,
      // limits, peers, tokens) stays as it is now: a restore never grants an authority the API cannot grant.
      // The agent set must be unchanged: creating and archiving are undone through their own routes.
      const backupById = new Map(root.agents.map((agent) => [agent.id, agent]))
      return this.apply({
        actor,
        action: 'restore',
        sourceBackup: backupName,
        transform(current) {
          const currentIds = (current.agents ?? []).map((agent) => agent.id)
          if (currentIds.length !== backupById.size || currentIds.some((agentId) => !backupById.has(agentId))) {
            throw fail('agent_set_changed', 'the previous settings have a different set of agents; restore only reverts settings of existing agents', 409)
          }
          for (const agent of current.agents) {
            const previous = backupById.get(agent.id)
            for (const field of RESTORABLE_FIELDS) {
              if (previous[field] === undefined) delete agent[field]
              else agent[field] = structuredClone(previous[field])
            }
          }
          current.agentTombstones = [...new Set([...(current.agentTombstones ?? []), ...(root.agentTombstones ?? [])])]
          if (current.agentTombstones.length === 0) delete current.agentTombstones
          return current
        },
      })
    })
  }

  async apply({ actor, action, transform = null, root = null, sourceBackup = null, afterSuccess = null }) {
    ensurePrivateRegularFile(this.configPath, 'config file')
    const beforeBytes = readFileSync(this.configPath)
    const beforeRoot = parseRoot(beforeBytes)
    const beforeAgents = new Map(this.config.agents.map((agent) => [agent.id, agent]))
    const nextRoot = root ?? transform(structuredClone(beforeRoot))
    const afterBytes = Buffer.from(`${JSON.stringify(nextRoot, null, 2)}\n`)
    if (afterBytes.equals(beforeBytes)) throw fail('no_change', 'settings are unchanged', 409)

    const timestampMs = Math.max(this.clock(), this.lastTimestampMs + 1)
    this.lastTimestampMs = timestampMs
    const backupName = `config-${String(timestampMs).padStart(16, '0')}-${randomUUID()}.json`
    const backupPath = join(this.directory, backupName)
    atomicPrivateWrite(backupPath, beforeBytes)
    atomicPrivateWrite(this.configPath, afterBytes)

    let nextConfig
    let changedIds = []
    try {
      nextConfig = loadServiceConfig(this.configPath)
      changedIds = nextConfig.agents
        .filter((agent) => JSON.stringify(beforeAgents.get(agent.id) ?? null) !== JSON.stringify(agent))
        .map((agent) => agent.id)
      const removed = [...beforeAgents.keys()].filter((agentId) => !nextConfig.agents.some((agent) => agent.id === agentId))
      if (typeof this.runtime.applyAgents === 'function') {
        await this.runtime.applyAgents(nextConfig.agents, { changed: changedIds })
      } else {
        for (const agentId of changedIds) await this.runtime.reconfigureAgent(nextConfig.agents.find((agent) => agent.id === agentId))
      }
      this.config.agents = nextConfig.agents
      this.config.agentTombstones = nextConfig.agentTombstones
      changedIds = [...changedIds, ...removed]
    } catch (error) {
      atomicPrivateWrite(this.configPath, beforeBytes)
      try { unlinkSync(backupPath) } catch {}
      this.appendAudit({
        timestamp: new Date(timestampMs).toISOString(),
        timestampMs,
        actor,
        authenticatedAs: 'admin-token',
        action,
        outcome: 'failed_rolled_back',
        agentIds: changedIds,
        agentId: changedIds[0] ?? null,
        errorCode: error?.code ?? 'runtime_reconfigure_failed',
        ...(error?.rollbackError?.code ? { rollbackErrorCode: error.rollbackError.code } : {}),
        ...(nextConfig && changedIds[0] && beforeAgents.get(changedIds[0]) && nextConfig.agents.find((agent) => agent.id === changedIds[0])
          ? { changes: auditChanges(beforeAgents.get(changedIds[0]), nextConfig.agents.find((agent) => agent.id === changedIds[0])) }
          : {}),
        rollbackRuntimeReady: typeof this.runtime.isReady === 'function' ? this.runtime.isReady() : null,
      })
      throw error
    }

    const extra = afterSuccess ? afterSuccess() : {}
    const primary = changedIds[0] ?? null
    const before = primary ? beforeAgents.get(primary) : null
    const after = primary ? nextConfig.agents.find((agent) => agent.id === primary) : null
    const record = {
      timestamp: new Date(timestampMs).toISOString(),
      timestampMs,
      actor,
      authenticatedAs: 'admin-token',
      action,
      outcome: 'succeeded',
      agentIds: changedIds,
      agentId: primary,
      ...(before && after ? { changes: auditChanges(before, after) } : {}),
      backup: backupName,
      ...(sourceBackup ? { sourceBackup } : {}),
      ...(extra ?? {}),
    }
    this.appendAudit(record)
    const settings = primary && nextConfig.agents.some((agent) => agent.id === primary)
      ? this.current(primary)
      : null
    return { settings, audit: record }
  }
}

export const AGENT_SETTINGS_EFFORTS = Object.freeze([...EFFORTS])
