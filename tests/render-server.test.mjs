/**
 * Tests for the persistent renderer.
 *
 * The renderer is an optimisation with a fallback, which makes it easy to ship
 * broken: nothing crashes when it misbehaves, the reader simply stays slow. So
 * these tests cover the things that would otherwise fail silently.
 *
 * 1. The Python side speaks the protocol (spawned for real, not mocked).
 * 2. The Host side degrades correctly when the process cannot start.
 * 3. The live Host actually routes through the pool rather than the fallback.
 * 4. No temporary files are left behind (the atomic write is only "atomic" if the
 *    temporary sibling is always renamed or removed).
 */
import { spawn } from 'node:child_process'
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

/** Write one JSON line to a child's stdin. */
function ask(child, payload) {
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

/**
 * Read lines until `predicate` matches, with a timeout.
 *
 * One permanent listener plus a queue, rather than re-attaching a listener per
 * wait: events arriving between two assertions would be dropped by the latter,
 * which is a flaky test waiting to happen. A two-page request really does answer
 * with two `image` lines and a `done` back to back.
 */
function createReader(child) {
  const queue = []
  const waiters = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
      if (line === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      const matchAt = waiters.findIndex(waiter => waiter.predicate(event))
      if (matchAt === -1) {
        queue.push(event)
        continue
      }
      const [waiter] = waiters.splice(matchAt, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(event)
    }
  })
  return {
    next(predicate, timeoutMs = 30000) {
      const queuedAt = queue.findIndex(predicate)
      if (queuedAt !== -1) return Promise.resolve(queue.splice(queuedAt, 1)[0])
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate: predicate,
          resolve: resolve,
          timer: setTimeout(() => {
            const at = waiters.indexOf(waiter)
            if (at !== -1) waiters.splice(at, 1)
            reject(new Error('timed out waiting for a render server event'))
          }, timeoutMs),
        }
        waiters.push(waiter)
      })
    },
  }
}

/** Every image file the cache directory currently holds. */
function imageFiles(cacheDir) {
  try {
    return readdirSync(join(cacheDir, 'img'))
  } catch {
    return []
  }
}

