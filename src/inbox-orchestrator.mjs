// A submitted Codex turn must not be retried by a new provider turn. The
// runtime's persistent idempotency state also blocks unsafe replays.
export const NON_REPLAYABLE_ERRORS = new Set([
  'runtime_indeterminate', 'runtime_run_not_replayable',
  'turn_timeout', 'turn_interrupt_unconfirmed', 'app_server_exit',
  // the Bridge restarted the App Server during the turn
  'app_server_restarted',
  // a stopped App Server and a policy stop end the run for good; a retry would only be refused by the run state
  'app_server_stopped', 'tool_not_allowed',
  'provider_turn_failed', 'runtime_invalid_response', 'rpc_timeout',
  // a task imitating the Bridge's own check is never retried
  'bridge_check_imitation',
  // a task imitating the Bridge's structured context block is never retried either
  'federation_context_imitation',
])

// The exact header line of a Marveen completion receipt (Marveen src/web/routes/messages.ts, COMPLETION_REPORT_PREFIX):
// the header, then optionally a blank line and a summary of at most 500 characters.
const COMPLETION_RECEIPT = /^\[Eredm[ée]ny\] msg_id:(\d{1,15}) status:(?:done|failed)(?:\r?\n|$)/u
const RECEIPT_MAX_LENGTH = 700

/** The Marveen message id a completion receipt names, or null when the text is not one. */
export function completionReceiptId(content) {
  const text = String(content ?? '')
  if (text.length > RECEIPT_MAX_LENGTH) return null
  return COMPLETION_RECEIPT.exec(text)?.[1] ?? null
}

export function isCompletionReceipt(content) {
  return completionReceiptId(content) !== null
}

