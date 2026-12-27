import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import readline from 'node:readline'

const MAX_PROTOCOL_LINE_BYTES = 8 * 1024 * 1024
const MAX_STDERR_LINE_CHARS = 2_048
const MAX_STDERR_TAIL_LINES = 8
// after the process exit, how long the lines already written may still be read before the session counts as ended
const EXIT_DRAIN_MS = 500
// after SIGKILL, how long stop() still waits for the exit event
const STOP_AFTER_KILL_MS = 2_000

export function sanitizeCodexStderr(value) {
  let line = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(
      /\b([A-Z][A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD))=([^\s"',;]+)/g,
      '$1=[REDACTED]',
    )
    .replace(
      /("(?:access_token|refresh_token|id_token|api_key|authorization|token)"\s*:\s*")[^"]*(")/gi,
      '$1[REDACTED]$2',
    )
    .replace(/([?&](?:access_token|token|api_key)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
  if (line.length > MAX_STDERR_LINE_CHARS) {
    line = `${line.slice(0, MAX_STDERR_LINE_CHARS)}…[TRUNCATED]`
  }
  return line
}

export class CodexProtocolError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'CodexProtocolError'
    this.code = code
    this.details = details
  }
}

export class CodexProtocolClient extends EventEmitter {
  constructor({
    binary,
    cwd,
    requestTimeoutMs,
    startupTimeoutMs,
    environment = process.env,
    args = ['app-server', '--stdio'],
    serverRequestHandler,
    onStderr = () => {},
  }) {
    super()
    this.binary = binary
    this.cwd = cwd
    this.requestTimeoutMs = requestTimeoutMs
    this.startupTimeoutMs = startupTimeoutMs
    this.environment = environment
    this.args = [...args]
    this.serverRequestHandler = serverRequestHandler
    this.onStderr = onStderr
    this.child = null
    this.pending = new Map()
    this.nextId = 1
    this.stopping = false
    this.protocolErrorCount = 0
    this.stderrTail = []
  }

  get running() {
    // signalCode too: a process killed from outside (SIGKILL by the OOM killer or an operator) has exitCode null and
    // killed false (security audit run-5, verifier of the L1 candidate)
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed)
  }

  get pendingCount() {
    return this.pending.size
  }

  async start() {
    if (this.child) return
    this.stopping = false
    this.stderrTail = []
    const child = spawn(this.binary, this.args, {
      cwd: this.cwd,
      env: this.environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    let exitHandled = false
    child.once('error', (error) => {
      if (exitHandled) return
      exitHandled = true
      this.handleExit(error)
    })
    const onChildGone = (code, signal) => {
      if (exitHandled) return
      exitHandled = true
      clearTimeout(drainTimer)
      // A grandchild that inherited stdout/stderr keeps the pipes open: they belong to a dead session, and a later
      // line on them must never reach the pending requests of a new one.
      stdout.close()
      stderr.close()
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (this.child === child) this.child = null
      if (!this.stopping) {
        const stderrTail = this.stderrTail.join('\n')
        const suffix = stderrTail ? `; stderr=${stderrTail}` : ''
        this.handleExit(new CodexProtocolError(
          'app_server_exit',
          `Codex App Server exited unexpectedly: code=${code}, signal=${signal}${suffix}`,
          { code, signal, stderrTail: [...this.stderrTail] },
        ))
      }
    }
    // 'close' waits for the pipes; a grandchild holding them would delay it without end. The
    // exit of the process itself counts too, after a short drain window for the lines already written.
    let drainTimer = null
    child.once('close', onChildGone)
    child.once('exit', (code, signal) => {
      drainTimer = setTimeout(() => onChildGone(code, signal), EXIT_DRAIN_MS)
      drainTimer.unref?.()
    })
    // A write to an App Server that just died fails asynchronously with EPIPE on stdin. Without a listener that
    // 'error' event ended the whole Bridge process (0.3.13, found in the real SIGKILL measurement; in 0.3.12 too).
    // The exit itself is handled by the exit/close path, which rejects the pending requests.
    for (const [name, stream] of [['stdin', child.stdin], ['stdout', child.stdout], ['stderr', child.stderr]]) {
      stream?.on('error', (error) => {
        this.emit('protocol-error', {
          code: `app_server_${name}_error`,
          message: sanitizeCodexStderr(error?.code ?? error?.message ?? 'stream error'),
        })
      })
    }
    const stdout = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    stdout.on('line', (line) => {
      void this.handleLine(line).catch((error) => {
        // Never allow an async JSON-RPC response write to crash Node 22.
        this.emit('protocol-error', {
          code: 'protocol_line_handler_failed',
          message: sanitizeCodexStderr(error?.message ?? 'Unknown protocol error'),
        })
      })
    })
    const stderr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity })
    stderr.on('line', (line) => {
      const safeLine = sanitizeCodexStderr(line)
      if (!safeLine) return
      this.stderrTail.push(safeLine)
      if (this.stderrTail.length > MAX_STDERR_TAIL_LINES) this.stderrTail.shift()
      this.onStderr(safeLine)
    })

    try {
      await this.request('initialize', {
        clientInfo: {
          name: 'marveen_codex_bridge_federation',
          title: 'Marveen Codex Bridge Federation',
          version: '0.4.0',
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          mcpServerOpenaiFormElicitation: false,
          optOutNotificationMethods: [],
        },
      }, this.startupTimeoutMs)
      this.notify('initialized')
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop(graceMs = 5_000) {
    const child = this.child
    if (!child) return
    this.stopping = true
    this.child = null
    // The process may already be gone ('exit' emitted before this call): waiting for that event would never end
    //. Otherwise SIGTERM, SIGKILL after the grace period, and a bounded wait after that.
    const gone = () => child.exitCode !== null || child.signalCode !== null
    if (!gone()) {
      let killTimer = null
      let giveUpTimer = null
      await new Promise((resolve) => {
        child.once('exit', resolve)
        if (gone()) { resolve(); return }
        try { child.stdin.end() } catch {}
        child.kill('SIGTERM')
        killTimer = setTimeout(() => {
          child.kill('SIGKILL')
          giveUpTimer = setTimeout(resolve, STOP_AFTER_KILL_MS)
          giveUpTimer.unref?.()
        }, graceMs)
        killTimer.unref?.()
      })
      clearTimeout(killTimer)
      clearTimeout(giveUpTimer)
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
    this.rejectAll(new CodexProtocolError(
      'app_server_stopped',
      'Codex App Server stopped',
    ))
  }

  request(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(new CodexProtocolError(
          'rpc_timeout',
          `Codex RPC timeout: ${method}`,
          { method },
        ))
      }, timeoutMs)
      timer.unref()
      this.pending.set(String(id), { method, resolve, reject, timer })
      try {
        this.send({ id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(String(id))
        reject(error)
      }
    })
  }

  notify(method, params) {
    this.send(params === undefined ? { method } : { method, params })
  }

  send(message) {
    if (!this.running || this.child.stdin.destroyed) {
      throw new CodexProtocolError(
        'app_server_offline',
        'Codex App Server is not running',
      )
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  async handleLine(line) {
    if (!line.trim()) return
    if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
      this.protocolErrorCount += 1
      this.emit('protocol-error', {
        code: 'protocol_line_too_large',
        bytes: Buffer.byteLength(line),
      })
      return
    }
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.protocolErrorCount += 1
      this.emit('protocol-error', {
        code: 'invalid_json',
        preview: line.slice(0, 500),
      })
      return
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.protocolErrorCount += 1
      this.emit('protocol-error', { code: 'invalid_message_shape' })
      return
    }

    const hasId = typeof message.id === 'number' || typeof message.id === 'string'
    const method = typeof message.method === 'string' ? message.method : null
    if (hasId && method) {
      try {
        const result = await this.serverRequestHandler({
          id: message.id,
          method,
          params: message.params && typeof message.params === 'object'
            ? message.params
            : {},
        })
        if (this.running) this.send({ id: message.id, result })
      } catch (error) {
        if (this.running) {
          this.send({
            id: message.id,
            error: {
              code: -32000,
              message: error?.message || 'Bridge rejected server request',
            },
          })
        } else {
          this.emit('protocol-error', {
            code: 'server_request_aborted',
            method,
          })
        }
      }
      return
    }

    if (hasId) {
      const pending = this.pending.get(String(message.id))
      if (!pending) {
        this.emit('orphan-response', { id: message.id })
        return
      }
      clearTimeout(pending.timer)
      this.pending.delete(String(message.id))
      if (message.error !== undefined) {
        pending.reject(new CodexProtocolError(
          'codex_rpc_error',
          `${pending.method}: ${JSON.stringify(message.error)}`,
          { method: pending.method, error: message.error },
        ))
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (method) {
      const notification = {
        method,
        params: message.params && typeof message.params === 'object'
          ? message.params
          : {},
      }
      this.emit('notification', notification)
      this.emit(`notification:${method}`, notification)
      return
    }
    this.protocolErrorCount += 1
    this.emit('protocol-error', { code: 'unrecognized_message' })
  }

  handleExit(error) {
    this.child = null
    this.rejectAll(error)
    this.emit('exit', error)
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}

export async function declineServerRequest(request) {
  if (
    request.method === 'item/commandExecution/requestApproval'
    || request.method === 'item/fileChange/requestApproval'
  ) {
    return { decision: 'decline' }
  }
  // Legacy approval requests and permission-grant requests: refused explicitly, never a
  // JSON-RPC error whose handling by Codex is not specified.
  if (request.method === 'applyPatchApproval' || request.method === 'execCommandApproval') return { decision: 'denied' }
  if (request.method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
  if (request.method === 'item/tool/requestUserInput') return { answers: {} }
  if (request.method === 'mcpServer/elicitation/request') {
    return { action: 'decline', content: null, _meta: null }
  }
  throw new CodexProtocolError(
    'unsupported_server_request',
    `Unsupported Codex request: ${request.method}`,
  )
}
