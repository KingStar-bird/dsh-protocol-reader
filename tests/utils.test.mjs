/**
 * Unit tests for the navigation geometry that is easy to get subtly wrong:
 * which page "next section" lands on, and how a character offset in the search
 * text maps back to words.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

/** Run the utilities suite. */
export async function runUtils(suite) {
  const utils = await import(pathToFileURL(join(ROOT, 'src/client/utils.js')).href)

  suite.group('adjacent section')
  // A miniature outline: two chapters, each with two sections, each with leaves.
  const outline = [
    { title: '1 Introduction', level: 1, page: 1 },
    { title: '1.1 Scope', level: 2, page: 3 },
    { title: '1.1.1 Detail', level: 3, page: 4 },
    { title: '1.2 Terms', level: 2, page: 10 },
    { title: '1.2.1 Word', level: 3, page: 11 },
    { title: '2 Model', level: 1, page: 40 },
    { title: '2.1 Packets', level: 2, page: 44 },
    { title: '2.1.1 Header', level: 3, page: 45 },
  ]
  suite.ok('next section skips the current subsection', utils.adjacentSectionPage(outline, 1, 1) === 3, String(utils.adjacentSectionPage(outline, 1, 1)))
  suite.ok('next section from mid-section lands on the following section', utils.adjacentSectionPage(outline, 4, 1) === 10, String(utils.adjacentSectionPage(outline, 4, 1)))
  suite.ok('next section crosses chapters', utils.adjacentSectionPage(outline, 12, 1) === 40, String(utils.adjacentSectionPage(outline, 12, 1)))
  suite.ok('previous section steps back', utils.adjacentSectionPage(outline, 44, -1) === 40, String(utils.adjacentSectionPage(outline, 44, -1)))
  suite.ok('previous section from the first page has no target', utils.adjacentSectionPage(outline, 1, -1) === undefined)
  suite.ok('next section past the end still moves', utils.adjacentSectionPage(outline, 45, 1) === undefined || utils.adjacentSectionPage(outline, 45, 1) > 45)

  // Real outline shape: thousands of level-4/5 entries must not collapse the jump
  // into a page turn.
  const deep = []
  for (let page = 100; page < 140; page += 1) {
    deep.push({ title: `9.6.1.${page} Field`, level: 4, page: page })
  }
  deep.push({ title: '9.7 Next', level: 2, page: 140 })
  suite.ok('a dense level-4 outline does not collapse to one page', utils.adjacentSectionPage(deep, 100, 1) === 140, String(utils.adjacentSectionPage(deep, 100, 1)))

  const flat = [
    { title: 'Alpha', level: 1, page: 2 },
    { title: 'Beta', level: 1, page: 9 },
  ]
  suite.ok('flat one-level outline still jumps', utils.adjacentSectionPage(flat, 2, 1) === 9)
  suite.ok('empty outline is handled', utils.adjacentSectionPage([], 5, 1) === undefined)
  suite.ok('malformed rows are ignored', utils.adjacentSectionPage([{ page: 0, level: 1 }, null, { title: 'x' }], 5, 1) === undefined)

  suite.group('heading offset')
  // A page laid out as: running header at the very top, body text, then a heading
  // partway down. The heading must win over the header repetition.
  const page = [
    { t: '9.6', b: [0.1, 0.03, 0.2, 0.05] },          // running header (repeated chapter)
    { t: 'Transport', b: [0.22, 0.03, 0.4, 0.05] },
    { t: 'Some', b: [0.1, 0.2, 0.16, 0.22] },
    { t: 'body', b: [0.17, 0.2, 0.22, 0.22] },
    { t: 'text', b: [0.23, 0.2, 0.28, 0.22] },
    { t: '9.6.1.1.2', b: [0.1, 0.55, 0.3, 0.57] },
    { t: 'BTH:Destination', b: [0.31, 0.55, 0.55, 0.57] },
    { t: 'QP,', b: [0.56, 0.55, 0.62, 0.57] },
    { t: 'OpCode', b: [0.63, 0.55, 0.75, 0.57] },
  ]
  const headingAt = utils.headingOffset(page, '9.6.1.1.2 BTH:Destination QP, OpCode Check')
  suite.ok('heading offset finds the typeset line', headingAt !== undefined && Math.abs(headingAt - 0.55) < 0.001, String(headingAt))
  suite.ok('punctuation and case do not matter', utils.headingOffset(page, '9.6.1.1.2 bth destination qp opcode') === 0.55, String(utils.headingOffset(page, '9.6.1.1.2 bth destination qp opcode')))
  // The running header carries the same words as a level-1 heading; the body match
  // must be preferred, otherwise every jump would scroll to the top of the page.
  suite.ok('running header is not mistaken for the heading', utils.headingOffset(page, '9.6 Transport') === undefined, String(utils.headingOffset(page, '9.6 Transport')))
  suite.ok('unknown heading yields no offset', utils.headingOffset(page, 'Completely Absent Heading') === undefined)
  suite.ok('empty inputs are handled', utils.headingOffset([], 'x') === undefined && utils.headingOffset(page, '') === undefined)

  suite.group('adjacent section row')
  const row = utils.adjacentSectionRow(outline, 1, 1)
  suite.ok('row carries the title for scrolling', row !== undefined && row.page === 3 && row.title === '1.1 Scope', JSON.stringify(row))
  suite.ok('page-only helper still agrees', utils.adjacentSectionPage(outline, 1, 1) === row.page)

  suite.group('menu dismissal guard')
  // The regression: a capture-phase `pointerdown` listener closed the outline menu
  // before the click could reach its own button, so the command did nothing.
  // A press inside the menu must not dismiss it.
  const insideMenu = { closest: (selector) => (selector === '[data-pr-outline-menu]' ? { tag: 'div' } : null) }
  const onPage = { closest: () => null }
  suite.ok('a press inside the menu keeps it open', utils.isPressOutside(insideMenu, '[data-pr-outline-menu]') === false)
  suite.ok('a press on the page dismisses it', utils.isPressOutside(onPage, '[data-pr-outline-menu]') === true)
  suite.ok('a bare event target dismisses it', utils.isPressOutside(null, '[data-pr-outline-menu]') === true)
  suite.ok('a non-element target dismisses it', utils.isPressOutside('text-node', '[data-pr-outline-menu]') === true)

  const words = ['The', 'responder', 'shall', 'not', 'report', 'a', 'completion']
  const text = words.join(' ')
  const at = text.indexOf('shall')
  const range = utils.wordRangeForOffsets(words, at, at + 'shall'.length)
  suite.ok('offset maps to the right word', range.fromWord === 2 && range.toWord === 2, `${range.fromWord}..${range.toWord}`)
  const phraseAt = text.indexOf('shall not')
  const phrase = utils.wordRangeForOffsets(words, phraseAt, phraseAt + 'shall not'.length)
  suite.ok('a phrase spans its words', phrase.fromWord === 2 && phrase.toWord === 3, `${phrase.fromWord}..${phrase.toWord}`)
  suite.ok('offsets past the end are clamped', utils.wordRangeForOffsets(words, 999, 1000).toWord === words.length - 1)
  suite.ok('empty word list is handled', utils.wordRangeForOffsets([], 0, 3).toWord === 0)
  // The real page model stores `{ t }` objects; make sure both shapes agree.
  // The real page model stores `{ t }` objects; make sure both shapes agree.
  const objects = words.map(text => ({ t: text }))
  const objectRange = utils.wordRangeForOffsets(objects, phraseAt, phraseAt + 'shall not'.length)
  suite.ok('word objects and strings agree', objectRange.fromWord === 2 && objectRange.toWord === 3, `${objectRange.fromWord}..${objectRange.toWord}`)

  suite.group('smart jump word lookup')
  // A reference spans several words; every word in the span must point at it so
  // the whole label is clickable. Overlapping spans keep the first one.
  const lookup = utils.buildRefLookup([
    { kind: 'figure', label: 'Figure 8', fromWord: 1, toWord: 2, targetPage: 104 },
    { kind: 'table', label: 'Table 10', fromWord: 4, toWord: 5, targetPage: 176 },
    { kind: 'clause', label: 'C9-26', fromWord: 5, toWord: 6, targetPage: 291 },
  ])
  suite.ok('every word of a multi-word label resolves', lookup.has(1) && lookup.has(2) && lookup.get(2).label === 'Figure 8', [...lookup.keys()].join(','))
  suite.ok('a word outside any reference does not resolve', !lookup.has(0) && !lookup.has(3))
  suite.ok('the first reference wins an overlapping word', lookup.get(5).label === 'Table 10', lookup.get(5).label)
  suite.ok('a single-word reference resolves', lookup.get(6).label === 'C9-26')
  suite.ok('malformed references are ignored', utils.buildRefLookup([null, { fromWord: 'x', toWord: 1 }, { fromWord: 2, toWord: 1 }]).size === 0)
  suite.ok('a missing list yields an empty lookup', utils.buildRefLookup(undefined).size === 0)

  suite.group('reading anchor survives re-layout (sidebar / width)')
  // Page geometry of the reading column: page tops are prefix sums of
  // `round(sheetWidth * height / width) + PAGE_GAP`, so every page height is
  // proportional to the sheet width. The same numeric scrollTop therefore lands
  // on a different page when the side panel opens or closes.
  const PAGE_GAP = 12
  const offsetsFor = (sheetWidth, sizes = [[612, 792]]) => {
    const offsets = [0]
    for (let index = 0; index < sizes.length; index += 1) {
      const size = sizes[index] || sizes[0]
      offsets.push(offsets[index] + Math.round(sheetWidth * (size[1] / size[0])) + PAGE_GAP)
    }
    return offsets
  }
  const longDoc = Array.from({ length: 1981 }, () => [612, 792])
  const wide = offsetsFor(1068, longDoc) // side panel hidden: pane is wider
  const narrow = offsetsFor(668, longDoc) // side panel open: pane is narrower
  suite.ok('page tops are prefix sums of the page heights', wide.length === 1982 && wide[1] - wide[0] === Math.round(1068 * 792 / 612) + PAGE_GAP)

  const topAt = (offsets, page, fraction) => {
    const start = offsets[page - 1]
    return start + fraction * (offsets[page] - start)
  }
  suite.ok('top of the document anchors to page 1', JSON.stringify(utils.scrollAnchor(wide, 0)) === JSON.stringify({ page: 1, fraction: 0 }) && utils.anchorScrollTop(wide, { page: 1, fraction: 0 }) === 0)
  const exact = utils.scrollAnchor(wide, wide[899])
  suite.ok('an exact page top anchors to that page at fraction 0', exact.page === 900 && exact.fraction === 0, JSON.stringify(exact))
  suite.ok('restoring an exact page top lands on the same pixel', Math.abs(utils.anchorScrollTop(wide, { page: 900, fraction: 0 }) - wide[899]) < 1e-6)
  const inside = utils.scrollAnchor(narrow, topAt(narrow, 900, 0.38))
  suite.ok('a mid-page offset anchors to that page and fraction', inside.page === 900 && Math.abs(inside.fraction - 0.38) < 1e-9, JSON.stringify(inside))
  const roundTrip = utils.anchorScrollTop(narrow, inside)
  suite.ok('anchor -> scrollTop is the inverse of scrollTop -> anchor', Math.abs(roundTrip - topAt(narrow, 900, 0.38)) < 1e-6 && Math.abs(utils.scrollAnchor(narrow, roundTrip).fraction - inside.fraction) < 1e-9, `${roundTrip}`)
  suite.ok('one pixel above a page top belongs to the previous page', (() => { const a = utils.scrollAnchor(wide, wide[899] - 1); return a.page === 899 && a.fraction > 0.999 })(), JSON.stringify(utils.scrollAnchor(wide, wide[899] - 1)))
  suite.ok('restoring that one pixel keeps the previous page', (() => { const a = utils.scrollAnchor(wide, wide[899] - 1); const top = utils.anchorScrollTop(wide, a); return Math.abs(top - (wide[899] - 1)) < 1e-6 })(), String(utils.anchorScrollTop(wide, utils.scrollAnchor(wide, wide[899] - 1))))
  const lastPage = utils.scrollAnchor(wide, wide[1980] + 10)
  suite.ok('the last page anchors to itself', lastPage.page === 1981 && lastPage.fraction > 0 && lastPage.fraction <= 1, JSON.stringify(lastPage))
  suite.ok('a past-the-end offset clamps to the last page', utils.scrollAnchor(wide, wide[1981] + 5000).page === 1981)
  suite.ok('a negative offset clamps to page 1', utils.scrollAnchor(wide, -50).page === 1 && utils.scrollAnchor(wide, -50).fraction === 0)

  // The regression the user hit: opening the side panel narrows the pane from
  // `wide` to `narrow`; the browser keeps the numeric scrollTop, which now points
  // much further down the document.
  const before = topAt(wide, 900, 0.4)
  const rawAfter = utils.scrollAnchor(narrow, before)
  suite.ok('raw pixels land on a different page after the width change (the bug)', rawAfter.page !== 900 && rawAfter.page > 900, `was page 900, raw offset now reads page ${rawAfter.page}`)
  const anchorBefore = utils.scrollAnchor(wide, before)
  const restored = utils.anchorScrollTop(narrow, anchorBefore)
  const after = utils.scrollAnchor(narrow, restored)
  suite.ok('the logical anchor keeps page 900 after the pane narrows', after.page === 900, `page ${after.page}`)
  suite.ok('the logical anchor keeps the within-page position', Math.abs(after.fraction - 0.4) < 1e-9, JSON.stringify(after))
  suite.ok('the corrected offset differs from the raw one', Math.abs(restored - before) > 1000, `${Math.round(before)} -> ${Math.round(restored)}`)
  // And the other direction: hiding the side panel widens the pane again.
  const beforeClose = topAt(narrow, 900, 0.4)
  const rawOnClose = utils.scrollAnchor(wide, beforeClose)
  suite.ok('raw pixels land on an earlier page when the pane widens (the bug)', rawOnClose.page < 900, `page ${rawOnClose.page}`)
  const restoredOnClose = utils.anchorScrollTop(wide, utils.scrollAnchor(narrow, beforeClose))
  suite.ok('closing the side panel also keeps page 900', utils.scrollAnchor(wide, restoredOnClose).page === 900 && Math.abs(utils.scrollAnchor(wide, restoredOnClose).fraction - 0.4) < 1e-9, JSON.stringify(utils.scrollAnchor(wide, restoredOnClose)))
  // Round trip under the SAME width is the identity for every sampled offset.
  let identity = true
  for (let page = 1; page <= 1981; page += 37) {
    for (const fraction of [0, 0.13, 0.5, 0.87]) {
      const top = topAt(narrow, page, fraction)
      const back = utils.anchorScrollTop(narrow, utils.scrollAnchor(narrow, top))
      if (Math.abs(back - top) > 1e-6) identity = false
    }
  }
  suite.ok('round trip is the identity at every sampled page and fraction', identity)
  // Mixed page sizes (landscape sheets): ratio, not a constant, defines the height.
  const mixed = [[612, 792], [792, 612], [612, 792], [792, 612], [595, 842], [595, 842]]
  const mixedOffsets = offsetsFor(800, mixed)
  const mixedAnchor = utils.scrollAnchor(mixedOffsets, topAt(mixedOffsets, 4, 0.6))
  const mixedRestored = utils.anchorScrollTop(mixedOffsets, mixedAnchor)
  suite.ok('mixed page sizes round-trip through the anchor', mixedAnchor.page === 4 && Math.abs(mixedRestored - topAt(mixedOffsets, 4, 0.6)) < 1e-6, JSON.stringify(mixedAnchor))
  suite.ok('landscape pages use their own ratio', mixedOffsets[2] - mixedOffsets[1] === Math.round(800 * 612 / 792) + PAGE_GAP)
  // Degenerate inputs never throw.
  suite.ok('empty geometry is page 1 at zero', JSON.stringify(utils.scrollAnchor([], 500)) === JSON.stringify({ page: 1, fraction: 0 }) && utils.anchorScrollTop([], { page: 3, fraction: 0.5 }) === 0)
  suite.ok('a missing anchor restores to the top', utils.anchorScrollTop(wide, undefined) === 0 && utils.anchorScrollTop(wide, null) === 0)
  suite.ok('an out-of-range anchor page clamps to the last page', utils.anchorScrollTop(wide, { page: 99999, fraction: 0 }) === wide[1980])
  suite.ok('an out-of-range fraction clamps to the page bottom', utils.anchorScrollTop(wide, { page: 2, fraction: 5 }) === wide[2] && utils.anchorScrollTop(wide, { page: 2, fraction: -3 }) === wide[1])
}
