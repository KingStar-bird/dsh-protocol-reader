/**
 * Document-cache lifecycle and render-queue fairness (2026-12-18 review fixes).
 *
 *   - A document edited after a completed build is rebuilt in the same Host
 *     (the terminal build record used to be returned forever, serving old pages).
 *   - A rebuild drops derived artifacts (old PNGs, old word index) rather than
 *     reusing them next to the new model.
 *   - A burst of >24 distinct page-image requests is served completely: the old
 *     queue dropped pending pages beyond the first 24 and rejected their waiters
 *     with "render produced no image".
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

/** Make a small N-page PDF with real text using PyMuPDF. */
function makePdf(path, pages) {
  const code = [
    'import sys',
    'import pymupdf',
    'doc = pymupdf.open()',
    `for i in range(${pages}):`,
    '    page = doc.new_page(width=612, height=792)',
    '    page.insert_text((72, 90), f"Page {i + 1} alpha original text: the responder shall process requests in order.", fontsize=11)',
    `doc.save(sys.argv[1])`,
  ].join('\n')
  const result = spawnSync('python', ['-c', code, path], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`could not build test PDF: ${result.stderr || result.stdout}`)
}

/** Make a small DOCX with real paragraphs using python-docx. */
function makeDocx(path, paragraphs) {
  const code = [
    'import sys',
    'from docx import Document',
    'doc = Document()',
    `for i in range(${paragraphs}):`,
    '    doc.add_paragraph(f"Paragraph {i + 1}: the responder shall process requests in order.")',
    'doc.save(sys.argv[1])',
  ].join('\n')
  const result = spawnSync('python', ['-c', code, path], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`could not build test DOCX: ${result.stderr || result.stdout}`)
}

/** Address for an absolute Windows path. */
function fileAddress(path) {
  return 'dsh-resource://file/absolute/' + path.replace(/\\/g, '/')
}

const ctx = { get: () => undefined, logger: { info: () => undefined, warn: () => undefined } }

