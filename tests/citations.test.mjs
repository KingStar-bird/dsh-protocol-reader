/**
 * Tests for answer-side citation verification (P0-4).
 *
 * A page citation cannot be checked; a `blockId` can. These tests pin:
 *   1. `protocol_kb` / `protocol_doc` output prints the block id it expects cited,
 *   2. `protocol_kb op "verify"` accepts real citations and rejects invented ones
 *      and page mismatches,
 *   3. the tool schemas expose the `verify` op and the `citations` argument.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

/** Wait for the KB of one document to be ready with at least `minTables` tables. */
async function waitForKb(address, before, deadlineMs = 60000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const status = await call('GET', '/api/kb/status', { address })
    const json = status.json || {}
    // `builtAt` has millisecond precision, so a rebuild always yields a new value
    // (the old check `|| tables >= 3` returned the pre-rebuild record and could
    // read the KB mid-write).
    if (json.status === 'ready' && (before === undefined || json.builtAt !== before)) return json
    await new Promise(resolve => setTimeout(resolve, 700))
  }
  return undefined
}

export async function runCitations(suite) {
  suite.group('citation verification')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'tools.js')).href)

  // ---------------------------------------------------------------- tool surface
  // The definitions only need the methods execute calls; nothing is invoked until
  // `execute`, so a small fake is enough to test the schema and the output format.
  const clauses = [{
    page: 291,
    section: 's9',
    blockId: 'p0291b012',
    text: 'An implementation shall do the thing.',
    quote: 'An implementation shall do the thing.',
  }]
  const fake = {
    kb: {
      query: async (kbId, options) => ({ kind: options.kind || 'clauses', total: 1, via: 'fts5', items: clauses }),
      verify: async (kbId, citations) => ({
        total: citations.length,
        valid: citations.filter(item => item.blockId === 'p0291b012').map(item => ({
          blockId: 'p0291b012', page: 291, kind: 'requirement', section: 's9', text: 'An implementation shall do the thing.',
        })),
        invalid: citations.filter(item => item.blockId !== 'p0291b012').map(item => ({ blockId: item.blockId, reason: 'unknown-block' })),
      }),
    },
  }
  const definitions = createToolDefinitions(fake, {})
  const kbTool = definitions.find(definition => definition.name === 'protocol_kb')
  const docTool = definitions.find(definition => definition.name === 'protocol_doc')
  suite.ok('protocol_kb exposes op verify', kbTool !== undefined && kbTool.parameters.properties.op.enum.includes('verify'), JSON.stringify(kbTool && kbTool.parameters.properties.op.enum))
  suite.ok('protocol_kb declares a citations argument', kbTool !== undefined && kbTool.parameters.properties.citations !== undefined)
  suite.ok('citations require a blockId', kbTool !== undefined && kbTool.parameters.properties.citations.items.required.includes('blockId'))

  const query = await kbTool.execute({ op: 'query', kbId: 'k', kind: 'clauses', q: 'shall' })
  const queryLine = (query.lines || [])[0] || ''
  suite.ok('a clause row prints its block id', queryLine.includes('b=p0291b012'), queryLine)
  suite.ok('a clause row still prints its page', queryLine.includes('p.291'), queryLine)

  const good = await kbTool.execute({ op: 'verify', kbId: 'k', citations: [{ blockId: 'p0291b012', page: 291 }] })
  suite.ok('a valid citation is reported OK', /OK\s+p0291b012/.test((good.lines || []).join('\n')), (good.lines || []).join(' | '))
  suite.ok('the verify summary counts both ways', /1\/1 citation\(s\) verified/.test(good.summary), good.summary)
  const bad = await kbTool.execute({ op: 'verify', kbId: 'k', citations: [{ blockId: 'p0001b999' }] })
  suite.ok('an invented block is reported BAD', /BAD\s+p0001b999: unknown-block/.test((bad.lines || []).join('\n')), (bad.lines || []).join(' | '))
  suite.ok('a missing citations array is rejected', await kbTool.execute({ op: 'verify', kbId: 'k' }).then(() => false, () => true))
  suite.ok('a missing kbId is rejected', await kbTool.execute({ op: 'verify', citations: [{ blockId: 'x' }] }).then(() => false, () => true))

  // `protocol_doc page` lines must carry the block id too, or the workflow's
  // "answer from protocol_doc, then verify" loop has nothing to verify.
  const docFake = {
    open: async () => ({
      ok: true,
      doc: { fileName: 'x.pdf', pages: 1, cache: 'C:/tmp', outline: [], stats: { words: 10 }, hasTextLayer: true },
    }),
    pageModel: async () => ({ blocks: [{ id: 'p0001b002', text: 'An implementation shall do the thing.', section: 's1' }] }),
  }
  const pageTool = createToolDefinitions(docFake, {}).find(definition => definition.name === 'protocol_doc')
  const page = await pageTool.execute({ path: 'C:/specs/x.pdf', op: 'page', page: 1 })
  suite.ok('a protocol_doc page line prints its block id', (page.lines || []).join('\n').includes('b=p0001b002'), (page.lines || []).join(' | '))
  suite.ok('a protocol_doc page line still prints its page', (page.lines || []).join('\n').includes('p.1'))

  // ------------------------------------------------------------ live end-to-end
  if (!(await hostAlive())) {
    suite.ok('live citation verification', true, 'host not running, skipped')
    return
  }
  suite.group('citation verification on the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  const before = await call('GET', '/api/kb/status', { address })
  const beforeBuiltAt = before.json && before.json.builtAt
  const started = await call('POST', '/api/kb/build', {}, { address, force: true })
  suite.ok('the sample KB rebuild starts', started.json && started.json.ok === true, JSON.stringify(started.json).slice(0, 100))
  const status = await waitForKb(address, beforeBuiltAt)
  suite.ok('the sample KB is ready with tables', status !== undefined && status.stats && status.stats.tables >= 3, JSON.stringify(status && status.stats))
  if (status === undefined) return
  const kbId = status.kbId

  // A real clause: every hit must carry a blockId, and it must verify on its page.
  const hits = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: 'shall', limit: 5 })
  const items = (hits.json && hits.json.items) || []
  suite.ok('clause hits carry a block id', items.length > 0 && items.every(item => typeof item.blockId === 'string' && item.blockId.length > 0), JSON.stringify(items.map(item => item.blockId)))
  const first = items[0]
  const verified = await call('POST', '/api/kb/verify', {}, {
    kbId,
    citations: [
      { blockId: first.blockId, page: first.page },
      { blockId: 'p0001b999' },
      { blockId: first.blockId, page: first.page === 1 ? 2 : 1 },
      { blockId: '' },
    ],
  })
  const result = verified.json || {}
  suite.ok('a real citation verifies', result.ok === true && result.valid.length === 1 && result.valid[0].blockId === first.blockId, JSON.stringify(result.valid))
  suite.ok('the verified citation carries its text', result.valid[0] !== undefined && String(result.valid[0].text).length > 0)
  const reasons = (result.invalid || []).map(item => item.reason)
  suite.ok('an invented block is invalid', reasons.includes('unknown-block'), reasons.join(','))
  suite.ok('a wrong page is a page mismatch', reasons.includes('page-mismatch'), reasons.join(','))
  suite.ok('an empty block id is invalid', reasons.includes('missing-block-id'), reasons.join(','))
  suite.ok('the summary counts valid and total', result.total === 4 && result.valid.length === 1 && result.invalid.length === 3, `${result.valid && result.valid.length}/${result.total}`)

  // A block that is not a clause (e.g. a heading or ordinary paragraph) is still
  // verifiable through its page model, not rejected as unknown.
  const model = await call('GET', '/api/model', { address: address, pages: 1 })
  const blocks = (model.json && model.json.pages && model.json.pages[0] && model.json.pages[0].blocks) || []
  const nonClause = blocks.find(block => block && typeof block.id === 'string')
  if (nonClause !== undefined) {
    const other = await call('POST', '/api/kb/verify', {}, { kbId, citations: [{ blockId: nonClause.id, page: 1 }] })
    const otherResult = other.json || {}
    suite.ok('a non-clause block on its page verifies too', otherResult.valid !== undefined && otherResult.valid.length === 1 && otherResult.valid[0].blockId === nonClause.id, JSON.stringify(otherResult))
  } else {
    suite.ok('a non-clause block on its page verifies too', true, 'no blocks on page 1')
  }

  // Figure/table rows carry block ids as well.
  const figures = await call('GET', '/api/kb/query', { kbId, kind: 'figures', limit: 5 })
  const figureItems = (figures.json && figures.json.items) || []
  suite.ok('figure rows carry a block id', figureItems.length > 0 && figureItems.every(item => typeof item.blockId === 'string' && item.blockId.length > 0), JSON.stringify(figureItems.map(item => item.blockId)))
  if (figureItems[0] !== undefined) {
    const checked = await call('POST', '/api/kb/verify', {}, { kbId, citations: [{ blockId: figureItems[0].blockId, page: figureItems[0].page }] })
    suite.ok('a figure citation verifies as a figure', checked.json && checked.json.valid && checked.json.valid.length === 1 && checked.json.valid[0].kind === 'figure', JSON.stringify(checked.json && checked.json.valid))
  }
}
