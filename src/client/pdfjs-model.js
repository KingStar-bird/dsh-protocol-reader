/**
 * Pure geometry for the browser renderer: pdf.js text items -> words -> blocks.
 *
 * Kept free of DOM and pdf.js imports so it can be unit-tested in Node against
 * the real pdf.js text layer. The output shape matches the Host model in
 * `py/docmodel.py` (`{ words: [{i,t,b,size}], blocks: [{id,rect,text,textNorm,
 * fontSize,bold,heading,kind}] }`), which is what lets selection, highlighting
 * and the bilingual column work identically in both renderers.
 *
 * Two lessons from real standards are baked into the grouping below:
 *
 * 1. Text bounding boxes overlap vertically. In a dense standard the descender
 *    of one line reaches into the next, so grouping by box *centre* merges
 *    unrelated lines and a whole page collapses into one block. Grouping by the
 *    text **baseline** is stable regardless of how tight the leading is.
 * 2. Leading varies per document (and per block). A fixed gap threshold either
 *    never fires or fires everywhere, so the paragraph break is measured against
 *    the page's own median leading.
 */

/** Vertical bands, as a fraction of page height, that running furniture lives in. */
const MARGIN_TOP = 0.085
const MARGIN_BOTTOM = 0.925
/** Right/left margins where bare line numbers live (matches `py/docmodel.py`). */
const SIDE_LEFT = 0.075
const SIDE_RIGHT = 0.935
/** A gap above this multiple of the page's median leading starts a new block. */
const PARAGRAPH_BREAK = 1.35
/** A horizontal gap above this multiple of the font size splits a line. */
const COLUMN_GAP = 1.2
/**
 * Two words closer than this (as a fraction of page width) are one word that the
 * generator split into separate text items — common with drop capitals and with
 * small-caps runs, where the first letter is its own item.
 */
const WORD_JOIN = 0.0018
/**
 * A margin line at least this wide is a running header or footer.
 *
 * Body text does not live in the margin band, while running furniture is wide by
 * nature. This catches headers that vary per chapter ("... Transport Layer ..."
 * on one chapter, "... Glossary ..." on another) and therefore never repeat
 * often enough to be caught by signature counting alone.
 */
const FURNITURE_MIN_WIDTH = 0.2

/** Clamp to the unit square. */
function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

/**
 * Cross-page identity of a running header/footer line.
 *
 * Digits collapse to `#` so "Page 291" and "Page 292" share one signature; that
 * is what makes repetition detectable without knowing the document.
 * @param text - line text.
 * @returns the signature.
 */
