/**
 * End-to-end tests against a running Host.
 *
 * Everything here goes through the same HTTP routes the Client uses, so a passing
 * run means the reader would work. When the Host is not running the suite skips
 * instead of failing: `npm test` must be runnable on a machine that only has the
 * sources checked out.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { pathToFileURL } from 'node:url'

import { addressOf, call, EMBEDDED_HOST, hostAlive, ROOT } from './harness.mjs'

// The heading matcher lives in the client; test it through its real implementation.
const { headingOffset } = await import(pathToFileURL(join(ROOT, 'src/client/utils.js')).href)

const FIXTURE_PDF = addressOf('samples/test-protocol.pdf')
const FIXTURE_DOCX = addressOf('samples/test-protocol.docx')

/** Whether every cross-reference page is either unknown or a real page number. */
function refsAreAnchored(refs) {
  return refs.every((ref) => ref.page === null || (Number.isInteger(ref.page) && ref.page > 0))
}

/** Core liveness and document-model endpoints. */
async function testCore(suite) {
  suite.group('core')
  const ping = await call('GET', '/api/ping')
  suite.ok('ping', ping.json && ping.json.ok === true, `v${ping.json && ping.json.version}`)

  const probe = await call('GET', '/api/probe')
  suite.ok('probe', probe.json && probe.json.ok === true, `python=${probe.json && probe.json.python}`)

  const missing = await call('GET', '/api/definitely-not-a-route')
  suite.ok('unknown route is 404', missing.status === 404)
}

