/**
 * Address parsing, small helpers, and the rectangle geometry shared
 * by selection bands and annotation highlights.
 */
import { FILE_ADDRESS_PREFIX } from './constants.js'

    // ------------------------------------------------------------------- utils
    /** Component-encoded segment decode that never throws. */
    function decodeSegment(segment) {
      try { return decodeURIComponent(segment) } catch { return segment }
    }


    /** Parse a `dsh-resource://file/...` address (mirrors the Host copy). */
    function parseFileAddress(address) {
      if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
      const end = address.search(/[?#]/)
      const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end)
      const parts = body.split('/')
      const scope = parts.shift()
      if (scope === 'session') {
        const id = parts.shift()
        if (!id || parts.length === 0) return undefined
        return { scope, sessionId: decodeSegment(id), path: parts.map(decodeSegment).join('/') }
      }
      if (scope === 'absolute') {
        const unc = parts[0] === '' && parts.length > 1
        const segments = (unc ? parts.slice(1) : parts).map(decodeSegment)
        if (segments.length === 0 || segments[0] === '') return undefined
        if (unc) return { scope, path: `//${segments.join('/')}` }
        return { scope, path: /^[A-Za-z]:$/.test(segments[0]) ? segments.join('/') : `/${segments.join('/')}` }
      }
      return undefined
    }


    /** Tab chip text: the decoded basename. */
    function titleOf(address) {
      const text = String(address)
      const name = text.slice(text.lastIndexOf('/') + 1)
      if (!name) return text
      return decodeSegment(name)
    }


    /** Join style fragments, dropping falsy ones. */
    function sx() {
      const out = {}
      for (let index = 0; index < arguments.length; index += 1) {
        const part = arguments[index]
        if (part) Object.assign(out, part)
      }
      return out
    }


    const clamp = (value, min, max) => Math.min(max, Math.max(min, value))


    /** Nested outline built from flat bookmark rows. */
    function buildOutlineTree(rows) {
      const roots = []
      const stack = []
      for (const row of rows) {
        const node = { title: row.title, page: row.page, level: row.level, children: [] }
        while (stack.length > 0 && stack[stack.length - 1].level >= row.level) stack.pop()
        if (stack.length === 0) roots.push(node)
        else stack[stack.length - 1].children.push(node)
        stack.push(node)
      }
      return roots
    }


    /** Normalized rectangles for a word range, merged per visual line. */
    /**
     * Merge boxes into one band per visual line, never overlapping.
     *
     * Words on one line differ slightly in vertical extent (descenders, super-
     * scripts, a different font size), so grouping by an exact rounded `y` splits a
     * line into overlapping rects — and translucent overlaps read as darker bands.
     * Grouping with a tolerance, then clamping each band to the next one's top,
     * gives a single clean stripe per line.
     * @param boxes - normalized `[x0, y0, x1, y1]` rectangles.
     * @returns non-overlapping rects, top to bottom.
     */
    function mergeRectRows(boxes) {
      const selected = boxes.filter(box => Array.isArray(box) && box.length === 4)
      if (selected.length === 0) return []
      const ordered = [...selected].sort((left, right) => left[1] - right[1] || left[0] - right[0])
      const rows = []
      for (const box of ordered) {
        const height = Math.max(0.004, box[3] - box[1])
        const row = rows.find(candidate => Math.abs(candidate.top - box[1]) <= height * 0.55)
        if (row === undefined) {
          rows.push({ top: box[1], bottom: box[3], left: box[0], right: box[2] })
        } else {
          row.top = Math.min(row.top, box[1])
          row.bottom = Math.max(row.bottom, box[3])
          row.left = Math.min(row.left, box[0])
          row.right = Math.max(row.right, box[2])
        }
      }
      rows.sort((left, right) => left.top - right.top)
      // Adjacent line boxes can overlap by a fraction of a point; split the
      // difference so the two stripes share an edge instead of compounding.
      for (let index = 0; index < rows.length - 1; index += 1) {
        const current = rows[index]
        const next = rows[index + 1]
        if (current.bottom > next.top) {
          const edge = (current.bottom + next.top) / 2
          current.bottom = edge
          next.top = edge
        }
      }
      return rows.map(row => [row.left, row.top, row.right, row.bottom])
    }


    /** Split text into comparable tokens: lower-case, punctuation dropped. */
    function normalizeTokens(text) {
      return String(text === undefined || text === null ? '' : text)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter(token => token !== '')
    }

    /**
     * Vertical position of a heading inside its page.
     *
     * Jumping to a section by page number alone lands on the page's top edge, which
     * on a book page is often a running header or the tail of the previous section.
     * Finding the heading's own baseline lets the reader scroll it into view.
     *
     * Matching is token-based and case/punctuation-insensitive, because the outline
     * title and the typeset words rarely agree exactly (`9.6.1.1.2 BTH:Destination`
     * versus `9.6.1.1.2 BTH: Destination`). A prefix match is required, longest
     * first, so a closely-worded line elsewhere on the page does not win.
     * @param words - the page's words (`{ t, b }`, `b` normalized).
     * @param title - the outline title.
     * @returns the normalized top coordinate (0..1), or `undefined` when the
     *   heading cannot be located.
     */
    function headingOffset(words, title) {
      if (!Array.isArray(words) || words.length === 0) return undefined
      const wanted = normalizeTokens(title)
      if (wanted.length === 0) return undefined

      // Flatten to tokens, remembering the word each token came from.
      const flat = []
      for (let index = 0; index < words.length; index += 1) {
        const tokens = normalizeTokens(words[index] && words[index].t)
        for (const token of tokens) flat.push({ token, index })
      }
      if (flat.length === 0) return undefined

      for (let need = Math.min(wanted.length, 6); need >= 1; need -= 1) {
        // A prefix made only of numbers (`9.6`) matches the front of every deeper
        // heading too (`9.6.1.1.2`), so it identifies nothing; refuse rather than
        // anchor on the wrong line. The same guard covers the single-token case.
        const prefix = wanted.slice(0, need)
        if (prefix.every(token => /^\d+$/.test(token))) continue
        // A single token is also only trusted in the upper part of the page: it is
        // far more likely to appear again in body text or a footnote.
        for (let start = 0; start + need <= flat.length; start += 1) {
          let matched = true
          for (let offset = 0; offset < need; offset += 1) {
            if (flat[start + offset].token !== wanted[offset]) {
              matched = false
              break
            }
          }
          if (!matched) continue
          const box = words[flat[start].index] && words[flat[start].index].b
          if (!Array.isArray(box) || box.length !== 4) continue
          // A match inside the running header is the chapter name repeated on every
          // page, not the heading the caller asked for.
          if (box[1] <= 0.06) continue
          if (need === 1 && box[1] > 0.7) continue
          return box[1]
        }
      }
      return undefined
    }

    /**
     * Whether a pointer press landed outside the element marked by `selector`.
     *
     * Exists because of a real bug: the outline context menu closed itself in a
     * capture-phase `pointerdown` listener, which runs before anything *inside* the
     * menu can stop propagation. The menu was unmounted on press, so the following
     * `click` never reached its own button and the command silently did nothing.
     * The listener has to recognise its own subtree and bail out.
     * @param target - the event target.
     * @param selector - marks the region that must not dismiss (e.g. the menu).
     * @returns `true` when the press should dismiss.
     */
    function isPressOutside(target, selector) {
      if (target === null || target === undefined) return true
      if (typeof target.closest !== 'function') return true
      return target.closest(selector) === null
    }

    /**
     * Page of the adjacent major section.
     *
     * "Next section" cannot mean "the next bookmark": a standard carries thousands
     * of them, so consecutive entries are often a page apart and the shortcut
     * degenerates into a page turn (measured on the 2246-entry IB outline: median
     * jump 2 pages). Major headings — level 2, i.e. `9.6 …` rather than `9.6.1.1.2`
     * — give a median jump of 7 pages, which is what a reader skimming a spec
     * expects.
     * @param outline - the document outline rows (`{ title, level, page }`).
     * @param fromPage - the page being read.
     * @param direction - `1` forward, `-1` backward.
     * @returns the target page, or `undefined` when there is none.
     */
    function adjacentSectionPage(outline, fromPage, direction) {
      const row = adjacentSectionRow(outline, fromPage, direction)
      return row === undefined ? undefined : row.page
    }

    /**
     * The adjacent major section itself, so the caller can also scroll to its
     * heading line rather than only to the page's top edge.
     * @param outline - the document outline rows (`{ title, level, page }`).
     * @param fromPage - the page being read.
     * @param direction - `1` forward, `-1` backward.
     * @returns `{ title, level, page }`, or `undefined`.
     */
    function adjacentSectionRow(outline, fromPage, direction) {
      const rows = (Array.isArray(outline) ? outline : [])
        .filter(row => row && Number.isFinite(row.page) && row.page > 0 && Number.isFinite(row.level))
        .sort((left, right) => left.page - right.page || left.level - right.level)
      if (rows.length === 0) return undefined
      // Prefer level 2. A document whose outline is shallower than that (or that
      // uses a flat one-level outline) falls back to the next level available, so
      // the key still moves by a section rather than a page.
      let cap = 2
      if (!rows.some(row => row.level <= 2)) cap = Math.min(...rows.map(row => row.level)) + 1
      if (direction > 0) {
        const next = rows.find(row => row.level <= cap && row.page > fromPage)
        if (next !== undefined) return next
        // Nothing left at that depth: fall back to any heading ahead of the page.
        return rows.find(row => row.page > fromPage)
      }
      let previous
      for (const row of rows) {
        if (row.page >= fromPage) break
        if (row.level <= cap) previous = row
      }
      return previous
    }

    /**
     * Map a character range in a page's search text back to word indices.
     *
     * The search text is `words.map(w => w.t).join(' ')` on both sides of the
     * wire, so offsets translate exactly: word i occupies
     * `[offset, offset + length)` and the next word starts one space later.
     * @param words - the page's words.
     * @param start - match start offset.
     * @param end - match end offset (exclusive).
     * @returns `{ fromWord, toWord }`, clamped to the available words.
     */
    function wordRangeForOffsets(words, start, end) {
      if (!Array.isArray(words) || words.length === 0) return { fromWord: 0, toWord: 0 }
      // Accept both the page model's `{ t }` words and bare strings: a caller that
      // passes the wrong shape must not silently compute offsets against empties.
      const textOf = (word) => {
        if (typeof word === 'string') return word
        if (word !== null && typeof word === 'object' && typeof word.t === 'string') return word.t
        return ''
      }
      let offset = 0
      let fromWord = -1
      let toWord = -1
      for (let index = 0; index < words.length; index += 1) {
        const length = textOf(words[index]).length
        if (fromWord === -1 && start < offset + length) fromWord = index
        if (end <= offset + length) {
          toWord = index
          break
        }
        offset += length + 1
      }
      if (fromWord === -1) fromWord = words.length - 1
      if (toWord === -1 || toWord < fromWord) toWord = fromWord
      return { fromWord: fromWord, toWord: toWord }
    }

    /**
     * Rects of a word range, one per visual line, never overlapping.
     *
     * @param words - the page's word list.
     * @param from - first word index.
     * @param to - last word index.
     * @returns non-overlapping normalized rects, top to bottom.
     */
    function rangeRects(words, from, to) {
      const start = Math.max(0, from)
      const end = Math.min(words.length - 1, to)
      if (end < start) return []
      const boxes = []
      for (let index = start; index <= end; index += 1) {
        const box = words[index] && words[index].b
        if (Array.isArray(box) && box.length === 4) boxes.push(box)
      }
      return mergeRectRows(boxes)
    }


    /**
     * Word index -> Smart Jump reference covering it.
     *
     * A reference spans several words (`Figure 8`, `Table 10`, `9.4.6`) and the
     * page layer is word-by-word, so every word in the span must know the
     * reference to make the whole label clickable. A word belongs to at most one
     * reference; the first (leftmost, from the sorted ref list) wins.
     * @param refs - `[{ fromWord, toWord, ... }]` from `/api/refs`.
     * @returns a `Map<number, ref>`.
     */
    function buildRefLookup(refs) {
      const lookup = new Map()
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (ref === null || typeof ref !== 'object') continue
        const from = Number(ref.fromWord)
        const to = Number(ref.toWord)
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue
        for (let index = from; index <= to; index += 1) {
          if (!lookup.has(index)) lookup.set(index, ref)
        }
      }
      return lookup
    }


    /**
     * Logical reading anchor at a scroll offset: which page's top is at (or
     * above) the viewport and how far down that page the viewport is.
     *
     * `pageOffsets` is the prefix-sum array of page tops (`pageOffsets[i]` is
     * the scroll offset of page `i + 1`; the last entry is the total content
     * height). A raw `scrollTop` is not a stable reading position: page heights
     * are proportional to the sheet width, so opening the side panel, resizing
     * the window, zooming or toggling bilingual mode rescales the whole column
     * and the same pixel offset lands on a different page. `{ page, fraction }`
     * is the position that survives a re-layout.
     * @param pageOffsets - page tops, strictly increasing, length pages + 1.
     * @param top - scrollTop in the current layout.
     * @returns `{ page, fraction }`: 1-based page, fraction in `[0, 1)` of the
     *   page height below its top.
     */
    function scrollAnchor(pageOffsets, top) {
      const offsets = Array.isArray(pageOffsets) ? pageOffsets : []
      const pages = Math.max(0, offsets.length - 1)
      if (pages === 0) return { page: 1, fraction: 0 }
      let low = 0
      let high = offsets.length - 1
      let page = 0
      const offset = Math.max(0, Number(top) || 0)
      while (low <= high) {
        const mid = (low + high) >> 1
        if (offsets[mid] <= offset) { page = mid; low = mid + 1 } else high = mid - 1
      }
      const start = offsets[page] || 0
      const end = offsets[page + 1] || (start + 1)
      return {
        page: Math.min(page + 1, pages),
        fraction: clamp((offset - start) / Math.max(1, end - start), 0, 1),
      }
    }

    /**
     * Inverse of `scrollAnchor`: the scrollTop that puts the anchor at the top
     * of the viewport in the layout described by `pageOffsets`.
     * @param pageOffsets - page tops for the layout being restored.
     * @param anchor - `{ page, fraction }` from `scrollAnchor`.
     * @returns scrollTop, clamped to the document's scrollable content.
     */
    function anchorScrollTop(pageOffsets, anchor) {
      const offsets = Array.isArray(pageOffsets) ? pageOffsets : []
      const pages = Math.max(0, offsets.length - 1)
      if (pages === 0 || anchor === null || typeof anchor !== 'object') return 0
      const page = clamp(Math.round(Number(anchor.page) || 1), 1, pages)
      const start = offsets[page - 1] || 0
      const end = offsets[page] === undefined ? start : offsets[page]
      const fraction = clamp(Number(anchor.fraction) || 0, 0, 1)
      return Math.max(0, start + fraction * Math.max(1, end - start))
    }


    /** Build a `dsh-resource://file/absolute/…` address from a Host path. */
    function addressOfPath(path) {
      const normalized = String(path || '').replace(/\\/g, '/')
      const unc = normalized.startsWith('//')
      const stripped = normalized.replace(/^\/+/, '')
      const encoded = stripped.split('/').map((segment) => {
        try {
          return encodeURIComponent(segment).replace(/%3A/gi, ':')
        } catch {
          return segment
        }
      }).join('/')
      return `${FILE_ADDRESS_PREFIX}absolute/${unc ? '/' : ''}${encoded}`
    }


export { decodeSegment, parseFileAddress, titleOf, sx, clamp, buildOutlineTree, mergeRectRows, rangeRects, addressOfPath, wordRangeForOffsets, adjacentSectionPage, adjacentSectionRow, headingOffset, isPressOutside, buildRefLookup, scrollAnchor, anchorScrollTop }