export function signatureOf(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[^a-z#\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Whether a bare number sits in a side margin (a printed line number).
 * @param word - normalized word.
 * @returns true when it should be discarded.
 */
export function isSideNumber(word) {
  const text = String(word.t || '').trim()
  if (!/^\d{1,4}$/.test(text)) return false
  return word.b[2] <= SIDE_LEFT || word.b[0] >= SIDE_RIGHT
}

/**
 * Whether a line is page furniture (running header/footer or page number).
 *
 * Mirrors the Host rule in `py/docmodel.py` — it must sit in a margin band, and
 * then either be a bare number, carry a signature seen across many pages, be very
 * short, or span most of the page width. The last test is what catches headers
 * whose text changes per chapter and so never repeats often enough to count.
 * @param line - `{ top, bottom, left, right, text }` in normalized coordinates.
 * @param drop - signatures of repeated running headers/footers.
 * @returns true when the line should be removed from the body.
 */
export function isFurniture(line, drop) {
  const inBand = line.top < MARGIN_TOP || line.bottom > MARGIN_BOTTOM
  if (!inBand) return false
  const clean = String(line.text || '').replace(/\s+/g, ' ').trim()
  if (clean === '') return true
  if (/\d/.test(clean) && /^[\divxlcIVXLC\s\-–—.|]+$/.test(clean)) return true
  const sig = signatureOf(clean)
  if (sig !== '' && drop !== undefined && drop.has(sig)) return true
  if (line.left !== undefined && line.right !== undefined && line.right - line.left >= FURNITURE_MIN_WIDTH) return true
  return clean.length <= 3 && /^[\divxlcIVXLC\s\-–—.|]+$/.test(clean)
}

/**
 * Merge text items into normalized words.
 *
 * Each word carries its own box (`b`), its baseline (`y`) and per-character
 * style (`size`), which is what makes baseline grouping and heading detection
 * possible downstream.
 * @param item - a pdf.js text item.
 * @param viewport - the page viewport at scale 1.
 * @param out - array to append to.
 * @param transform - `pdfjs.Util.transform`.
 * @param fontHeight - the item's computed font size, when already known.
 */
export function itemToWords(item, viewport, out, transform, fontHeight) {
  const text = typeof item.str === 'string' ? item.str : ''
  if (text.trim() === '') return
  const matrix = transform(viewport.transform, item.transform)
  const size = fontHeight !== undefined && fontHeight > 0 ? fontHeight : Math.hypot(matrix[2], matrix[3])
  if (!Number.isFinite(size) || size <= 0) return
  const left = matrix[4]
  const baseline = matrix[5]
  const totalWidth = Number.isFinite(item.width) && item.width > 0 ? item.width : text.length * size * 0.5
  const pageWidth = viewport.width || 1
  const pageHeight = viewport.height || 1
  // The glyph box sits above the baseline; using the font height keeps boxes on
  // one line tall enough to be clickable without swallowing the next line.
  const top = baseline - size

  // An item is usually a whole phrase; the word layer and the highlighter need
  // per-word boxes, so distribute the measured width by character count.
  let cursor = 0
  for (const segment of text.split(/(\s+)/)) {
    if (segment === '') continue
    const share = (segment.length / text.length) * totalWidth
    if (segment.trim() !== '') {
      out.push({
        t: segment,
        b: [
          clamp01((left + cursor) / pageWidth),
          clamp01(top / pageHeight),
          clamp01((left + cursor + Math.max(1, share)) / pageWidth),
          clamp01(baseline / pageHeight),
        ],
        y: clamp01(baseline / pageHeight),
        h: size / pageHeight,
        size: Math.round(size * 100) / 100,
      })
    }
    cursor += share
  }
}

/**
 * Join words that a generator split into adjacent text items.
 *
 * Drop capitals and small-caps runs often place each capital as its own item
 * with no real gap before the rest of the word: "BTH C HECKS" is one word. Left
 * alone, selection would quote it with the space and a search for "CHECKS" would
 * miss.
 * @param words - normalized words.
 * @returns the same list with such fragments merged.
 */
export function mergeWordFragments(words) {
  if (words.length < 2) return words
  // Sort into baseline buckets, then left to right. Sorting on the raw baseline
  // would let a small-caps fragment (whose baseline is a hair different) land
  // before the capital it belongs to, and the pair would never be compared.
  const sorted = [...words].sort((left, right) => (
    Math.round(left.y * 400) - Math.round(right.y * 400) || left.b[0] - right.b[0]
  ))
  const out = []
  for (const word of sorted) {
    const previous = out[out.length - 1]
    if (previous !== undefined) {
      const sameLine = Math.abs(previous.y - word.y) <= Math.max(0.0015, (previous.h || 0.01) * 0.35)
      const gap = word.b[0] - previous.b[2]
      const bothWordish = /[\w]$/.test(previous.t) && /^[\w]/.test(word.t)
      // Two cases, both from generator quirks rather than real word spacing:
      // a word split with no gap at all, and a single capital followed by a
      // small-caps run ("C HECKS").
      const tightSplit = bothWordish && gap > -0.004 && gap <= WORD_JOIN
      const capitalSplit = sameLine
        && previous.t.length === 1 && /[A-Z]/.test(previous.t)
        && /^[A-Z]/.test(word.t)
        && gap > -0.004 && gap <= WORD_JOIN * 3
      if (sameLine && (tightSplit || capitalSplit)) {
        previous.t += word.t
        previous.b[2] = Math.max(previous.b[2], word.b[2])
        previous.b[3] = Math.max(previous.b[3], word.b[3])
        previous.size = Math.max(previous.size || 0, word.size || 0)
        continue
      }
    }
    out.push({ ...word })
  }
  return out
}

/**
 * Group words into visual lines by baseline, then split each line into runs that
 * are far enough apart to be separate columns of text.
 * @param words - normalized words.
 * @returns lines: `{ top, bottom, left, right, y, size, words }`.
 */
function groupLines(words) {
  const sorted = [...words].sort((left, right) => left.y - right.y || left.b[0] - right.b[0])
  const lines = []
  for (const word of sorted) {
    const last = lines[lines.length - 1]
    // Baseline tolerance scales with the glyph height, so subscripts and
    // superscripts join their line while the next line never does.
    const tolerance = Math.max(0.0015, word.h * 0.35)
    if (last !== undefined && Math.abs(last.y - word.y) <= tolerance) {
      last.words.push(word)
    } else {
      lines.push({ y: word.y, words: [word] })
    }
  }
  // A second pass fixes lines that started before a slightly-higher neighbour.
  const merged = []
  for (const line of lines.sort((left, right) => left.y - right.y)) {
    const target = merged.find(candidate => Math.abs(candidate.y - line.y) <= Math.max(0.0015, averageHeight(line) * 0.35))
    if (target === undefined) merged.push(line)
    else target.words.push(...line.words)
  }
  return merged.map((line) => {
    line.words.sort((left, right) => left.b[0] - right.b[0])
    const top = Math.min(...line.words.map(word => word.b[1]))
    const bottom = Math.max(...line.words.map(word => word.b[3]))
    const left = Math.min(...line.words.map(word => word.b[0]))
    const right = Math.max(...line.words.map(word => word.b[2]))
    const size = Math.max(...line.words.map(word => word.size || 0))
    return { y: line.y, top: top, bottom: bottom, left: left, right: right, size: size, words: line.words }
  })
}

/** Mean glyph height of a line's words. */
function averageHeight(line) {
  const heights = line.words.map(word => word.h || 0).filter(value => value > 0)
  if (heights.length === 0) return 0.01
  return heights.reduce((sum, value) => sum + value, 0) / heights.length
}

/**
 * Split one line where the horizontal gap is large enough to be a column break.
 * @param line - a grouped line.
 * @returns segments of the line, left to right.
 */
function splitColumns(line) {
  const segments = []
  let current = [line.words[0]]
  for (let index = 1; index < line.words.length; index += 1) {
    const previous = line.words[index - 1]
    const word = line.words[index]
    const gap = word.b[0] - previous.b[2]
    const limit = Math.max(0.012, ((line.size || 10) / 800) * COLUMN_GAP)
    if (gap > limit) {
      segments.push(current)
      current = []
    }
    current.push(word)
  }
  if (current.length > 0) segments.push(current)
  return segments
}

/** Build one block record from its lines. */
function makeBlock(linesOfBlock, index) {
  const all = linesOfBlock.flatMap(line => line.words)
  const x0 = Math.min(...all.map(word => word.b[0]))
  const y0 = Math.min(...all.map(word => word.b[1]))
  const x1 = Math.max(...all.map(word => word.b[2]))
  const y1 = Math.max(...all.map(word => word.b[3]))
  const text = linesOfBlock.map(line => line.words.map(word => word.t).join(' ')).join(' ')
  const size = Math.max(...all.map(word => word.size || 0))
  return {
    id: `b${String(index).padStart(3, '0')}`,
    rect: [round4(x0), round4(y0), round4(x1), round4(y1)],
    text: text,
    textNorm: text.replace(/\s+/g, ' ').trim(),
    fontSize: Math.round(size * 100) / 100,
    bold: 0,
    heading: 0,
    kind: 'para',
    size: size,
  }
}

/**
 * Group words into paragraph-level blocks.
 *
 * @param words - normalized words from `itemToWords`.
 * @param options - `drop`: signatures of running headers/footers to remove.
 * @returns `{ blocks, keptWords }`. `keptWords` is the input minus furniture and
 *   side line numbers, so the word layer cannot point at page furniture.
 */
export function buildBlocks(words, options = {}) {
  const drop = options.drop
  const cleaned = mergeWordFragments(words.filter(word => !isSideNumber(word)))
  if (cleaned.length === 0) return { blocks: [], keptWords: [] }

  // Remove running furniture while the words are still separable into lines.
  const lines = groupLines(cleaned)
  const bodyLines = []
  for (const line of lines) {
    const text = line.words.map(word => word.t).join(' ')
    if (isFurniture({ top: line.top, bottom: line.bottom, left: line.left, right: line.right, text: text }, drop)) continue
    bodyLines.push(line)
  }
  if (bodyLines.length === 0) return { blocks: [], keptWords: [] }

  // Separate multi-column lines into runs that each flow on their own.
  const segments = []
  for (const line of bodyLines) {
    for (const segment of splitColumns(line)) {
      segments.push({
        y: line.y,
        top: Math.min(...segment.map(word => word.b[1])),
        bottom: Math.max(...segment.map(word => word.b[3])),
        left: Math.min(...segment.map(word => word.b[0])),
        right: Math.max(...segment.map(word => word.b[2])),
        size: Math.max(...segment.map(word => word.size || 0)),
        words: segment,
      })
    }
  }
  segments.sort((left, right) => left.top - right.top || left.left - right.left)

  // The document's own leading, used as the yardstick for a paragraph break.
  const deltas = []
  for (let index = 1; index < segments.length; index += 1) {
    const delta = segments[index].top - segments[index - 1].bottom
    const height = Math.max(0.002, segments[index].bottom - segments[index].top)
    if (delta >= -height && delta < height * 3) deltas.push(delta)
  }
  deltas.sort((left, right) => left - right)
  const median = deltas.length > 0 ? deltas[Math.floor(deltas.length / 2)] : 0.004
  const breakGap = Math.max(0.004, median) * PARAGRAPH_BREAK

  const groups = []
  let current = []
  let previous
  for (const segment of segments) {
    const startsNewBlock = current.length > 0 && previous !== undefined && (
      // Bigger vertical gap than the document's own leading.
      segment.top - previous.bottom > breakGap
      // A size change (heading -> body, body -> footnote).
      || Math.abs(segment.size - previous.size) > Math.max(0.8, previous.size * 0.12)
      // A line starting far left of the run is a new structural element.
      || segment.left < previous.left - Math.max(0.02, previous.size / 400)
    )
    if (startsNewBlock) {
      groups.push(current)
      current = []
    }
    current.push(segment)
    previous = segment
  }
  if (current.length > 0) groups.push(current)

  const blocks = groups.map(makeBlock)
  markHeadings(blocks, options.bodySize)
  // Renumber the surviving words: the word layer, selection ranges and
  // annotations address `model.words` by array index (`data-w`), but the input
  // words carry their pre-filter rank and are reordered by line grouping, so
  // furniture removal made every later index off by the number of dropped words.
  const keptWords = bodyLines.flatMap(line => line.words)
  for (let index = 0; index < keptWords.length; index += 1) keptWords[index].i = index
  return { blocks: blocks, keptWords: keptWords }
}

/**
 * Mark headings using the document's body size.
 *
 * A block is a heading when its text is short and its glyphs are larger than the
 * body text. The body size comes from a document-wide histogram (see
 * `analyseDocument`); without one, the page median is used as a weaker fallback.
 * @param blocks - blocks to annotate in place.
 * @param bodySize - the document's body font size, when known.
 */
function markHeadings(blocks, bodySize) {
  if (blocks.length === 0) return
  let reference = bodySize
  if (reference === undefined || !(reference > 0)) {
    const sizes = blocks.map(block => block.size || 0).filter(value => value > 0).sort((left, right) => left - right)
    reference = sizes.length > 0 ? sizes[Math.floor((sizes.length - 1) / 2)] : 0
  }
  for (const block of blocks) {
    const short = block.textNorm.length <= 140
    if (reference <= 0 || !short) continue
    // Two independent signals, because standards use both: a larger font (12pt
    // heading over 11pt body) and a numbered title set at body size in bold
    // small caps ("9.6.1.1 BTH CHECKS"), where size alone cannot tell it apart.
    const larger = (block.size || 0) >= reference * 1.08
    const numbered = /^(?:\d+(?:\.\d+)+|(?:chapter|annex|appendix|part|section)\s+[\divxl]+)\s+\S/i.test(block.textNorm)
      && block.textNorm.length <= 110
    if (larger || numbered) {
      block.heading = 1
      block.bold = 1
      block.kind = 'heading'
    }
  }
  for (const block of blocks) delete block.size
}

/**
 * Document-wide statistics used by the per-page model.
 *
 * Two facts have to be measured across pages, not per page: which margin lines
 * are running furniture, and what the body font size is. Both are counted from a
 * sample so a 2000-page document does not need a full pass before the first page
 * renders.
 * @param pages - sampled `{ words }` arrays in reading order.
 * @returns `{ drop: Set<string>, bodySize: number }`.
 */
export function analyseDocument(pages) {
  const counts = new Map()
  /** rounded font size -> word count */
  const sizeCounts = new Map()
  let sampled = 0
  for (const words of pages) {
    sampled += 1
    const rows = new Map()
    for (const word of words) {
      const bucket = Math.round((word.size || 0) * 2) / 2
      if (bucket > 0) sizeCounts.set(bucket, (sizeCounts.get(bucket) || 0) + 1)
      if (word.y < MARGIN_TOP || word.b[3] > MARGIN_BOTTOM) {
        const key = Math.round(word.y * 400)
        const row = rows.get(key)
        if (row === undefined) rows.set(key, [word])
        else row.push(word)
      }
    }
    for (const row of rows.values()) {
      row.sort((left, right) => left.b[0] - right.b[0])
      const text = row.map(word => word.t).join(' ')
      const sig = signatureOf(text)
      if (sig === '' || text.length < 2) continue
      counts.set(sig, (counts.get(sig) || 0) + 1)
    }
  }
  const threshold = Math.max(2, Math.ceil(sampled * 0.12))
  const drop = new Set()
  for (const [sig, count] of counts) if (count >= threshold) drop.add(sig)

  // The body size is the size carrying the most words: body text vastly outnumbers
  // headings, captions and footnotes in any real standard.
  let bodySize = 0
  let best = 0
  for (const [size, count] of sizeCounts) {
    if (count > best || (count === best && size < bodySize)) {
      best = count
      bodySize = size
    }
  }
  return { drop: drop, bodySize: bodySize, sampled: sampled }
}

/** Round a normalized coordinate. */
function round4(value) {
  return Math.round(value * 10000) / 10000
}