/** Document model, page rendering and search for both formats. */
async function testDocuments(suite) {
  suite.group('document model')
  const doc = await call('GET', '/api/doc', { address: FIXTURE_PDF })
  const pages = doc.json && doc.json.doc ? doc.json.doc.pages : 0
  suite.ok('PDF opens', doc.json && doc.json.status === 'ready' && pages > 0, `${pages} pages in ${doc.ms}ms`)

  const model = await call('GET', '/api/model', { address: FIXTURE_PDF, pages: 9 })
  const page = model.json && model.json.pages ? model.json.pages[0] : undefined
  suite.ok('page model', page !== undefined && page.words.length > 0)
  if (page !== undefined) {
    suite.ok('word boxes are normalized', page.words.every((word) => word.b.every((value) => value >= 0 && value <= 1)))
    suite.ok('page model has blocks', page.blocks.length > 0, `${page.words.length} words, ${page.blocks.length} blocks`)
  }

  const image = await call('GET', '/api/page', { address: FIXTURE_PDF, p: 1, dpi: 144 })
  suite.ok('page image', image.status === 200 && image.bytes > 10000, `${image.bytes} bytes, ${image.ms}ms`)

  // Section jumps scroll to the heading line, which needs the outline title to be
  // locatable in the page's own words. Assert the invariant that actually matters:
  // whenever the heading's text is present on its page, it must be found. A
  // bookmark whose wording is not on the page (the fixture has synthetic
  // `Chapter N: …` entries) is allowed to fall back to the page top.
  suite.group('heading anchoring')
  const outline = (doc.json && doc.json.doc && doc.json.doc.outline) || []
  const candidates = outline.filter(row => Number.isFinite(row.page) && row.page > 0 && Number.isFinite(row.level))
  suite.ok('document exposes an outline', candidates.length > 0, `${candidates.length} rows`)

  const normalize = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  let present = 0
  let anchored = 0
  let absent = 0
  for (const row of candidates) {
    const reply = await call('GET', '/api/model', { address: FIXTURE_PDF, pages: row.page })
    const words = reply.json && reply.json.pages && reply.json.pages[0] ? reply.json.pages[0].words : []
    const pageText = normalize(words.map(word => word.t).join(' '))
    // Compare on the heading's leading words; outline titles often carry a suffix
    // that the typeset line truncates.
    const probe = normalize(row.title).split(' ').slice(0, 3).join(' ')
    if (probe === '' || !pageText.includes(probe)) {
      absent += 1
      continue
    }
    present += 1
    if (headingOffset(words, row.title) !== undefined) anchored += 1
  }
  suite.ok('every heading that is on its page is locatable', present > 0 && anchored === present, `${anchored}/${present} located, ${absent} not on their page`)

  // The thumbnail strip depends on a small dpi bucket existing; without it the
  // request would silently snap to 110 dpi and a 2000-page strip would cost ~400 MB.
  const thumb = await call('GET', '/api/page', { address: FIXTURE_PDF, p: 2, dpi: 26 })
  suite.ok('thumbnail image is small', thumb.status === 200 && thumb.bytes > 2000 && thumb.bytes < 60000, `${thumb.bytes} bytes, ${thumb.ms}ms`)
  suite.ok('thumbnail is much smaller than a page render', thumb.bytes < image.bytes, `${thumb.bytes} < ${image.bytes}`)

  const search = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'shall not', limit: 10 })
  const hits = search.json && search.json.hits ? search.json.hits.length : 0
  suite.ok('search', search.json && search.json.ok === true && hits > 0, `${hits} hits in ${search.ms}ms`)

  suite.group('search modes')
  const plain = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'shall' })
  const first = plain.json && plain.json.hits ? plain.json.hits[0] : undefined
  suite.ok('plain search returns hits', first !== undefined, `${plain.json && plain.json.total} hits`)

  // The whole design rests on this: the Host's offset must address the same text
  // the Client rebuilds from the page model, or highlights land on the wrong words.
  if (first !== undefined) {
    const model = await call('GET', '/api/model', { address: FIXTURE_PDF, pages: first.page })
    const page = model.json && model.json.pages ? model.json.pages[0] : undefined
    const pageText = page === undefined ? '' : page.words.map((word) => word.t).join(' ')
    const slice = pageText.slice(first.start, first.end)
    suite.ok('hit offsets address the page text', slice.toLowerCase() === String(first.text).toLowerCase(), `"${slice}" at ${first.start}`)
  }

  const insensitive = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'SHALL' })
  const sensitive = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'SHALL', case: 1 })
  suite.ok('case-insensitive matches', insensitive.json && insensitive.json.total > 0, `${insensitive.json && insensitive.json.total} hits`)
  suite.ok('case-sensitive filters', sensitive.json && sensitive.json.total < (insensitive.json ? insensitive.json.total : 0), `${sensitive.json && sensitive.json.total} hits`)

  const regex = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'C\\d+-\\d+', regex: 1 })
  suite.ok('regex search', regex.json && regex.json.total > 0, `${regex.json && regex.json.total} hits, first "${regex.json && regex.json.hits[0] && regex.json.hits[0].text}"`)

  const partial = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'hall' })
  const whole = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'hall', word: 1 })
  suite.ok('partial search finds a substring', partial.json && partial.json.total > 0, `${partial.json && partial.json.total} hits for "hall"`)
  suite.ok('whole-word search rejects it', whole.json && whole.json.total === 0, `${whole.json && whole.json.total} hits`)

  const wholeId = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'C9-26', word: 1 })
  suite.ok('whole-word keeps identifiers with punctuation', wholeId.json && wholeId.json.total > 0, `${wholeId.json && wholeId.json.total} hits for "C9-26"`)

  const bad = await call('GET', '/api/search', { address: FIXTURE_PDF, q: 'C9-(', regex: 1 })
  suite.ok('invalid regex is reported', bad.json && bad.json.error === 'bad-regex', String(bad.json && bad.json.message).slice(0, 50))

  // A DOCX whose cache predates `mtimeMs` is rebuilt once on first open, so the
  // first request can legitimately answer `building`. Poll briefly instead of
  // requiring the fixture cache to be warm.
  let docx = await call('GET', '/api/doc', { address: FIXTURE_DOCX })
  for (let attempt = 0; attempt < 60 && docx.json && docx.json.status === 'building'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 200))
    docx = await call('GET', '/api/doc', { address: FIXTURE_DOCX })
  }
  const docxPages = docx.json && docx.json.doc ? docx.json.doc.pages : 0
  suite.ok('DOCX opens', docx.json && docx.json.status === 'ready' && docxPages > 0, `${docxPages} pages (${docx.json && docx.json.status})`)
}

