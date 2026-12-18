/**
 * Shared helpers for the test suite.
 *
 * The tests deliberately avoid a framework: they run from plain `node`, print a
 * line per assertion, and exit non-zero on failure. A plugin of this size does not
 * justify a dependency tree, and being able to run one file directly is worth more
 * than pretty reports.
 */
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root. */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** Base URL of the running Host, or `undefined` when it is not reachable. */
export let HOST = process.env.PROTOCOL_READER_HOST || 'http://127.0.0.1:61078/protocol-reader'

/**
 * True when the suite is running against the embedded test Host rather than the
 * real DSH Host. The embedded Host has no LLM service, so tests that need the
 * model report a skip instead of a failure.
 */
export let EMBEDDED_HOST = false

/**
 * Point the HTTP client at another Host.
 *
 * `run.mjs` calls this when no real Host is reachable and it starts the embedded
 * test Host instead (`tests/local-host.mjs`). Reassigning the module binding is
 * visible to every `call()`/`hostAlive()` caller because they close over it.
 * @param base - base URL including the `/protocol-reader` prefix.
 * @param embedded - true when `base` is the embedded test Host.
 */
export function setHost(base, embedded = false) {
  HOST = base
  EMBEDDED_HOST = embedded
}

/** Build a `dsh-resource://file/absolute/...` address for a path inside the repo. */
export function addressOf(relativePath) {
  const absolute = join(ROOT, relativePath).replace(/\\/g, '/')
  const encoded = absolute.split('/').map((segment) => {
    try {
      return encodeURIComponent(segment).replace(/%3A/gi, ':')
    } catch {
      return segment
    }
  }).join('/')
  return `dsh-resource://file/absolute/${encoded}`
}

/** Read a JSON file from the repo. */
export function readJson(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf8'))
}

/**
 * Minimal HTTP client for the Host API.
 * @returns `{ status, ms, json, text, bytes }`.
 */
export function call(method, pathname, params, body) {
  const url = new URL(HOST + pathname)
  for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value))
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: method,
      headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': payload.length },
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const buffer = Buffer.concat(chunks)
        let json
        try {
          json = JSON.parse(buffer.toString('utf8'))
        } catch {
          json = undefined
        }
        resolve({ status: response.statusCode, ms: Date.now() - started, json, bytes: buffer.length })
      })
    })
    request.on('error', reject)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

/** Whether the Host answers at all. */
export async function hostAlive() {
  try {
    const reply = await call('GET', '/api/ping')
    return reply.status === 200 && reply.json !== undefined && reply.json.ok === true
  } catch {
    return false
  }
}

/** One test suite: runs assertions, tracks failures. */
export class Suite {
  constructor(name) {
    this.name = name
    this.failures = 0
    this.passes = 0
    this.skips = 0
  }

  /** Section heading, so output stays readable. */
  group(title) {
    console.log(`\n  -- ${title} --`)
  }

  /** Assert with a readable label and an optional detail string. */
  ok(label, condition, detail) {
    if (condition) {
      this.passes += 1
      console.log(`     OK   ${label}${detail === undefined ? '' : ' — ' + detail}`)
    } else {
      this.failures += 1
      console.log(`     FAIL ${label}${detail === undefined ? '' : ' — ' + detail}`)
    }
    return condition
  }

  /** Record a skipped assertion (environment not available). */
  skip(label, reason) {
    this.skips += 1
    console.log(`     SKIP ${label} — ${reason}`)
  }
}

/** Run a list of named suites, print a summary, return the exit code. */
export async function runAll(suites) {
  const started = Date.now()
  let failures = 0
  let passes = 0
  let skips = 0
  for (const entry of suites) {
    const suite = new Suite(entry.name)
    console.log(`\n== ${entry.name} ==`)
    try {
      await entry.run(suite)
    } catch (error) {
      suite.failures += 1
      console.log(`     FAIL suite crashed — ${error && error.message ? error.message : error}`)
    }
    failures += suite.failures
    passes += suite.passes
    skips += suite.skips
  }
  const elapsed = Math.round((Date.now() - started) / 1000)
  console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'} — ${passes} passed, ${skips} skipped, ${elapsed}s`)
  return failures === 0 ? 0 : 1
}
