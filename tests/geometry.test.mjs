/**
 * Unit tests for the browser renderer's geometry.
 *
 * These run pdf.js's legacy build in Node (no DOM needed for text extraction) and
 * feed the real text layer of the fixture PDF through the same functions the
 * bundled chunk uses. They exist because the browser renderer's hardest bugs were
 * all in this layer — a page collapsing into one block, a running header leaking
 * into the body, `R ESERVED` instead of `RESERVED` — and none of them are visible
 * from a quick glance at the screen.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

const require = createRequire(import.meta.url)

/** Load the legacy pdf.js build (works without a DOM). */
async function loadPdfjs() {
  return await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href)
}

/** Words of one page, shaped exactly as the chunk builds them. */
async function wordsOf(pdfjs, document, number, model) {
  const page = await document.getPage(number)
  const viewport = page.getViewport({ scale: 1 })
  const content = await page.getTextContent()
  const words = []
  let index = 0
  for (const item of content.items) {
    if (item === null || typeof item !== 'object') continue
    const before = words.length
    model.itemToWords(item, viewport, words, pdfjs.Util.transform)
    for (let cursor = before; cursor < words.length; cursor += 1) {
      words[cursor].i = index
      index += 1
    }
  }
  return { words, viewport }
}

/** Run the geometry suite. */
export async function runGeometry(suite) {
  let pdfjs
  try {
    pdfjs = await loadPdfjs()
  } catch (error) {
    suite.skip('geometry', `pdfjs-dist is not installed (${error && error.message})`)
    return
  }
  const model = await import(pathToFileURL(join(ROOT, 'src/client/pdfjs-model.js')).href)

  suite.group('signatures and furniture')
  suite.ok('digits collapse in a signature', model.signatureOf('Page 291') === model.signatureOf('Page 292'), model.signatureOf('Page 291'))
  suite.ok('empty text has an empty signature', model.signatureOf('   ') === '')
  suite.ok('side numbers are recognised', model.isSideNumber({ t: '42', b: [0.94, 0.4, 0.96, 0.41] }) === true)
  suite.ok('body words are not side numbers', model.isSideNumber({ t: '42', b: [0.4, 0.4, 0.42, 0.41] }) === false)
  suite.ok('wide margin line is furniture', model.isFurniture({ top: 0.02, bottom: 0.03, left: 0.1, right: 0.9, text: 'InfiniBand Architecture Release 1.4' }, new Set()) === true)
  suite.ok('body line is not furniture', model.isFurniture({ top: 0.4, bottom: 0.42, left: 0.1, right: 0.9, text: 'A Queue Pair shall not report a completion.' }, new Set()) === false)

  suite.group('word fragments')
  const fragments = [
    { t: 'C', b: [0.2, 0.3, 0.21, 0.31], y: 0.31, h: 0.01, size: 10 },
    { t: 'HECKS', b: [0.21, 0.3, 0.25, 0.31], y: 0.31, h: 0.01, size: 9 },
  ]
  const merged = model.mergeWordFragments(fragments)
  suite.ok('small-caps fragment joins its capital', merged.length === 1 && merged[0].t === 'CHECKS', merged.map(word => word.t).join('|'))
  const realWords = [
    { t: 'shall', b: [0.2, 0.3, 0.23, 0.31], y: 0.31, h: 0.01, size: 10 },
    { t: 'not', b: [0.24, 0.3, 0.26, 0.31], y: 0.31, h: 0.01, size: 10 },
  ]
  suite.ok('real word spacing is preserved', model.mergeWordFragments(realWords).length === 2)

  suite.group('fixture pages')
  const file = join(ROOT, 'samples/test-protocol.pdf')
  const document = await pdfjs.getDocument({
    data: new Uint8Array(readFileSync(file)),
    useSystemFonts: false,
    isEvalSupported: false,
    standardFontDataUrl: join(ROOT, 'node_modules/pdfjs-dist/standard_fonts') + '/',
    cMapUrl: join(ROOT, 'node_modules/pdfjs-dist/cmaps') + '/',
    cMapPacked: true,
  }).promise

  try {
    // Document-wide analysis, exactly as the chunk performs it.
    const step = Math.max(1, Math.ceil(document.numPages / 40))
    const collected = []
    for (let number = 1; number <= document.numPages; number += step) {
      const { words } = await wordsOf(pdfjs, document, number, model)
      collected.push(words)
    }
    const analysis = model.analyseDocument(collected)
    suite.ok('body size detected', analysis.bodySize === 10, `${analysis.bodySize}pt`)
    suite.ok('running header detected', analysis.drop.size >= 1, `${analysis.drop.size} signature(s)`)

    const ninth = await wordsOf(pdfjs, document, 9, model)
    const built = model.buildBlocks(ninth.words, { drop: analysis.drop, bodySize: analysis.bodySize })
    // 9 blocks now: heading, two body paragraphs, the C9-26 clause, the 9.6.1.5.1
    // paragraph, the Table 2 caption and its header + two data rows (added to the
    // fixture so table references and cell extraction have a real target).
    suite.ok('page 9 blocks match the host model', built.blocks.length === 9, `${built.blocks.length} blocks`)
    suite.ok('page 9 has one heading', built.blocks.filter(block => block.heading).length === 1)
    suite.ok('page 9 keeps clause C9-26', built.blocks.some(block => block.textNorm.startsWith('C9-26')))
    suite.ok('running header stripped from page 9', !built.blocks.some(block => block.textNorm.includes('Proprietary')), `dropped ${ninth.words.length - built.keptWords.length} words`)
    suite.ok('all word boxes are normalized', ninth.words.every(word => word.b.every(value => value >= 0 && value <= 1)))
    suite.ok('kept words exclude furniture', built.keptWords.length < ninth.words.length)
    // The word layer emits `word.i` as `data-w`, and selection / annotation code
    // uses that value as an index into `model.words`. The kept words must
    // therefore be numbered 0..n-1 by their array position — not by their
    // pre-filter rank (that made every index wrong on a page with a running header).
    suite.ok('kept words are renumbered to their array position', built.keptWords.every((word, index) => word.i === index), `${built.keptWords[0] && built.keptWords[0].i}..${built.keptWords[built.keptWords.length - 1] && built.keptWords[built.keptWords.length - 1].i} for ${built.keptWords.length} words`)
    suite.ok('the first kept word does not start at a dropped word index', built.keptWords[0].i === 0 && built.keptWords[built.keptWords.length - 1].i === built.keptWords.length - 1)
    const keptText = built.keptWords.map(word => word.t).join(' ')
    suite.ok('the kept word list spells the block text in order', built.blocks.every(block => keptText.includes(block.textNorm.split(' ').slice(0, 5).join(' '))), built.keptWords.length + ' words')

    const eleventh = await wordsOf(pdfjs, document, 11, model)
    const captions = model.buildBlocks(eleventh.words, { drop: analysis.drop, bodySize: analysis.bodySize })
    suite.ok('figure list page keeps its captions', captions.blocks.some(block => /Figure 1/.test(block.textNorm)))
    suite.ok('figure list page has a heading', captions.blocks.some(block => block.heading && /List of Figures/i.test(block.textNorm)))
  } finally {
    await document.destroy()
  }
}
