/**
 * Tests for Smart Jump reference resolution (`src/host/refs.js`).
 *
 * The value of Smart Jump is entirely in its precision: a reference that resolves
 * to the wrong page is worse than no link at all. These tests pin down:
 *   - only labels that resolve to a real target become references,
 *   - the word range covers exactly the label in the text layer,
 *   - the index is built from the outline / KB artifacts (and from page models
 *     when there is no KB),
 *   - the live Host route returns refs for a real page.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

/** A synthetic page model: words laid out on one line. */
function pageModel(words, page = 1) {
  return {
    page: page,
    words: words.map((t, i) => ({ i: i, t: t, b: [0.1, 0.1 + i * 0.01, 0.2, 0.105 + i * 0.01] })),
    blocks: [{ id: `p${String(page).padStart(4, '0')}b000`, text: words.join(' ') }],
  }
}

export async function runRefs(suite) {
  const { joinWords, pageRefs, sectionIndex, wordsForOffsets } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'refs.js')).href)

  suite.group('smart jump offsets')
  const words = ['See', 'Figure', '8', 'and', 'Table', '10', 'now']
  const joined = joinWords(words.map(t => ({ t: t })))
  suite.ok('words join with single spaces', joined.text === 'See Figure 8 and Table 10 now', joined.text)
  suite.ok('starts point at the first character of each word', joined.starts[0] === 0 && joined.starts[1] === 4 && joined.starts[2] === 11, joined.starts.join(','))
  const range = wordsForOffsets(joined.starts, 4, 10) // "Figure"
  suite.ok('an offset range maps to one word', range !== undefined && range.fromWord === 1 && range.toWord === 1, JSON.stringify(range))
  const span = wordsForOffsets(joined.starts, 4, 12) // "Figure 8" (6 + 1 + 1 chars)
  suite.ok('a multi-word range maps inclusively', span !== undefined && span.fromWord === 1 && span.toWord === 2, JSON.stringify(span))
  suite.ok('an empty range is rejected', wordsForOffsets(joined.starts, 4, 4) === undefined)
  suite.ok('an empty word list is rejected', wordsForOffsets([], 0, 1) === undefined)

  suite.group('smart jump resolution')
  const index = {
    sections: new Map([['9.4.6', { page: 291, title: '9.4.6 Reserved' }]]),
    figures: new Map([['8', { page: 104, title: 'IBA Network Components', blockId: 'p0104b001' }]]),
    tables: new Map([['10', { page: 176, title: 'Atomic Field', blockId: 'p0176b008' }]]),
    clauses: new Map([['C9-25', { page: 291, title: '', blockId: 'p0291b010' }]]),
  }
  const model = pageModel(['See', 'Figure', '8', 'and', 'Table', '10', 'and', '9.4.6', 'and', 'C9-25'])
  const refs = pageRefs(model, index)
  const byLabel = new Map(refs.map(ref => [ref.label, ref]))
  suite.ok('resolves a figure reference', byLabel.has('Figure 8') && byLabel.get('Figure 8').targetPage === 104 && byLabel.get('Figure 8').kind === 'figure', JSON.stringify(refs))
  suite.ok('resolves a table reference', byLabel.has('Table 10') && byLabel.get('Table 10').targetPage === 176 && byLabel.get('Table 10').kind === 'table')
  suite.ok('resolves a section reference', byLabel.has('9.4.6') && byLabel.get('9.4.6').targetPage === 291 && byLabel.get('9.4.6').kind === 'section')
  suite.ok('resolves a clause reference', byLabel.has('C9-25') && byLabel.get('C9-25').targetPage === 291 && byLabel.get('C9-25').kind === 'clause')
  suite.ok('the word range covers the whole label', byLabel.has('Figure 8') && byLabel.get('Figure 8').fromWord === 1 && byLabel.get('Figure 8').toWord === 2, JSON.stringify(byLabel.get('Figure 8')))
  suite.ok('a target title is carried for the tooltip', byLabel.has('Figure 8') && byLabel.get('Figure 8').targetTitle === 'IBA Network Components')
  // The preview card needs the target block to show what the reference says.
  suite.ok('a figure reference carries its target block', byLabel.has('Figure 8') && byLabel.get('Figure 8').targetBlockId === 'p0104b001', JSON.stringify(byLabel.get('Figure 8')))
  suite.ok('a table reference carries its target block', byLabel.has('Table 10') && byLabel.get('Table 10').targetBlockId === 'p0176b008')
  suite.ok('a clause reference carries its target block', byLabel.has('C9-25') && byLabel.get('C9-25').targetBlockId === 'p0291b010')
  suite.ok('a section reference has no block id', byLabel.has('9.4.6') && byLabel.get('9.4.6').targetBlockId === undefined)

  // A label that resolves to nothing must not become a clickable span. This is
  // what keeps a version string ("1.4.1") or a cross-document reference out.
  const unresolved = pageRefs(pageModel(['See', 'Figure', '99', 'in', '1.4.1', 'and', 'Table', '77']), index)
  suite.ok('an unknown figure is not a reference', unresolved.every(ref => ref.label !== 'Figure 99'), JSON.stringify(unresolved))
  suite.ok('an unknown section number is not a reference', unresolved.every(ref => ref.label !== '1.4.1'), JSON.stringify(unresolved))
  suite.ok('an unknown table is not a reference', unresolved.every(ref => ref.label !== 'Table 77'))
  suite.ok('a page with no references yields none', pageRefs(pageModel(['Hello', 'world']), index).length === 0)

  // Two mentions of the same label are two clickable spans.
  const twice = pageRefs(pageModel(['Table', '10', 'and', 'Table', '10']), index)
  suite.ok('each mention is its own reference', twice.filter(ref => ref.label === 'Table 10').length === 2, JSON.stringify(twice.map(ref => [ref.fromWord, ref.toWord])))

  suite.group('smart jump index building')
  const sections = sectionIndex([
    { level: 2, title: 'Chapter 1: Introduction 73', page: 3 },
    { level: 3, title: '9.4.6 Reserved and Manufacturer Defined Transport Function Opcodes', page: 291 },
    { level: 3, title: '1.2.1 The Problem', page: 77 },
  ])
  suite.ok('a section numbering is parsed from the outline title', sections.get('9.4.6') !== undefined && sections.get('9.4.6').page === 291)
  suite.ok('a chapter title is not treated as a section number', !sections.has('Chapter'))
  suite.ok('a two-part number is indexed too', sections.get('1.2.1') !== undefined && sections.get('1.2.1').page === 77)

  // With no KB, figures and tables come from a scan of the page models.
  const { buildRefIndex } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'refs.js')).href)
  const workDir = mkdtempSync(join(tmpdir(), 'pr-refs-'))
  try {
    mkdirSync(join(workDir, 'pages'), { recursive: true })
    writeFileSync(join(workDir, 'pages', 'p0001.json'), JSON.stringify({
      page: 1,
      words: [],
      blocks: [{ id: 'p0001b000', text: 'Figure 3 Structure of the subnet' }, { id: 'p0001b001', text: 'Table 2 Reserved fields' }],
    }), 'utf8')
    writeFileSync(join(workDir, 'pages', 'p0002.json'), JSON.stringify({
      page: 2,
      words: [],
      blocks: [{ id: 'p0002b000', text: 'Table 2 Reserved fields (continued)' }],
    }), 'utf8')
    const scanned = await buildRefIndex({ outline: [{ title: '3.1 Scope', page: 1 }] }, workDir, undefined)
    suite.ok('the fallback scan finds figures', scanned.figures.get('3') !== undefined && scanned.figures.get('3').page === 1, JSON.stringify([...scanned.figures]))
    suite.ok('the fallback scan finds tables once', scanned.tables.get('2') !== undefined && scanned.tables.get('2').page === 1, JSON.stringify([...scanned.tables]))
    suite.ok('the fallback scan reads the outline for sections', scanned.sections.get('3.1') !== undefined && scanned.sections.get('3.1').page === 1)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }

  // Live route against the running Host, on the IB document when it is there.
  if (!hostAlive) {
    suite.ok('live /api/refs', true, 'host not running, skipped')
    return
  }
  suite.group('smart jump on the live Host')
  const sample = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  const docReply = await call('GET', '/api/doc', { address: sample })
  const pages = docReply.json && docReply.json.doc ? docReply.json.doc.pages : 0
  // Page 3 is 1.1 Scope: it cites Figure 1 and Table 1 in its body text.
  const pageReply = await call('GET', '/api/refs', { address: sample, page: 3 })
  suite.ok('the route answers for a real page', pageReply.json && pageReply.json.ok === true && Array.isArray(pageReply.json.refs), JSON.stringify(pageReply.json).slice(0, 120))
  suite.ok('a page that cites a figure and a table gets references', pageReply.json && pageReply.json.refs.length >= 2, JSON.stringify(pageReply.json && pageReply.json.refs.map(ref => ref.label)))
  const liveRefs = (pageReply.json && pageReply.json.refs) || []
  suite.ok('every reference resolves inside the document', liveRefs.every(ref => ref.targetPage >= 1 && ref.targetPage <= pages), JSON.stringify(liveRefs.map(ref => [ref.label, ref.targetPage])))
  suite.ok('references carry a word range', liveRefs.every(ref => Number.isInteger(ref.fromWord) && Number.isInteger(ref.toWord) && ref.toWord >= ref.fromWord))
  // Smart Jump preview: figure/table/clause references carry the target block so
  // the preview card can show the caption/clause text, and that block exists on
  // the target page model.
  const figureRef = liveRefs.find(ref => ref.kind === 'figure')
  const tableRef = liveRefs.find(ref => ref.kind === 'table')
  suite.ok('figure and table references carry a target block', figureRef !== undefined && typeof figureRef.targetBlockId === 'string' && tableRef !== undefined && typeof tableRef.targetBlockId === 'string', JSON.stringify([figureRef, tableRef]))
  if (figureRef !== undefined && typeof figureRef.targetBlockId === 'string') {
    const targetPage = await call('GET', '/api/model', { address: sample, pages: figureRef.targetPage })
    const blocks = (targetPage.json && targetPage.json.pages && targetPage.json.pages[0] && targetPage.json.pages[0].blocks) || []
    const block = blocks.find(candidate => candidate.id === figureRef.targetBlockId)
    suite.ok('the preview can find the target block on its page', block !== undefined && /^Figure 1\b/.test(String(block.text || '')), JSON.stringify(block && block.text))
  } else {
    suite.ok('the preview can find the target block on its page', false, 'no figure reference on page 3')
  }
  void execFileSync
}