export async function runDocCache(suite) {
  const { DocService } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'docs.js')).href)
  const work = mkdtempSync(join(tmpdir(), 'pr-doccache-'))
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const services = []
  try {
    suite.group('document rebuild after the source changes')
    const source = join(work, 'changing.pdf')
    makePdf(source, 3)
    const service = new DocService(ctx, { pythonPath: 'python', cacheRoot: join(work, 'cache') })
    services.push(service)
    const first = await service.open(fileAddress(source))
    suite.ok('first open starts a build', first.ok === true && first.status === 'building', JSON.stringify({ ok: first.ok, status: first.status }))
    let ready = first
    const deadline = Date.now() + 30000
    while (ready.status !== 'ready' && Date.now() < deadline) {
      await sleep(120)
      ready = await service.open(fileAddress(source))
    }
    suite.ok('the first build finishes', ready.status === 'ready' && ready.doc !== undefined && ready.doc.pages === 3, JSON.stringify({ status: ready.status, pages: ready.doc && ready.doc.pages }))
    const firstSha = ready.doc.sha256
    const cacheDir = ready.cache.dir
    const originalImage = await service.pageImage(cacheDir, 1, 144)
    suite.ok('a page image is rendered for the first build', existsSync(originalImage.path), originalImage.path)
    const searchBefore = await service.search(cacheDir, 'original', { limit: 5 })
    suite.ok('search indexes the first build', searchBefore.hits.length > 0, `${searchBefore.hits.length} hit(s)`)
    suite.ok('the word index is cached in memory', service.wordTexts.has(cacheDir))

    // Change the source in place. Appending a PDF comment keeps it readable and
    // changes its bytes/hash; the terminal done record used to make this a no-op.
    await sleep(20)
    appendFileSync(source, '\n% edited by test\n')
    const second = await service.open(fileAddress(source))
    suite.ok('a changed source starts a new build instead of serving the old model', second.status === 'building' || (second.status === 'ready' && second.doc.sha256 !== firstSha), JSON.stringify({ status: second.status }))
    let rebuilt = second
    const deadline2 = Date.now() + 30000
    while (rebuilt.status !== 'ready' && Date.now() < deadline2) {
      await sleep(120)
      rebuilt = await service.open(fileAddress(source))
    }
    suite.ok('the rebuilt model has the new hash', rebuilt.status === 'ready' && rebuilt.doc.sha256 !== firstSha && rebuilt.doc.sha256.startsWith(rebuilt.doc.docId), JSON.stringify({ status: rebuilt.status }))
    suite.ok('the rebuilt model still has all pages', rebuilt.doc.pages === 3, String(rebuilt.doc.pages))
    suite.ok('the old page image is gone after the rebuild', !existsSync(originalImage.path), originalImage.path)
    suite.ok('the in-memory word index was cleared by the rebuild', !service.wordTexts.has(cacheDir) || rebuilt.doc.sha256 === firstSha)
    const searchAfter = await service.search(cacheDir, 'original', { limit: 5 })
    suite.ok('search still answers from the rebuilt model', searchAfter.hits.length > 0, `${searchAfter.hits.length} hit(s)`)
    const freshImage = await service.pageImage(cacheDir, 1, 144)
    suite.ok('a new page image is rendered from the rebuilt model', existsSync(freshImage.path), freshImage.path)
    suite.ok('no finished build record lingers in the in-flight map', !service.builds.has(cacheDir), JSON.stringify([...service.builds.keys()]))

    suite.group('a DOCX model cached before mtimeMs existed is rebuilt once')
    // Old caches lack the timestamp. Treating "missing" as "unchanged" would keep
    // serving a DOCX model produced by the old code (every block duplicated on
    // every page) forever. A legacy PDF model is still accepted: PDF extraction
    // did not change and rebuilding the large IB cache on upgrade buys nothing.
    {
      const legacySource = join(work, 'legacy.docx')
      makeDocx(legacySource, 5)
      const legacyService = new DocService(ctx, { pythonPath: 'python', cacheRoot: join(work, 'cache-legacy') })
      services.push(legacyService)
      let legacyDoc = await legacyService.open(fileAddress(legacySource))
      const legacyDeadline = Date.now() + 30000
      while (legacyDoc.status !== 'ready' && Date.now() < legacyDeadline) {
        await sleep(120)
        legacyDoc = await legacyService.open(fileAddress(legacySource))
      }
      await sleep(150)
      suite.ok('the DOCX fixture builds first', legacyDoc.status === 'ready' && legacyDoc.doc.pages >= 1, JSON.stringify({ status: legacyDoc.status, pages: legacyDoc.doc && legacyDoc.doc.pages }))
      const legacyCache = legacyDoc.cache.dir
      const docPath = join(legacyCache, 'doc.json')
      const legacy = JSON.parse(readFileSync(docPath, 'utf8'))
      delete legacy.mtimeMs
      await sleep(10)
      writeFileSync(docPath, JSON.stringify(legacy, null, 1), 'utf8')
      const reopened = await legacyService.open(fileAddress(legacySource))
      suite.ok('a legacy DOCX doc.json without mtimeMs triggers a rebuild', reopened.status === 'building', JSON.stringify({ status: reopened.status }))
      let migrated = reopened
      const deadline3 = Date.now() + 30000
      while (migrated.status !== 'ready' && Date.now() < deadline3) {
        await sleep(120)
        migrated = await legacyService.open(fileAddress(legacySource))
      }
      const migratedDoc = JSON.parse(readFileSync(docPath, 'utf8'))
      suite.ok('the rebuilt DOCX model records mtimeMs again', migrated.status === 'ready' && typeof migratedDoc.mtimeMs === 'number' && migratedDoc.pages === legacyDoc.doc.pages, JSON.stringify({ status: migrated.status, mtimeMs: migratedDoc.mtimeMs }))
      const settled = await legacyService.open(fileAddress(legacySource))
      // The build record is removed when the Python process's completion is
      // processed; doc.json is already readable a moment earlier, so give the
      // promise a tick to settle before asserting no record lingers.
      await sleep(150)
      suite.ok('the migrated DOCX cache is accepted without another rebuild', settled.status === 'ready' && legacyService.builds.size === 0, JSON.stringify({ status: settled.status, builds: legacyService.builds.size }))
    }

    suite.group('a burst of more than 24 page requests is served completely')
    const many = join(work, 'many.pdf')
    makePdf(many, 30)
    const manyService = new DocService(ctx, { pythonPath: 'python', cacheRoot: join(work, 'cache-many') })
    services.push(manyService)
    let manyDoc = await manyService.open(fileAddress(many))
    const manyDeadline = Date.now() + 40000
    while (manyDoc.status !== 'ready' && Date.now() < manyDeadline) {
      await sleep(150)
      manyDoc = await manyService.open(fileAddress(many))
    }
    suite.ok('the 30-page document builds', manyDoc.status === 'ready' && manyDoc.doc.pages === 30, JSON.stringify({ status: manyDoc.status, pages: manyDoc.doc && manyDoc.doc.pages }))
    const manyCache = manyDoc.cache.dir
    const pages = Array.from({ length: 30 }, (_, index) => index + 1)
    const images = await manyService.pageImages(manyCache, pages, 144)
    const got = pages.filter(page => images[page] !== undefined)
    suite.ok('every one of the 30 requested pages has an image', got.length === 30, `${got.length}/30, missing: ${pages.filter(page => images[page] === undefined).join(',')}`)
    suite.ok('each image file exists on disk', pages.every(page => images[page] !== undefined && existsSync(images[page].path)))
    // Single-page requests queued together beyond the batch size stay independent.
    const singles = await Promise.all(pages.map(page => manyService.pageImage(manyCache, page, 144).then(() => true, () => false)))
    suite.ok('30 simultaneous single-page requests all resolve', singles.every(Boolean), `${singles.filter(Boolean).length}/30`)
  } finally {
    // Stop persistent render servers first: they hold open handles on the cache.
    for (const item of services) { try { await item.renderPool.dispose() } catch { /* already gone */ } }
    try { rmSync(work, { recursive: true, force: true }) } catch { /* temp cleanup is best effort */ }
  }
}