export class FederationInboxOrchestrator {
  constructor({
    store,
    runtime,
    systemId,
    workerId,
    leaseMs = 3_600_000,
    heartbeatIntervalMs = null,
    maxAttempts = 3,
    maxWaitMs = 2_700_000,
    initialDelayMs = 1_000,
    maxDelayMs = 60_000,
    jitterRatio = 0.2,
    random = Math.random,
    maxConcurrentTurns = 1,
    pausedAgents = () => [],
  }) {
    if (!store) throw new TypeError('store is required')
    if (!runtime || typeof runtime.run !== 'function') throw new TypeError('runtime is required')
    if (typeof systemId !== 'string' || systemId.length === 0) {
      throw new TypeError('systemId is required')
    }
    if (typeof workerId !== 'string' || workerId.length === 0) {
      throw new TypeError('workerId is required')
    }
    this.store = store
    this.runtime = runtime
    this.systemId = systemId
    this.workerId = workerId
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new TypeError('leaseMs must be a positive safe integer')
    }
    const interval = heartbeatIntervalMs ?? Math.max(25, Math.min(30_000, Math.floor(leaseMs / 3)))
    if (!Number.isSafeInteger(interval) || interval < 1 || interval >= leaseMs) {
      throw new TypeError('heartbeatIntervalMs must be positive and shorter than leaseMs')
    }
    this.leaseMs = leaseMs
    this.heartbeatIntervalMs = interval
    this.maxAttempts = maxAttempts
    this.maxWaitMs = maxWaitMs
    this.initialDelayMs = initialDelayMs
    this.maxDelayMs = maxDelayMs
    this.jitterRatio = jitterRatio
    this.random = random
    if (!Number.isSafeInteger(maxConcurrentTurns) || maxConcurrentTurns < 1 || maxConcurrentTurns > 10) {
      throw new TypeError('maxConcurrentTurns must be between 1 and 10')
    }
    this.maxConcurrentTurns = maxConcurrentTurns
    this.pausedAgents = pausedAgents
    // inboxId -> agentId of every turn this process is executing. Ticks overlap: a long turn of one agent
    // never blocks the claiming of another agent's work, up to maxConcurrentTurns in total.
    this.inFlight = new Map()
  }

  get activeTurns() {
    return this.inFlight.size
  }

  busyAgents() {
    return new Set(this.inFlight.values())
  }

  async tick(limit = this.maxConcurrentTurns) {
    // While the runtime is down (App Server recovery, rare retry), tasks wait in the queue instead of using up their
    // attempts in seconds and failing for good. The intake limits still bound the queue.
    if (typeof this.runtime.isReady === 'function' && !this.runtime.isReady()) {
      // ...but not for ever: a task that waited longer than maxWaitMs FOR THE RUNTIME fails for
      // good, with the usual failure reply. The wait counts from the later of its arrival and the start of this
      // outage, so a short outage never fails work that was only queued for long (security audit run-4).
      this.outageSince ??= this.store.now()
      const expired = this.store.expireWaitingInbox({
        olderThanMs: this.maxWaitMs,
        notBeforeMs: this.outageSince,
        errorCode: 'runtime_unavailable_timeout',
        failureReplySystemId: this.systemId,
      })
      return { skipped: true, reason: 'runtime_unavailable', claimed: 0, completed: 0, retried: 0, failed: expired }
    }
    this.outageSince = null
    const paused = this.knownPausedAgents()
    let pausedClosed = 0
    // the waiting work of a paused agent is closed with a failure reply instead of waiting for ever
    if (paused.length > 0) {
      const closed = this.store.closeWaitingInboxOfAgents({
        agentIds: paused,
        errorCode: 'agent_paused',
        failureReplySystemId: this.systemId,
        isReceipt: (row) => {
          const receipt = completionReceiptId(row.content)
          return receipt !== null && this.store.isBoundCompletionReceipt({ inboxId: row.inbox_id, remoteId: receipt, systemId: this.systemId })
        },
      })
      pausedClosed = closed.failed
    }
    // the readiness gate comes first, so a ready runtime always ends the outage clock, even with full capacity
    const capacity = this.maxConcurrentTurns - this.inFlight.size
    if (capacity <= 0) return { skipped: true, claimed: 0, completed: 0, retried: 0, failed: pausedClosed }
    const summary = { skipped: false, claimed: 0, completed: 0, retried: 0, failed: pausedClosed }
    // claimInbox is synchronous: capacity, exclusions and the claim are decided without an await in between,
    // so two overlapping ticks cannot both take the last slot or two items of one agent.
    const exclude = new Set(this.busyAgents())
    for (const agentId of paused) exclude.add(agentId)
    const claimed = this.store.claimInbox({
      workerId: this.workerId,
      limit: Math.max(1, Math.min(limit, capacity)),
      leaseMs: this.leaseMs,
      maxAttempts: this.maxAttempts,
      excludeAgents: [...exclude],
      onePerAgent: true,
      failureReplySystemId: this.systemId,
    })
    summary.claimed = claimed.length
    for (const item of claimed) this.inFlight.set(item.inboxId, item.to)
    const outcomes = await Promise.all(claimed.map(async (item) => {
      try {
        return await this.execute(item)
      } finally {
        this.inFlight.delete(item.inboxId)
      }
    }))
    for (const outcome of outcomes) {
      if (outcome === 'lost') summary.lost = (summary.lost ?? 0) + 1
      else summary[outcome] += 1
    }
    return summary
  }

  knownPausedAgents() {
    const paused = this.pausedAgents()
    return Array.isArray(paused) ? paused : []
  }

  async execute(item) {
    // A synchronous, owner-fenced renewal cannot overlap the synchronous
    // completion transaction in this process. Fail closed if storage rejects it.
    let leaseError = null
    const heartbeat = setInterval(() => {
      if (leaseError) return
      try {
        this.store.renewClaimedInbox({
          inboxId: item.inboxId,
          workerId: this.workerId,
          leaseMs: this.leaseMs,
        })
      } catch (error) {
        leaseError = error
        clearInterval(heartbeat)
      }
    }, this.heartbeatIntervalMs)
    heartbeat.unref?.()
    // A Marveen completion receipt ("[Eredmény] msg_id:<n> status:<done|failed>") is an acknowledgement, not a
    // task: it is closed without a turn and without any reply.
    // Only a receipt bound to one of OUR delivered messages (its msg_id is the Marveen id of that outbox row, to the
    // same agent pair) is closed silently; any other text with that header runs as a task.
    const receipt = completionReceiptId(item.content)
    if (receipt !== null && this.store.isBoundCompletionReceipt({ inboxId: item.inboxId, remoteId: receipt, systemId: this.systemId })) {
      try {
        this.store.completeClaimedInboxAsReceipt({ inboxId: item.inboxId, workerId: this.workerId })
      } catch (error) {
        if (error?.code === 'lease_lost') return 'lost'
        throw error
      } finally {
        clearInterval(heartbeat)
      }
      return 'completed'
    }
    try {
      const result = await this.runtime.run({
        agentId: item.to,
        prompt: item.content,
        context: {
          federation: {
            inboxId: item.inboxId,
            peerId: item.peerId,
            from: item.from,
            ref: item.ref,
          },
        },
        idempotencyKey: `federation-inbox-${item.inboxId}`,
      })
      // Do not commit a stale result after the worker has lost its lease.
      if (leaseError) throw leaseError
      this.store.completeClaimedInboxWithReply({
        inboxId: item.inboxId,
        workerId: this.workerId,
        systemId: this.systemId,
        response: result.response,
        runId: result.runId,
        artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
      })
      return 'completed'
    } catch (error) {
      // Losing ownership is NOT an ordinary retryable runtime failure.
      // Another worker may already own the item; never mutate its state.
      if (leaseError || error?.code === 'lease_lost') return 'lost'
      let row
      try {
        row = this.store.failClaimedInbox({
        inboxId: item.inboxId,
        workerId: this.workerId,
        errorCode: typeof error?.code === 'string' ? error.code : 'runtime_failed',
        forceTerminal: NON_REPLAYABLE_ERRORS.has(error?.code),
        // the runtime went down between the claim and the run: wait for it, do not count the attempt (K1)
        refundAttempt: error?.code === 'runtime_unavailable'
          && typeof this.runtime.isReady === 'function' && !this.runtime.isReady(),
        maxAttempts: this.maxAttempts,
        initialDelayMs: this.initialDelayMs,
        maxDelayMs: this.maxDelayMs,
        jitterRatio: this.jitterRatio,
        random: this.random,
        // a final failure is answered to the sender with the error code and its ref
        failureReplySystemId: this.systemId,
        })
      } catch (failure) {
        if (failure?.code === 'lease_lost') return 'lost'
        throw failure
      }
      return row.state === 'failed' ? 'failed' : 'retried'
    } finally {
      clearInterval(heartbeat)
    }
  }
}
