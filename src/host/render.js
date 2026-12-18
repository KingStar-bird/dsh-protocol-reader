/**
 * Pool of persistent Python renderers.
 *
 * ## The problem this solves
 *
 * Rendering used to spawn `python docmodel.py render …` per request. Measured on
 * the 1981-page IB specification at 144 dpi, a cold page cost ~730 ms end to end,
 * and almost none of it was rendering:
 *
 * | stage                  | cost    |
 * |------------------------|---------|
 * | python process start   |  56 ms  |
 * | import PyMuPDF         | 177 ms  |
 * | open the document      | 200 ms  |
 * | render + PNG encode    | ~60 ms  |
 *
 * This pool keeps one `py/render_server.py` per document cache directory, so the
 * interpreter, the imported module and the open document are paid once. The same
 * page then costs the render plus the encode.
 *
 * ## Why it is optional
 *
 * A persistent process is an optimisation, never a requirement. Startup is lazy,
 * every failure degrades instead of propagating, and `docs.js` still has the
 * one-shot spawn path as a fallback. A machine with an unusual Python, a disabled
 * interpreter or a killed server must keep working — just slower.
 *
 * ## Failure handling
 *
 * * Spawn failure or a missing `ready` event → the session is discarded and the
 *   caller falls back.
 * * The process dying mid-request rejects that request's promise, and the next
 *   request spawns a fresh process.
 * * Repeated startup failures trip a circuit breaker, so a broken environment
 *   does not pay a doomed spawn on every single page.
 * * Idle sessions are stopped after `idleMs`; the server also exits on its own.
 */
import { spawn } from 'node:child_process'

/** How many failed startups before the pool gives up for this session. */
const MAX_STARTUP_FAILURES = 3

/** How long to wait for a freshly spawned server to announce itself. */
const STARTUP_TIMEOUT_MS = 30000

/**
 * One spawned render server, talking JSON lines over stdin/stdout.
 */
class RenderSession {
  /**
   * @param cacheDir - the document cache this session keeps open.
   * @param options - `{ python, serverScript, requestTimeoutMs, idleMs, logger }`.
   */
  constructor(cacheDir, options) {
    this.cacheDir = cacheDir
    this.options = options
    this.child = undefined
    this.ready = undefined
    this.pending = new Map()
    this.nextId = 1
    this.buffered = ''
    this.stderr = ''
    this.idleTimer = undefined
    this.closed = false
    /** `true` once a request has been served; used by diagnostics. */
    this.buildMs = 0
  }

  /** Start the process and wait for its `ready` line. */
  async start() {
    if (this.child !== undefined) return
    const child = spawn(this.options.python, [this.options.serverScript], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')

    const started = Date.now()
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('render server did not become ready')), STARTUP_TIMEOUT_MS)
      const settle = (error) => {
        clearTimeout(timer)
        if (error === undefined) resolve()
        else reject(error)
      }
      this.settleReady = settle

