#!/usr/bin/env node
/**
 * One command to run every test.
 *
 * Three suites, in increasing cost: syntax of every source file, the browser
 * renderer's geometry, then the HTTP API against a running Host, then the Python
 * knowledge-base builder. A failure in any of them exits non-zero.
 *
 * Usage: npm test        (or: node tests/run.cjs)
 */
import { spawn } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hostAlive, runAll, setHost } from './harness.mjs'
import { runAnnotExport } from './annot-export.test.mjs'
import { runApi } from './api.test.mjs'
import { runCitations } from './citations.test.mjs'
import { runBundle } from './bundle.test.mjs'
import { runGeometry } from './geometry.test.mjs'
import { runHooksOrder } from './hooks-order.test.mjs'
import { runGlossary } from './glossary.test.mjs'
import { runOutlineExpansion } from './outline-expansion.test.mjs'
import { runAuditRegressions } from './audit-regressions.test.mjs'
import { runRefs } from './refs.test.mjs'
import { runAutoTerms } from './auto-terms.test.mjs'
import { runSemantic } from './semantic.test.mjs'
import { runTableCells } from './table-cells.test.mjs'
import { runNotesExport } from './notes-export.test.mjs'
import { runTranslationJobs } from './translation-jobs.test.mjs'
import { runTranslationMemory } from './translation-memory.test.mjs'
import { runRenderServer } from './render-server.test.mjs'
import { runDocCache } from './doc-cache.test.mjs'
import { runUtils } from './utils.test.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** Every JS file that must parse. */
function sourceFiles() {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const path = join(dir, name)
      const info = statSync(path)
      if (info.isDirectory()) walk(path)
      else if (/\.(js|mjs|cjs)$/.test(name)) files.push(path)
    }
  }
  walk(ROOT)
  return files
}

/** `node --check` one file; resolves to `{ path, ok, error }`. */
function checkSyntax(path) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', path], { windowsHide: true })
    let error = ''
    child.stderr.on('data', (chunk) => { error += chunk })
    child.once('close', (code) => resolve({ path, ok: code === 0, error: error.trim() }))
  })
}

/** Run the Python suite as a child process. */
function runPython() {
  return new Promise((resolve) => {
    const script = join(ROOT, 'tests', 'kb.test.py')
    const child = spawn('python', [script], { cwd: ROOT, windowsHide: true })
    child.stdout.on('data', (chunk) => process.stdout.write(chunk))
    child.stderr.on('data', (chunk) => process.stderr.write(chunk))
    child.once('error', () => resolve({ ok: false, reason: 'python not available' }))
    child.once('close', (code) => resolve({ ok: code === 0 }))
  })
}

/**
 * Start `tests/local-host.mjs` on a free port and point the HTTP client at it.
 * @returns `{ port, child }` once the Host answers ping, or `undefined` on failure.
 */
function startLocalHost() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, 'tests', 'local-host.mjs'), '0'], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let buffered = ''
    let stderr = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), 20000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', async (chunk) => {
      buffered += chunk
      const match = /READY (\d+)/.exec(buffered)
      if (match === null) return
      const port = Number(match[1])
      setHost(`http://127.0.0.1:${port}/protocol-reader`, true)
      // The listener is already up when READY is printed; one ping confirms routing.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (await hostAlive()) {
          finish({ port, child })
          return
        }
        await new Promise(done => setTimeout(done, 200))
      }
      finish(undefined)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('exit', (code) => {
      if (!settled && code !== 0) {
        if (stderr.trim() !== '') console.error('local-host stderr:', stderr.trim().split('\n').slice(-6).join('\n'))
        finish(undefined)
      }
    })
  })
}

async function main() {
  // Prefer the real Host (the one DSH embedded) when it is reachable. When it is
  // not — DSH is closed, or its web server now wants a login token — boot the
  // same plugin in-process on a throw-away port with isolated KB/cache/TM roots.
  let offline
  if (await hostAlive()) {
    console.log('host: using the reachable Host from PROTOCOL_READER_HOST')
  } else {
    offline = await startLocalHost()
    if (offline !== undefined) console.log(`host: no real Host reachable, started embedded test Host on port ${offline.port}`)
    else console.log('host: WARNING — no Host reachable and the embedded test Host failed to start; HTTP suites will skip')
  }

  const syntax = {
    name: 'syntax',
    async run(suite) {
      const files = sourceFiles().filter(path => !path.includes(join('assets', '')))
      suite.group(`${files.length} source files`)
      for (const path of files) {
        const result = await checkSyntax(path)
        const label = path.slice(ROOT.length + 1).replace(/\\/g, '/')
        suite.ok(label, result.ok, result.ok ? undefined : result.error.split('\n').slice(-1)[0])
      }
    },
  }

  const code = await runAll([
    syntax,
    { name: 'client bundle', run: runBundle },
    { name: 'audit regressions', run: runAuditRegressions },
    { name: 'render server', run: runRenderServer },
    { name: 'annotation export', run: runAnnotExport },
    { name: 'glossary matching', run: runGlossary },
    { name: 'smart jump references', run: runRefs },
    { name: 'outline expansion', run: runOutlineExpansion },
    { name: 'hook dependency order', run: runHooksOrder },
    { name: 'client utilities', run: runUtils },
    { name: 'browser renderer geometry', run: runGeometry },
    { name: 'citation verification', run: runCitations },
    { name: 'table cells', run: runTableCells },
    { name: 'auto term candidates', run: runAutoTerms },
    { name: 'semantic recall', run: runSemantic },
    { name: 'notes export', run: runNotesExport },
    { name: 'translation memory', run: runTranslationMemory },
    { name: 'translation job scheduling', run: runTranslationJobs },
    { name: 'document cache lifecycle', run: runDocCache },
    { name: 'HTTP API', run: runApi },
  ])

  console.log('\n== python builder ==')
  const python = await runPython()
  if (!python.ok) console.log(`     FAIL python builder — ${python.reason || 'see output above'}`)

  const exitCode = code === 0 && python.ok ? 0 : 1
  console.log(`\n${exitCode === 0 ? 'SUITE PASSED' : 'SUITE FAILED'}`)
  if (offline !== undefined && offline.child !== undefined) {
    // Graceful stop lets the embedded Host dispose its render pool. The local
    // Host refuses SIGTERM on Windows? `child.kill()` still terminates it; the
    // idle renderer exits on its own timer.
    try {
      offline.child.kill()
    } catch {
      // Already gone.
    }
  }
  process.exitCode = exitCode
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
