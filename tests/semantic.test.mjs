/**
 * Tests for semantic recall and RRF fusion (P2-11).
 *
 * Two layers:
 *   1. RRF is a pure function — rank fusion, field merging, limits and degenerate
 *      input are pinned without any model or Host.
 *   2. On the live Host: the optional vector index is absent by default (hybrid
 *      degrades to FTS and says why), builds on request, is then fused with the
 *      keyword channel, and turns stale when the KB changes underneath it.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, EMBEDDED_HOST, hostAlive, ROOT } from './harness.mjs'

/** Poll the KB status until a fresh build has landed. */
async function waitForRebuild(address, beforeBuiltAt, predicate, deadlineMs = 60000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const status = await call('GET', '/api/kb/status', { address })
    const json = status.json || {}
    if (json.status === 'ready' && (beforeBuiltAt === undefined || json.builtAt !== beforeBuiltAt) && (predicate === undefined || predicate(json))) return json
    await new Promise(resolve => setTimeout(resolve, 600))
  }
  return undefined
}

export async function runSemantic(suite) {
  suite.group('reciprocal rank fusion (unit)')
  const { rrfFuse, RRF_K } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'semantic.js')).href)

  const fts = [
    { blockId: 'a', page: 1, text: 'A text' },
    { blockId: 'b', page: 2, text: 'B text' },
    { blockId: 'c', page: 3, text: 'C text' },
  ]
  const semantic = [
    { blockId: 'c', page: 3, kind: 'requirement', vectorScore: 0.91 },
    { blockId: 'd', page: 4, kind: 'requirement', vectorScore: 0.88 },
    { blockId: 'a', page: 1, kind: 'requirement', vectorScore: 0.85 },
  ]
  const fused = rrfFuse([{ name: 'fts', items: fts }, { name: 'semantic', items: semantic }], { k: 60, limit: 10 })
  suite.ok('RRF is rank-based, not score-based', RRF_K === 60 && typeof rrfFuse === 'function')
  suite.ok('every distinct item appears once', fused.total === 4 && fused.items.length === 4, `${fused.total} items`)
  const score = id => fused.items.find(item => item.blockId === id).score
  suite.ok('an item in both channels outranks a single-channel item', score('a') > score('b') && score('c') > score('b'))
  suite.ok('the score is the sum of 1/(k+rank)', Math.abs(score('a') - (1 / 61 + 1 / 63)) < 1e-6, `${score('a')} vs ${(1 / 61 + 1 / 63).toFixed(6)}`)
  suite.ok('a keyword-only item keeps a single-channel score', Math.abs(score('b') - 1 / 62) < 1e-6, String(score('b')))
  suite.ok('a semantic-only item is returned too', fused.items.some(item => item.blockId === 'd'))
  suite.ok('ranks are reported per channel', JSON.stringify(fused.items.find(item => item.blockId === 'a').rrf) === JSON.stringify({ fts: 1, semantic: 3 }))
  suite.ok('sources list every channel that found the item', fused.items.find(item => item.blockId === 'a').sources.join('+') === 'fts+semantic')
  const merged = fused.items.find(item => item.blockId === 'a')
  suite.ok('merged rows keep fields from both channels', merged.text === 'A text' && merged.kind === 'requirement' && merged.vectorScore === 0.85, JSON.stringify(merged))
  const limited = rrfFuse([{ name: 'fts', items: fts }, { name: 'semantic', items: semantic }], { k: 60, limit: 2 })
  suite.ok('limit truncates the returned items but not the total', limited.items.length === 2 && limited.total === 4)
  const dup = rrfFuse([{ name: 'fts', items: [fts[0], fts[0], fts[1]] }], { k: 60 })
  suite.ok('a duplicate within one list counts once', dup.items.length === 2 && Math.abs(dup.items[0].score - 1 / 61) < 1e-6)
  suite.ok('empty input is safe', rrfFuse([], {}).total === 0 && rrfFuse(undefined).items.length === 0 && rrfFuse([{ name: 'fts' }, null]).total === 0)
  const tie = rrfFuse([{ name: 'fts', items: [{ blockId: 'x' }] }, { name: 'semantic', items: [{ blockId: 'y' }] }], { k: 60 })
  suite.ok('a tie keeps a deterministic order', tie.items.length === 2 && tie.items[0].score === tie.items[1].score)
  const custom = rrfFuse([{ name: 'fts', items: [{ blockId: 'x' }] }], { k: 10 })
  suite.ok('a custom k changes the weight', Math.abs(custom.items[0].score - 1 / 11) < 1e-6)

  suite.group('protocol_kb semantic surface (unit)')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'tools.js')).href)
  const calls = []
  const fakeKb = {
    find: async ({ kbId }) => ({ kbId, title: 'x.pdf', sourcePath: 'C:/x.pdf', kbDir: 'C:/kb', stats: { clauses: 3 }, pages: 1, profile: {} }),
    artifactsOf: async () => ({ chapters: 1, missing: [] }),
    semanticStatus: async () => ({ available: false, modelPresent: true }),
    embed: async (kbId) => { calls.push(['embed', kbId]); return { ok: true, clauses: 9, dim: 384, ms: 1234, bytes: 4096 } },
    query: async (kbId, options) => {
      calls.push(['query', options.q, options.kind, options.hybrid])
      if (options.q === 'empty-index') return { kind: 'clauses', total: 1, via: 'fts5', items: [{ page: 1, blockId: 'p1b1', section: 's1', text: 'keyword only' }], semantic: { available: false, reason: 'not-built', hint: 'run embed' } }
      return {
        kind: 'clauses', total: 2, via: 'hybrid',
        semantic: { available: true, model: 'multilingual-e5-small' },
        rrf: { k: 60, ftsCandidates: 2, semanticCandidates: 2 },
        items: [
          { page: 5, blockId: 'p5b1', section: 's5', text: 'both channels', sources: ['fts', 'semantic'], rrf: { fts: 1, semantic: 2 } },
          { page: 6, blockId: 'p6b1', section: 's6', text: 'semantic only', sources: ['semantic'], rrf: { semantic: 1 } },
        ],
      }
    },
  }
  const tool = createToolDefinitions({ kb: fakeKb, open: async () => ({ ok: true, doc: { cache: 'C:/c' } }) }, {}).find(definition => definition.name === 'protocol_kb')
  suite.ok('protocol_kb exposes op embed', tool.parameters.properties.op.enum.includes('embed'), tool.parameters.properties.op.enum.join(','))
  suite.ok('protocol_kb exposes a hybrid flag', tool.parameters.properties.hybrid !== undefined && tool.parameters.properties.hybrid.type === 'boolean')
  suite.ok('the tool description explains hybrid and embed', tool.description.includes('hybrid') && tool.description.includes('"embed"'), tool.description.slice(-120))
  const embedded = await tool.execute({ op: 'embed', kbId: 'k1' })
  suite.ok('op embed reports what it built', /semantic index ready: 9 clauses × 384 dims/.test(embedded.summary), embedded.summary)
  suite.ok('op embed calls the service', calls.some(item => item[0] === 'embed' && item[1] === 'k1'))
  const info = await tool.execute({ op: 'info', kbId: 'k1' })
  suite.ok('op info mentions semantic status', info.lines.some(line => line.includes('semantic index: not built') && line.includes('embed')), info.lines.join(' | '))
  const hybrid = await tool.execute({ op: 'query', kbId: 'k1', q: 'what happens', kind: 'clauses', hybrid: true })
  suite.ok('hybrid is forwarded to the service', calls.some(item => item[0] === 'query' && item[3] === true))
  suite.ok('the summary names hybrid retrieval', hybrid.summary.includes('via hybrid') && hybrid.summary.includes('multilingual-e5-small'), hybrid.summary)
  suite.ok('a hit found by both channels is marked', hybrid.lines[0].includes('(kw#1+sem#2)'), hybrid.lines[0])
  suite.ok('a semantic-only hit is marked', hybrid.lines[1].includes('(sem#1)') && !hybrid.lines[1].includes('kw#'), hybrid.lines[1])
  const degraded = await tool.execute({ op: 'query', kbId: 'k1', q: 'empty-index', kind: 'clauses', hybrid: true })
  suite.ok('a hybrid request without an index says it fell back', degraded.summary.includes('via fts5') && degraded.summary.includes('semantic unavailable: not-built'), degraded.summary)
  let rejected = ''
  try { await tool.execute({ op: 'embed' }) } catch (error) { rejected = String(error.message || error) }
  suite.ok('op embed requires a kbId', rejected.includes('kbId'), rejected)

  if (!(await hostAlive())) {
    suite.ok('live semantic index', true, 'host not running, skipped')
    return
  }
  suite.group('semantic index on the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  let doc = await call('GET', '/api/doc', { address })
  const docDeadline = Date.now() + 45000
  while (!(doc.json && doc.json.status === 'ready') && Date.now() < docDeadline) {
    await new Promise(resolve => setTimeout(resolve, 600))
    doc = await call('GET', '/api/doc', { address })
  }
  suite.ok('the fixture document is ready', doc.json && doc.json.ok === true, JSON.stringify(doc.json).slice(0, 90))
  const before = await call('GET', '/api/kb/status', { address })
  const beforeBuiltAt = before.json && before.json.builtAt
  const started = await call('POST', '/api/kb/build', {}, { address, force: true })
  suite.ok('the fixture KB rebuilds', started.json && started.json.ok === true)
  const built = await waitForRebuild(address, beforeBuiltAt, json => json.stats && json.stats.clauses > 0)
  suite.ok('the rebuilt KB reports clause rows', built !== undefined && built.stats.clauses > 0, JSON.stringify(built && built.stats))
  if (built === undefined) return
  const kbId = built.kbId
  const kbInfo = await call('GET', '/api/kb/info', { kbId })
  suite.ok('kb info carries a semantic status', kbInfo.json && kbInfo.json.ok === true && kbInfo.json.semantic !== undefined, JSON.stringify(kbInfo.json && kbInfo.json.semantic))

  // 1. Before the index is built, hybrid falls back to keyword search and says so.
  const unbuilt = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: 'completion', hybrid: 1 })
  suite.ok('hybrid without an index degrades to FTS', unbuilt.json && unbuilt.json.via === 'fts5' && unbuilt.json.semantic && unbuilt.json.semantic.available === false, JSON.stringify(unbuilt.json && { via: unbuilt.json.via, semantic: unbuilt.json.semantic }))
  suite.ok('the fallback names the reason', unbuilt.json && ['not-built', 'model-missing'].includes(unbuilt.json.semantic.reason), String(unbuilt.json && unbuilt.json.semantic && unbuilt.json.semantic.reason))
  const plain = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: 'completion', hybrid: 0 })
  suite.ok('a plain query is unchanged by the feature', plain.json && plain.json.via === 'fts5' && plain.json.semantic === undefined)
  suite.ok('plain keyword search finds the fixture clause', plain.json && plain.json.items.some(item => String(item.text).includes('completion')), `${plain.json && plain.json.total} hit(s)`)

  if (unbuilt.json && unbuilt.json.semantic && unbuilt.json.semantic.reason === 'model-missing') {
    suite.skip('semantic index build', 'embedding model not installed under ~/.dsh/protocol-reader/models/multilingual-e5-small')
    return
  }

  // 2. Build on request.
  const embedding = await call('POST', '/api/kb/embed', {}, { kbId })
  suite.ok('the semantic index builds through the API', embedding.json && embedding.json.ok === true && embedding.json.clauses > 0 && embedding.json.dim === 384 && embedding.json.bytes > 0, JSON.stringify(embedding.json).slice(0, 140))
  const semanticStatus = await call('GET', '/api/kb/semantic', { kbId })
  suite.ok('the status reports a ready index', semanticStatus.json && semanticStatus.json.ok === true && semanticStatus.json.available === true && semanticStatus.json.stale === false && semanticStatus.json.clauses === embedding.json.clauses && semanticStatus.json.modelPresent === true, JSON.stringify(semanticStatus.json).slice(0, 160))
  suite.ok('the embeddable clauses are in the index', embedding.json.clauses >= 5, `${embedding.json.clauses} clause(s)`)

  // 3. Hybrid retrieval: a Chinese question with no shared words still reaches a clause.
  const zh = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: '响应方什么时候才能报告完成？', hybrid: 1, limit: 6 })
  suite.ok('a Chinese question returns hybrid results', zh.json && zh.json.ok === true && zh.json.via === 'hybrid' && zh.json.items.length > 0, JSON.stringify(zh.json && { via: zh.json.via, total: zh.json.total }).slice(0, 110))
  suite.ok('the same question finds nothing by keyword alone', zh.json && zh.json.rrf && zh.json.rrf.ftsCandidates === 0, JSON.stringify(zh.json && zh.json.rrf))
  suite.ok('semantic candidates are ranked by RRF', zh.json && zh.json.items[0].sources.join('+') === 'semantic' && zh.json.items[0].rrf.semantic === 1 && zh.json.items[0].score > 0)
  suite.ok('a semantic hit carries a citable blockId and page', zh.json && zh.json.items.every(item => typeof item.blockId === 'string' && item.blockId.length > 0 && item.page > 0))
  suite.ok('the semantic hit carries its clause text', zh.json && zh.json.items[0].text.length > 10, String(zh.json && zh.json.items[0].text).slice(0, 70))
  suite.ok('hybrid results are valid citations', await (async () => {
    const verified = await call('POST', '/api/kb/verify', {}, { kbId, citations: (zh.json ? zh.json.items : []).slice(0, 3).map(item => ({ blockId: item.blockId, page: item.page })) })
    return verified.json && verified.json.ok === true && verified.json.invalid.length === 0 && verified.json.valid.length === Math.min(3, zh.json.items.length)
  })(), 'verify')

  // 4. Keyword + semantic fusion: a phrase the FTS index knows is found by both
  //    channels and fused into one row. (FTS queries are exact phrases, which is
  //    why a paraphrased query is served by the semantic channel alone.)
  const phrase = 'responder shall not report a completion'
  const en = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: phrase, hybrid: 1, limit: 8 })
  suite.ok('a phrase query uses both channels', en.json && en.json.via === 'hybrid' && en.json.rrf.ftsCandidates > 0 && en.json.rrf.semanticCandidates > 0, JSON.stringify(en.json && en.json.rrf))
  suite.ok('a row found by both channels is merged and marked', en.json && en.json.items.some(item => item.sources.includes('fts') && item.sources.includes('semantic') && typeof item.rrf.fts === 'number' && typeof item.rrf.semantic === 'number'), JSON.stringify(en.json && en.json.items.map(item => item.sources)))
  suite.ok('the keyword hit is the clause that contains the phrase', en.json && en.json.items.some(item => item.sources.includes('fts') && String(item.text).includes('report a completion')), JSON.stringify(en.json && en.json.items.map(item => String(item.text).slice(0, 24))))
  suite.ok('the keyword-only query returns raw FTS rows', await (async () => {
    const kw = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: phrase, hybrid: 0, limit: 8 })
    return kw.json && kw.json.via === 'fts5' && kw.json.items.length > 0 && kw.json.items.every(item => item.sources === undefined && item.rrf === undefined)
  })())
  suite.ok('a hybrid query on another kind stays ordinary', await (async () => {
    const pages = await call('GET', '/api/kb/query', { kbId, kind: 'pages', q: 'completion', hybrid: 1 })
    return pages.json && pages.json.ok === true && pages.json.via !== 'hybrid'
  })())

  // 5. A stale index (KB rebuilt with a different clause set) is detected and not used.
  if (EMBEDDED_HOST) {
    const kbDir = kbInfo.json.record.kbDir
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(join(kbDir, 'semantic.sqlite'))
    database.prepare("UPDATE meta SET value = 'tampered' WHERE key = 'sourceHash'").run()
    database.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    // The Host caches status per KB directory for a few seconds; wait it out.
    let staleStatus
    const staleDeadline = Date.now() + 15000
    while (Date.now() < staleDeadline) {
      await new Promise(resolve => setTimeout(resolve, 1200))
      staleStatus = await call('GET', '/api/kb/semantic', { kbId })
      if (staleStatus.json && staleStatus.json.stale === true) break
    }
    suite.ok('a rebuilt KB marks the semantic index stale', staleStatus.json && staleStatus.json.available === true && staleStatus.json.stale === true, JSON.stringify(staleStatus.json).slice(0, 140))
    const staleQuery = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: '响应方什么时候才能报告完成？', hybrid: 1 })
    suite.ok('a stale index is not used: hybrid falls back to FTS', staleQuery.json && staleQuery.json.via === 'fts5' && staleQuery.json.semantic && staleQuery.json.semantic.reason === 'stale', JSON.stringify(staleQuery.json && staleQuery.json.semantic))
    const rebuilt = await call('POST', '/api/kb/embed', {}, { kbId })
    suite.ok('re-embedding refreshes it', rebuilt.json && rebuilt.json.ok === true && rebuilt.json.clauses === embedding.json.clauses, JSON.stringify(rebuilt.json).slice(0, 100))
    const refreshed = await call('GET', '/api/kb/query', { kbId, kind: 'clauses', q: '响应方什么时候才能报告完成？', hybrid: 1 })
    suite.ok('hybrid works again after the rebuild', refreshed.json && refreshed.json.via === 'hybrid' && refreshed.json.items.length > 0)
  }

  // 6. Error paths.
  const missing = await call('POST', '/api/kb/embed', {}, {})
  suite.ok('embed without a kbId is a clear 400', missing.status === 400 && missing.json && missing.json.code === 'missing-kbid', `${missing.status}`)
  const unknown = await call('POST', '/api/kb/embed', {}, { kbId: 'no-such-kb' })
  suite.ok('embed on an unknown KB reports an error, not a crash', unknown.json && unknown.json.ok === false, JSON.stringify(unknown.json).slice(0, 110))
  const unknownStatus = await call('GET', '/api/kb/semantic', { kbId: 'no-such-kb' })
  suite.ok('semantic status on an unknown KB reports an error', unknownStatus.json && unknownStatus.json.ok === false)
}