/** Translation and explanation services. */
async function testLanguage(suite) {
  suite.group('translation')
  if (EMBEDDED_HOST) {
    // The embedded test Host has no LLM service. Translation and explanation are
    // covered by `translation-memory.test.mjs` (with a fake LLM) and by the real
    // Host when one is reachable; against the embedded Host these are skips, not
    // failures.
    suite.skip('selection translate (client shape)', 'embedded test Host has no LLM service')
    suite.skip('selection translate without a document still works', 'embedded test Host has no LLM service')
    suite.skip('block translations', 'embedded test Host has no LLM service')
    suite.group('explanations')
    suite.skip('explain', 'embedded test Host has no LLM service')
    return
  }
  // Exactly what the reader sends when the user selects a passage: no query
  // string, address in the body. A test that adds more than the Client does can
  // pass while the real thing is broken.
  const selection = await call('POST', '/api/translate/text', {}, {
    address: FIXTURE_PDF,
    text: 'The responder shall not report a completion.',
    lang: 'zh',
  })
  const zh = selection.json && selection.json.text ? String(selection.json.text) : ''
  suite.ok('selection translate (client shape)', selection.json && selection.json.ok === true && zh.length > 4, `${selection.ms}ms`)

  const bare = await call('POST', '/api/translate/text', {}, {
    text: 'The responder shall not report a completion.',
    lang: 'zh',
  })
  suite.ok('selection translate without a document still works', bare.json && bare.json.ok === true)

  const blocks = await call('GET', '/api/translate/blocks', { address: FIXTURE_PDF, lang: 'zh', from: 9, to: 9 })
  suite.ok('block translations', blocks.json && blocks.json.ok === true)

  suite.group('explanations')
  const explain = await call('POST', '/api/lite/explain', {}, {
    address: FIXTURE_PDF,
    page: 9,
    document: 'test-protocol.pdf',
    text: 'C9-26: A responder shall not report a completion for a request before all preceding requests on the same queue pair have been processed.',
  })
  const explanation = explain.json && explain.json.explanation
  suite.ok('explain', explain.json && explain.json.ok === true && explanation !== undefined)
  if (explanation === undefined) return
  suite.ok('explain keeps obligation strength', /^shall/.test(String(explanation.obligation.verb)), String(explanation.obligation.verb))
  suite.ok('explain anchors cross references', refsAreAnchored(explanation.crossRefs), `${explanation.crossRefs.length} refs`)
}

/** Annotation create / comment / delete round trip. */
async function testAnnotations(suite) {
  suite.group('annotations')
  const created = await call('POST', '/api/lite/annotations', {}, {
    address: FIXTURE_PDF,
    action: 'create',
    page: 9,
    quote: { exact: 'test suite probe', prefix: '', suffix: '' },
    position: { startWord: 0, endWord: 1 },
    rects: [[0.1, 0.4, 0.9, 0.42]],
    color: 'yellow',
    comment: '',
  })
  const id = created.json && created.json.annotation ? created.json.annotation.id : undefined
  suite.ok('create', created.json && created.json.ok === true && typeof id === 'string')

  if (typeof id === 'string') {
    const commented = await call('POST', '/api/lite/annotations', {}, { address: FIXTURE_PDF, action: 'comment', id, comment: 'suite' })
    suite.ok('comment', commented.json && commented.json.ok === true)
    const deleted = await call('POST', '/api/lite/annotations', {}, { address: FIXTURE_PDF, action: 'delete', id })
    suite.ok('delete', deleted.json && deleted.json.ok === true)
  }

  const notes = await call('GET', '/api/annotations', { address: FIXTURE_PDF })
  suite.ok('list', notes.json && notes.json.ok === true && Array.isArray(notes.json.items))
}