export async function runRenderServer(suite) {
  const python = process.env.PYTHON_PATH || 'python'
  const serverScript = join(ROOT, 'py', 'render_server.py')

  suite.group('render server protocol')

  // ---------------------------------------------------------------- python side
  const child = spawn(python, [serverScript], {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
  })
  try {
    const reader = createReader(child)
    const ready = await reader.next(event => event.event === 'ready')
    suite.ok('announces readiness', typeof ready.pid === 'number', `pid ${ready.pid}`)

    ask(child, { id: 1, op: 'ping' })
    const pong = await reader.next(event => event.id === 1)
    suite.ok('answers ping', pong.event === 'pong', JSON.stringify(pong).slice(0, 80))

    // A malformed request must be reported, not kill the process.
    child.stdin.write('this is not json\n')
    const bad = await reader.next(event => event.event === 'error')
    suite.ok('reports malformed input', typeof bad.message === 'string', String(bad.message).slice(0, 50))

    ask(child, { id: 2, op: 'ping' })
    const stillAlive = await reader.next(event => event.id === 2)
    suite.ok('survives malformed input', stillAlive.event === 'pong')

    ask(child, { id: 3, op: 'render', cache: '', pages: [1], dpi: 110 })
    const noCache = await reader.next(event => event.id === 3)
    suite.ok('rejects a request without a cache directory', noCache.event === 'error', String(noCache.message || '').slice(0, 60))

    // A real render, when the Host is available to tell us where the cache is.
    if (hostAlive) {
      const doc = await call('GET', '/api/doc', { address: 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/') })
      const cacheDir = doc.json && doc.json.doc ? doc.json.doc.cache : undefined
      if (cacheDir !== undefined) {
        const before = imageFiles(cacheDir)
        ask(child, { id: 4, op: 'render', cache: cacheDir, pages: [2, 3], dpi: 110 })
        const image = await reader.next(event => event.id === 4 && event.event === 'image')
        suite.ok('renders a page', image.bytes > 2000 && String(image.path).endsWith('.png'), `${image.bytes} bytes in ${image.ms}ms`)
        const done = await reader.next(event => event.id === 4 && event.event === 'done')
        suite.ok('closes the batch', done.count === 2, `count ${done.count}`)

        // A page outside the document is a warning, not a crash.
        ask(child, { id: 5, op: 'render', cache: cacheDir, pages: [99999], dpi: 110 })
        const warn = await reader.next(event => event.id === 5 && event.event === 'warn')
        suite.ok('reports an out-of-range page', /out of range/.test(String(warn.message)), String(warn.message).slice(0, 50))
        const emptyDone = await reader.next(event => event.id === 5 && event.event === 'done')
        suite.ok('finishes with no images', emptyDone.count === 0)

        // Re-requesting must hit the cache rather than re-render.
        ask(child, { id: 6, op: 'render', cache: cacheDir, pages: [2], dpi: 110 })
        const cached = await reader.next(event => event.id === 6 && event.event === 'image')
        suite.ok('serves a cached page without rendering', cached.cached === 1, `cached=${cached.cached}, ${cached.ms}ms`)

        // Atomic write: no temporary siblings may survive.
        const leaked = imageFiles(cacheDir).filter(name => name.includes('.tmp'))
        suite.ok('leaves no temporary files', leaked.length === 0, leaked.join(', ') || 'clean')
        void before
      }
    }

    ask(child, { op: 'shutdown' })
    const bye = await reader.next(event => event.event === 'bye')
    suite.ok('shuts down on request', typeof bye.uptimeMs === 'number')
  } finally {
    try {
      child.kill()
    } catch {
      // Already gone.
    }
  }

  // ------------------------------------------------------------- host-side pool
  suite.group('render pool degradation')
  const { RenderPool } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'render.js')).href)

  // A python that cannot exist must produce a usable error and eventually give up,
  // so a broken environment does not pay a doomed spawn on every single page.
  const broken = new RenderPool({
    python: join(ROOT, 'no-such-python-binary'),
    serverScript: serverScript,
    idleMs: 1000,
    requestTimeoutMs: 5000,
  })
  let firstError
  try {
    await broken.render('C:/tmp/nowhere', [1], 110)
  } catch (error) {
    firstError = error
  }
  suite.ok('a missing interpreter raises instead of hanging', firstError !== undefined, String(firstError && firstError.message).slice(0, 60))
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await broken.render('C:/tmp/nowhere', [1], 110)
    } catch {
      // Expected.
    }
  }
  suite.ok('repeated failures trip the circuit breaker', broken.status().enabled === false, JSON.stringify(broken.status()))
  await broken.dispose()

  const healthy = new RenderPool({ python: python, serverScript: serverScript, idleMs: 1000 })
  suite.ok('a fresh pool starts enabled', healthy.status().enabled === true && healthy.status().sessions === 0)
  await healthy.dispose()

  // ------------------------------------------------------- live host uses a pool
  if (!hostAlive) {
    suite.ok('live Host render metrics', true, 'host not running, skipped')
    return
  }
  suite.group('render pool in the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  const diagBefore = await call('GET', '/api/diag')
  const before = diagBefore.json && diagBefore.json.render ? diagBefore.json.render : {}

  // Delete the target images first: a cached PNG would be served without ever
  // reaching the pool, and the assertion would pass for the wrong reason.
  const docInfo = await call('GET', '/api/doc', { address: address })
  const cacheDir = docInfo.json && docInfo.json.doc ? docInfo.json.doc.cache : undefined
  const targets = [11, 12].map(page => join(cacheDir || '', 'img', `p${String(page).padStart(4, '0')}-352.png`))
  for (const target of targets) {
    try {
      unlinkSync(target)
    } catch {
      // Not cached: exactly what the test wants.
    }
  }
  for (const page of [11, 12]) await call('GET', '/api/page', { address: address, p: page, dpi: 352 })
  const diagAfter = await call('GET', '/api/diag')
  const after = diagAfter.json && diagAfter.json.render ? diagAfter.json.render : {}

  suite.ok('diagnostics expose render metrics', after !== undefined && typeof after.requests === 'number', JSON.stringify(after))
  suite.ok('the pool served the pages, not the fallback', after.requests > (before.requests || 0) && after.fallbacks === 0, `requests ${before.requests}->${after.requests}, fallbacks ${after.fallbacks}`)
  suite.ok('at least one renderer is live', after.sessions >= 1, `${after.sessions} session(s)`)
  suite.ok('no render failures recorded', after.failed === 0, String(after.failed))
}
