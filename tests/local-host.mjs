#!/usr/bin/env node
/**
 * Standalone Host for tests.
 *
 * `npm test` runs the HTTP suite against the Host embedded in the DSH desktop
 * app, which needs a login token this process cannot read. This script boots the
 * same plugin the desktop app boots — `apply(root, config)` from `index.js` — on
 * a local port with throw-away `cacheRoot` / `kbRoot` / `tmRoot`, so the whole
 * suite is reproducible on a machine where DSH is not running (or is signed out).
 *
 * It is NOT a replacement for the real Host: it only implements the slice of the
 * Cordis context the plugin touches (`effect`, `inject`, `get`, `on`, `webServer`).
 * `npm test` still prefers a reachable real Host when one is configured.
 *
 * Usage: node tests/local-host.mjs [port]
 * Prints `READY <port>` on stdout once listening.
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const port = Number(process.argv[2] || 61999)
const prefix = '/protocol-reader'
const workDir = mkdtempSync(join(tmpdir(), 'pr-local-host-'))
const disposers = []

/**
 * Optional fake LLM (`PR_LOCAL_HOST_FAKE_LLM=1`).
 *
 * The embedded Host normally has no LLM, so translation/explain tests skip. With
 * the flag a deterministic translator is wired in: batch JSON requests come back
 * as `译:<source>` arrays, selection requests as `选译:<text>`. `PR_LOCAL_HOST_FAKE_LLM_DELAY_MS`
 * delays each streamed answer, which is what makes a slow model observable in
 * tests about job scheduling.
 */
const fakeLlmEnabled = process.env.PR_LOCAL_HOST_FAKE_LLM === '1'
const fakeLlmDelay = Math.max(0, Number(process.env.PR_LOCAL_HOST_FAKE_LLM_DELAY_MS || 0))
const fakeLlmCalls = []
const fakeLlm = {
  stream: async function* (request) {
    const prompt = request.messages[0].content[0].text
    fakeLlmCalls.push({ at: Date.now(), prompt: prompt.slice(0, 80), model: request.model })
    if (fakeLlmDelay > 0) {
      // Behave like a real streaming call: stop promptly when the job is aborted
      // (a newer window supersedes this one, or a whole-book job is parked).
      await new Promise((resolve, reject) => {
        const signal = request.signal
        const abort = () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener('abort', abort)
          resolve()
        }, fakeLlmDelay)
        if (signal) {
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        }
      })
    }
    if (request.signal && request.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (prompt.includes('Return strict JSON array only')) {
      const start = prompt.indexOf('[')
      const payload = JSON.parse(prompt.slice(start, prompt.lastIndexOf(']') + 1))
      yield { type: 'text-delta', text: JSON.stringify(payload.map(block => ({ id: block.id, zh: '译:' + block.text }))) }
      return
    }
    yield { type: 'text-delta', text: '选译:' + prompt.split('Translate to Simplified Chinese:\n\n')[1] }
  },
}

/** Minimal Cordis-like root the plugin can wire itself into. */
const root = {
  config: {
    // KB registry and translation memory live in throw-away directories. The
    // document cache deliberately does NOT: the fixtures' page models already
    // exist under `samples/.protocol-reader`, and reusing them keeps first-open
    // latency out of the tests (the embedded Host is a stand-in, not a cold-start
    // benchmark). A missing cache still builds normally.
    kbRoot: process.env.PR_LOCAL_HOST_KB_ROOT || join(workDir, 'kb'),
    tmRoot: process.env.PR_LOCAL_HOST_TM_ROOT || join(workDir, 'tm'),
    ...(process.env.PR_LOCAL_HOST_CACHE_ROOT ? { cacheRoot: process.env.PR_LOCAL_HOST_CACHE_ROOT } : {}),
    ...(fakeLlmEnabled ? { translateModel: { provider: 'fake', model: 'fake-1' } } : {}),
  },
  effect(fn) {
    try {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    } catch {
      return undefined
    }
  },
  inject(names, fn) {
    if (!names.includes('webServer')) return
    const ctx = {
      effect: root.effect,
      logger: { info: () => undefined, warn: () => undefined },
      webServer: {
        register(descriptor) {
          root.descriptor = descriptor
          return () => undefined
        },
        tapIndex() {
          return () => undefined
        },
      },
    }
    fn(ctx)
  },
  get(name) {
    if (fakeLlmEnabled && name === 'llm') return fakeLlm
    return undefined
  },
  on() {
    return () => undefined
  },
}

apply(root, root.config)
const descriptor = root.descriptor
if (descriptor === undefined || typeof descriptor.handler !== 'function') {
  console.error('local-host: plugin did not register a web server handler')
  process.exit(1)
}

const server = createServer((req, res) => {
  const raw = req.url || '/'
  const pathname = raw.split('?')[0]
  if (!pathname.startsWith(prefix)) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'not-found' }))
    return
  }
  // The desktop web server strips its prefix before calling the handler; mimic
  // that so the router sees the same `/api/...` paths it does in production.
  const rest = raw.slice(prefix.length) || '/'
  const url = new URL(rest, `http://127.0.0.1:${port}`)
  req.url = url.pathname + url.search
  Promise.resolve(descriptor.handler(req, res)).catch((error) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'internal', message: String(error && error.message ? error.message : error) }))
    } else {
      res.destroy()
    }
  })
})

server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  const actual = typeof address === 'object' && address !== null ? address.port : port
  process.stdout.write(`READY ${actual}\n`)
})

async function shutdown() {
  for (const dispose of disposers.reverse()) {
    try {
      await dispose()
    } catch {
      // Best effort.
    }
  }
  server.close()
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    // The temp directory is best-effort cleanup.
  }
  process.exit(0)
}

process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
process.on('exit', () => {
  // render processes may still be alive if the graceful path did not run
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    // ignore
  }
})