/** Knowledge-base registry and query endpoints. */
async function testKnowledgeBase(suite) {
  suite.group('knowledge base')
  const list = await call('GET', '/api/kb/list')
  const bases = list.json && list.json.items ? list.json.items : []
  suite.ok('list', list.json && list.json.ok === true, `${bases.length} bases`)
  if (bases.length === 0) return

  const target = bases[0]
  const query = await call('GET', '/api/kb/query', { kbId: target.kbId, kind: 'sections', limit: 3 })
  const sections = query.json && query.json.items ? query.json.items.length : 0
  suite.ok('query sections', query.json && query.json.ok === true && sections > 0, `${sections} rows`)

  const info = await call('GET', '/api/kb/info', { kbId: target.kbId })
  const present = info.json && info.json.artifacts ? info.json.artifacts.present.length : 0
  suite.ok('info', info.json && info.json.ok === true && present > 0, `${present} artifacts`)

  const status = await call('GET', '/api/kb/status', { address: FIXTURE_PDF })
  suite.ok('status answers', status.json && status.json.ok === true, `status=${status.json && status.json.status}`)
}

/** Term base read, merge and remove. */
async function testTerms(suite) {
  suite.group('terminology base')
  const terms = await call('GET', '/api/terms', { address: FIXTURE_PDF })
  const entries = terms.json && terms.json.entries ? terms.json.entries : []
  suite.ok('load', terms.json && terms.json.ok === true && Array.isArray(entries), `${entries.length} entries`)

  const stats = terms.json && terms.json.stats
  suite.ok('stats expose pending count', stats !== undefined && typeof stats.pending === 'number')

  const merged = await call('POST', '/api/terms', {}, {
    address: FIXTURE_PDF,
    action: 'merge',
    entries: [{ en: '__suite_probe__', zh: '测试探针', status: 'candidate', source: 'manual' }],
  })
  suite.ok('merge', merged.json && merged.json.ok === true)

  const removed = await call('POST', '/api/terms', {}, { address: FIXTURE_PDF, action: 'remove', en: '__suite_probe__' })
  suite.ok('remove', removed.json && removed.json.ok === true)

  // Bulk confirm: the flow the panel offers. Two probe rows go in as candidates,
  // one with a name and one without, so the check proves it confirms only rows
  // that actually have something to confirm.
  await call('POST', '/api/terms', {}, {
    address: FIXTURE_PDF,
    action: 'merge',
    entries: [
      { en: '__suite_bulk_a__', zh: '批量甲', status: 'candidate', source: 'manual' },
      { en: '__suite_bulk_b__', zh: '', status: 'candidate', source: 'manual' },
    ],
  })
  const bulk = await call('POST', '/api/terms', {}, { address: FIXTURE_PDF, action: 'confirm' })
  suite.ok('bulk confirm reports a count', bulk.json && bulk.json.ok === true && typeof bulk.json.confirmed === 'number', `confirmed ${bulk.json && bulk.json.confirmed}`)
  const afterBulk = bulk.json && bulk.json.entries ? bulk.json.entries : []
  const named = afterBulk.find(entry => entry.en === '__suite_bulk_a__')
  const unnamed = afterBulk.find(entry => entry.en === '__suite_bulk_b__')
  suite.ok('a named candidate becomes confirmed', named !== undefined && named.status === 'confirmed', named && named.status)
  suite.ok('a nameless row is left alone', unnamed !== undefined && unnamed.status !== 'confirmed', unnamed && unnamed.status)

  const second = await call('POST', '/api/terms', {}, { address: FIXTURE_PDF, action: 'confirm' })
  suite.ok('bulk confirm is idempotent', second.json && second.json.confirmed === 0, `confirmed ${second.json && second.json.confirmed}`)

  await call('POST', '/api/terms', {}, { address: FIXTURE_PDF, action: 'remove', en: '__suite_bulk_a__' })
  await call('POST', '/api/terms', {}, { address: FIXTURE_PDF, action: 'remove', en: '__suite_bulk_b__' })

  // Saving must not let the row count shrink on reload: the parser dedupes
  // case-insensitively, so `save` has to do it first.
  const { dedupeEntries, parseTerms, formatTerms } = await import(pathToFileURL(join(ROOT, 'src/host/terms.js')).href)
  const deduped = dedupeEntries([
    { en: 'AM', zh: '', status: 'candidate', source: 'kb', page: 2 },
    { en: 'am', zh: '原子操作', status: 'confirmed', source: 'manual', page: 2 },
    { en: 'BTH', zh: '基础传输头', status: 'confirmed', source: 'kb' },
  ])
  suite.ok('case duplicates collapse to one row', deduped.length === 2, `${deduped.length} rows`)
  const mergedRow = deduped.find(entry => entry.en.toLowerCase() === 'am')
  suite.ok('the merge keeps the name and the confirmation', mergedRow !== undefined && mergedRow.zh === '原子操作' && mergedRow.status === 'confirmed', JSON.stringify(mergedRow))
  suite.ok('save/parse agree on the count', parseTerms(formatTerms(deduped)).length === deduped.length)
}

