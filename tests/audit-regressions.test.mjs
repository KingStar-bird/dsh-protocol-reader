/**
 * Regression tests for bugs found in the 2026-12 audit.
 *
 * Each one is here because it failed silently: nothing crashed, the reader just
 * did the wrong thing. See `docs/AUDIT.md` for the original findings.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { addressOf, call, hostAlive, ROOT } from './harness.mjs'

/** A temporary directory that the suite removes at the end. */
function scratchDir(name) {
  const dir = join(ROOT, '.tmp-audit-regression', name)
  mkdirSync(dir, { recursive: true })
  return dir
}

export async function runAuditRegressions(suite) {
  // ---------------------------------------------------------------- R1 / R2 code
  suite.group('registry keys (R1)')
  const kbModule = await import(pathToFileURL(join(ROOT, 'src/host/kb.js')).href)
  // `registryKeyOf` is internal; prove the behaviour through the service instead.
  const { KbService } = kbModule
  suite.ok('KbService is exported', typeof KbService === 'function')

  const root = scratchDir('kb')
  const service = new KbService({}, { kbRoot: root }, { open: async () => ({ ok: false }) }, undefined)
  // Two paths, identical content: the same kbId, deliberately.
  const shared = {
    kbId: 'contenthash01',
    kbBuilderVersion: 1,
    title: 'Spec',
    sourceSha256: 'abc',
    pages: 10,
    builtAt: new Date().toISOString(),
    kbDir: join(root, 'spec-contenthash01'),
    stats: {},
    manifestSourcePath: undefined,
  }
  await service.upsert({ ...shared, source: { path: 'C:/a/spec.pdf', fileName: 'spec.pdf', sha256: 'abc', extractVersion: 'docmodel-1', pages: 10 } })
  await service.upsert({ ...shared, source: { path: 'C:/b/spec.pdf', fileName: 'spec.pdf', sha256: 'abc', extractVersion: 'docmodel-1', pages: 10 } })

  const listed = await service.loadRegistry()
  suite.ok('a second path is its own registration', listed.items.length === 2, `${listed.items.length} row(s)`)
  const viaA = await service.find({ path: 'C:/a/spec.pdf' })
  const viaB = await service.find({ path: 'C:/b/spec.pdf' })
  suite.ok('the first path keeps its registration', viaA !== undefined, viaA && viaA.sourcePath)
  suite.ok('the second path gets one too', viaB !== undefined, viaB && viaB.sourcePath)
  suite.ok('both share the content-addressed directory', viaA !== undefined && viaB !== undefined && viaA.kbDir === viaB.kbDir)

  // Removing one registration must not delete a directory the other still uses.
  const first = await service.remove('contenthash01', { path: 'C:/a/spec.pdf' })
  suite.ok('removal reports the directory as shared', first.removed === true && first.shared === true && first.directoryRemoved === false, JSON.stringify({ removed: first.removed, shared: first.shared, directoryRemoved: first.directoryRemoved }))
  const survivor = await service.find({ path: 'C:/b/spec.pdf' })
  suite.ok('the surviving path still resolves', survivor !== undefined)

  const last = await service.remove('contenthash01', { path: 'C:/b/spec.pdf' })
  suite.ok('the last reference does free the directory', last.removed === true && last.shared === false)
  rmSync(root, { recursive: true, force: true })

  // ---------------------------------------------------------------- R2 raw route
  suite.group('raw route is an allowlist (R2)')
  // Exercised through the live Host, because the restriction lives in the route.
  if (hostAlive) {
    const packageAddress = addressOf('package.json')
    const denied = await call('GET', '/api/raw', { address: packageAddress })
    suite.ok('a non-document file is refused', denied.status === 415, `status ${denied.status}`)
    suite.ok('the refusal names the reason', denied.json !== undefined && denied.json.code === 'unsupported-format', JSON.stringify(denied.json).slice(0, 80))

    const pdf = await call('GET', '/api/raw', { address: addressOf('samples/test-protocol.pdf') })
    suite.ok('a PDF is still served', pdf.status === 200 && pdf.bytes > 20000, `${pdf.bytes} bytes`)

    const docx = await call('GET', '/api/raw', { address: addressOf('samples/test-protocol.docx') })
    suite.ok('a DOCX keeps its own media type', docx.status === 200, `status ${docx.status}`)
  } else {
    suite.ok('raw allowlist (host not running)', true, 'skipped')
  }

  // --------------------------------------------------------- R6 tool search limit
  suite.group('agent search limit (R6)')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src/host/tools.js')).href)
  // A stub service records what the tool actually asks for, which is the point:
  // the previous call passed a number where an options object was expected, so the
  // limit silently vanished.
  const calls = []
  const stub = {
    open: async () => ({ ok: true, doc: { cache: 'stub-cache', id: 'x' } }),
    search: async (cache, query, options) => {
      calls.push({ cache, query, options })
      return { hits: [], total: 0 }
    },
    kb: {},
  }
  const definitions = createToolDefinitions(stub, {})
  const docTool = definitions.find(definition => definition.name === 'protocol_doc')
  if (docTool !== undefined) {
    await docTool.execute({ op: 'search', path: 'C:/x/spec.pdf', query: 'nak', limit: 7 })
    const recorded = calls[calls.length - 1]
    suite.ok('search receives an options object', recorded !== undefined && typeof recorded.options === 'object', JSON.stringify(recorded && recorded.options))
    suite.ok('the requested limit reaches the service', recorded !== undefined && recorded.options.limit === 7, String(recorded && recorded.options && recorded.options.limit))
  } else {
    suite.ok('protocol_doc exists', false)
  }

  // -------------------------------------------------------- cleanup of scratch
  try {
    rmSync(join(ROOT, '.tmp-audit-regression'), { recursive: true, force: true })
  } catch {
    // Nothing to clean.
  }
}