      child.stdout.on('data', (chunk) => {
        this.buffered += chunk
        let index = this.buffered.indexOf('\n')
        while (index !== -1) {
          this.onLine(this.buffered.slice(0, index))
          this.buffered = this.buffered.slice(index + 1)
          index = this.buffered.indexOf('\n')
        }
      })
      child.stderr.on('data', (chunk) => {
        this.stderr += chunk
        if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000)
      })
      child.once('error', (error) => {
        settle(error)
        this.failAll(new Error(`render server failed: ${error.message}`))
      })
      child.once('close', (code) => {
        this.buildMs = Date.now() - started
        settle(new Error(`render server exited with code ${code}${this.stderr ? `: ${this.stderr.trim().slice(-300)}` : ''}`))
        this.failAll(new Error(`render server exited with code ${code}`))
      })
    })
    await this.ready
  }

  /** Dispatch one parsed line from the server. */
  onLine(line) {
    const text = line.trim()
    if (text === '') return
    let event
    try {
      event = JSON.parse(text)
    } catch {
      return
    }
    if (event.event === 'ready') {
      if (this.settleReady !== undefined) this.settleReady(undefined)
      return
    }
    if (event.event === 'log' || event.event === 'warn') {
      if (this.options.logger !== undefined && typeof this.options.logger.warn === 'function') {
        this.options.logger.warn(`[render] ${event.message}`)
      }
      return
    }
    // The `bye` line carries no id; it is the answer to a shutdown request.
    if (event.event === 'bye') return
    const request = this.pending.get(event.id)
    if (request === undefined) return
    if (event.event === 'image') {
      request.images[event.page] = { page: event.page, dpi: event.dpi, path: event.path, bytes: event.bytes }
      return
    }
    if (event.event === 'done') {
      this.pending.delete(event.id)
      clearTimeout(request.timer)
      this.touchIdle()
      request.resolve(request.images)
      return
    }
    if (event.event === 'error') {
      this.pending.delete(event.id)
      clearTimeout(request.timer)
      this.touchIdle()
      request.reject(new Error(event.message || 'render failed'))
    }
  }

  /** Reject every in-flight request (the process is gone). */
  failAll(error) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }

  /**
   * Render pages through this session.
   * @param pages - 1-based page numbers.
   * @param dpi - snapped dpi bucket.
   * @returns `{ [page]: { page, dpi, path, bytes } }`.
   */
  async render(pages, dpi) {
    if (this.closed) throw new Error('render session is closed')
    await this.start()
    const id = this.nextId
    this.nextId += 1
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`render request timed out`))
      }, this.options.requestTimeoutMs)
      this.pending.set(id, { resolve: resolve, reject: reject, images: {}, timer: timer })
    })
    this.clearIdle()
    // One write call per request: interleaved writes would corrupt the framing.
    this.child.stdin.write(`${JSON.stringify({ id: id, op: 'render', cache: this.cacheDir, pages: pages, dpi: dpi })}\n`)
    return await result
  }

  /** Idle bookkeeping: stop the process when nothing needs it. */
  touchIdle() {
    this.clearIdle()
    if (this.pending.size > 0) return
    this.idleTimer = setTimeout(() => { void this.stop() }, this.options.idleMs)
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref()
  }

  clearIdle() {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  /** Ask the process to exit, then make sure it did. */
  async stop() {
    if (this.closed) return
    this.closed = true
    this.clearIdle()
    this.failAll(new Error('render session stopped'))
    const child = this.child
    if (child === undefined) return
    try {
      child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
    } catch {
      // Pipe already gone.
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Already gone.
        }
        resolve()
      }, 2000)
      if (typeof timer.unref === 'function') timer.unref()
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

export class RenderPool {
  /**
   * @param options - `{ python, serverScript, idleMs, requestTimeoutMs, logger }`.
   */
  constructor(options) {
    this.options = {
      idleMs: 5 * 60 * 1000,
      requestTimeoutMs: 120000,
      ...options,
    }
    this.sessions = new Map()
    this.startupFailures = 0
    this.disabled = false
    this.metrics = { requests: 0, pages: 0, failed: 0, fallbacks: 0, lastRenderMs: 0 }
  }

  /** Diagnostics snapshot for `/api/diag`. */
  status() {
    return {
      enabled: !this.disabled,
      sessions: [...this.sessions.keys()].length,
      startupFailures: this.startupFailures,
      ...this.metrics,
    }
  }

  /**
   * Render pages, or throw so the caller can use its own fallback.
   * @param cacheDir - document cache directory.
   * @param pages - 1-based page numbers.
   * @param dpi - snapped dpi bucket.
   * @returns `{ [page]: { page, dpi, path, bytes } }`.
   */
  async render(cacheDir, pages, dpi) {
    if (this.disabled) throw new Error('render pool disabled after repeated startup failures')
    let session = this.sessions.get(cacheDir)
    if (session === undefined || session.closed) {
      session = new RenderSession(cacheDir, this.options)
      this.sessions.set(cacheDir, session)
    }
    const started = Date.now()
    try {
      const images = await session.render(pages, dpi)
      this.metrics.requests += 1
      this.metrics.pages += Object.keys(images).length
      this.metrics.lastRenderMs = Date.now() - started
      this.startupFailures = 0
      return images
    } catch (error) {
      // Drop the session so the next attempt starts from a clean process.
      this.sessions.delete(cacheDir)
      try {
        await session.stop()
      } catch {
        // Nothing left to clean up.
      }
      const message = String(error && error.message ? error.message : error)
      // Only startup and process-death problems count toward the breaker. A single
      // unreadable page must not disable the pool for the whole session.
      if (/did not become ready|failed to|exited with code|ENOENT/.test(message)) {
        this.startupFailures += 1
        if (this.startupFailures >= MAX_STARTUP_FAILURES) this.disabled = true
      }
      this.metrics.failed += 1
      throw error
    }
  }

  /**
   * Stop and forget the session for one cache directory.
   *
   * A document rebuilt in place must not be rendered by the old process, which
   * still has the previous file open under the same cacheDir.
   * @param cacheDir - document cache directory.
   */
  async drop(cacheDir) {
    const session = this.sessions.get(cacheDir)
    if (session === undefined) return
    this.sessions.delete(cacheDir)
    try {
      await session.stop()
    } catch {
      // Already gone.
    }
  }

  /** Stop every session (plugin dispose, or a hard reset). */
  async dispose() {
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(sessions.map(session => session.stop().catch(() => undefined)))
  }
}