/** The agent-facing tool surface must match the HTTP surface. */
async function testToolDefinitions(suite) {
  suite.group('agent tools')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src/host/tools.js')).href)
  // The definitions only need a service with the methods they call; nothing runs
  // until `execute`, so an empty object is enough to inspect the schemas.
  const definitions = createToolDefinitions({}, {})
  const names = definitions.map(definition => definition.name)
  suite.ok('protocol_terms is registered', names.includes('protocol_terms'), names.join(', '))
  const terms = definitions.find(definition => definition.name === 'protocol_terms')
  suite.ok('every tool declares a description', definitions.every(definition => typeof definition.description === 'string' && definition.description.length > 40))
  suite.ok('every tool declares a JSON schema', definitions.every(definition => definition.parameters && definition.parameters.type === 'object'))
  if (terms !== undefined) {
    const ops = terms.parameters.properties.op.enum
    suite.ok('term ops cover the full workflow', ['list', 'lookup', 'add', 'generate', 'confirm'].every(op => ops.includes(op)), ops.join(', '))
    suite.ok('term tool requires a document path', terms.parameters.required.includes('path'))
    suite.ok('term tool renders text output', typeof terms.output.render === 'function')
  }
}

/** Routes that exist purely for the browser fallback renderer. */
async function testBrowserRenderer(suite) {
  suite.group('browser renderer plumbing')
  const raw = await call('GET', '/api/raw', { address: FIXTURE_PDF })
  suite.ok('raw bytes', raw.status === 200 && raw.bytes > 20000, `${raw.bytes} bytes`)

  const chunk = await call('GET', '/api/chunk')
  suite.ok('pdf.js chunk served', chunk.status === 200 && chunk.bytes > 1_000_000, `${chunk.bytes} bytes`)

  const chunkText = readFileSync(join(ROOT, 'client.pdfjs.js'), 'utf8')
  suite.ok('chunk publishes its global', chunkText.includes('__PROTOCOL_READER_PDFJS__'))

  const cmap = await call('GET', '/api/static/cmaps/UniJIS-UCS2-H.bcmap')
  suite.ok('cMap asset', cmap.status === 200 && cmap.bytes > 1000, `${cmap.bytes} bytes`)

  const traversal = await call('GET', '/api/static/../client.pdfjs.js')
  suite.ok('asset path traversal refused', traversal.status !== 200, `status ${traversal.status}`)
}

/** Run the API suite. */
export async function runApi(suite) {
  if (!(await hostAlive())) {
    suite.skip('Host API', 'Host is not running (start DSH, or set PROTOCOL_READER_HOST)')
    return
  }
  await testCore(suite)
  await testDocuments(suite)
  await testLanguage(suite)
  await testAnnotations(suite)
  await testKnowledgeBase(suite)
  await testTerms(suite)
  await testToolDefinitions(suite)
  await testBrowserRenderer(suite)
}
