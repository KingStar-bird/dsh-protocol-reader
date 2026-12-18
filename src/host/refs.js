/**
 * Smart Jump: resolve in-text references to page anchors.
 *
 * A standard is a graph of references — "see Figure 8", "as defined in Table 10",
 * "according to 9.4.6", "C9-26" — and reading it means following those edges.
 * Every target is already in the artifacts we build: section numbers in the
 * outline, figure/table numbers in the knowledge base, clause ids in
 * `clauses.jsonl`. This module turns a page's words into clickable references.
 *
 * Resolution is strict: a match only becomes a reference when it resolves to a
 * real target. That keeps false positives (a version string "1.4.1" that is not a
 * section) out of the text layer.
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** Parse a TSV file whose first row is a header. */
async function readTsv(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }
  const lines = text.split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return []
  const header = lines[0].split('\t').map(name => name.trim())
  const rows = []
  for (const line of lines.slice(1)) {
    const parts = line.split('\t')
    const row = {}
    for (let index = 0; index < header.length; index += 1) row[header[index]] = parts[index] === undefined ? '' : parts[index]
    rows.push(row)
  }
  return rows
}

/** Parse a JSONL file, ignoring torn lines. */
async function readJsonl(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      // A torn line from a crash is ignored, the same way the annotation store
      // treats its own log.
    }
  }
  return rows
}

/** Section number at the start of an outline title, e.g. `9.4.6 Reserved...`. */
const SECTION_PREFIX = /^(\d+(?:\.\d+){1,})\s+\S/
/** `Figure 8`, `Table 10`. */
const FIGURE_TABLE = /\b(Figure|Table)\s+(\d+)\b/g
/** A dotted section number such as 9.4.6 (two or more dots). */
const SECTION_NUMBER = /\b(\d+(?:\.\d+){2,})\b/g
/** A clause id such as C9-26 or o9-26. */
const CLAUSE_ID = /\b([Co]\d+-\d+)\b/g

/** Build a `Map` from the outline of a document: section number -> `{ page, title }`. */
export function sectionIndex(outline) {
  const map = new Map()
  for (const entry of outline || []) {
    if (entry === null || typeof entry !== 'object') continue
    const match = SECTION_PREFIX.exec(String(entry.title || ''))
    if (match === null) continue
    const number = match[1]
    if (map.has(number)) continue
    map.set(number, { page: Number(entry.page) || 1, title: String(entry.title || '').trim() })
  }
  return map
}

/**
 * Resolve a figure/table label to its page.
 * @param kind - `figures` | `tables`.
 * @param number - the number shown in the text.
 * @param index - `{ figures: Map, tables: Map }`.
 * @returns `{ page, title }` or `undefined`.
 */
export function targetOf(kind, number, index) {
  const table = kind === 'figures' ? index.figures : index.tables
  return table === undefined ? undefined : table.get(String(number))
}

/**
 * Build the document's reference index.
 *
 * The knowledge base is the fast path (`figures.tsv`, `tables.tsv`,
 * `clauses.jsonl`). When a document has no KB yet, figures and tables are found
 * by scanning page models for a label at the start of a block — slower (about
 * 1.7 s for 2,000 pages) but it means Smart Jump works before the KB is built.
 * @param doc - the document summary (`outline` is required).
 * @param cacheDir - the document cache directory.
 * @param kbEntry - the KB registry row, or `undefined`.
 * @returns `{ sections, figures, tables, clauses }` maps.
 */
export async function buildRefIndex(doc, cacheDir, kbEntry) {
  const sections = sectionIndex(doc && doc.outline)
  const figures = new Map()
  const tables = new Map()
  const clauses = new Map()

  if (kbEntry !== undefined && kbEntry.kbDir !== undefined) {
    for (const row of await readTsv(join(kbEntry.kbDir, 'figures.tsv'))) {
      const page = Number(row.page)
      if (row.number !== '' && page > 0) figures.set(String(row.number), { page, title: row.title || '', blockId: row.blockId || undefined })
    }
    for (const row of await readTsv(join(kbEntry.kbDir, 'tables.tsv'))) {
      const page = Number(row.page)
      if (row.number !== '' && page > 0) tables.set(String(row.number), { page, title: row.title || '', blockId: row.blockId || undefined })
    }
    for (const row of await readJsonl(join(kbEntry.kbDir, 'clauses.jsonl'))) {
      const page = Number(row.page)
      if (page <= 0) continue
      for (const id of row.ids || []) {
        const key = String(id)
        if (!clauses.has(key)) clauses.set(key, { page, title: String(row.sectionTitle || row.section || ''), blockId: row.blockId || undefined })
      }
    }
  }

  // Always scan the page models too, filling only numbers the KB does not have.
  // A caption that shares its block with body text (so the KB's length-capped
  // caption detector skipped it) is still a visible "Figure 6" in the text, and
  // an unresolved reference there is a dead click. The KB stays authoritative
  // wherever it has an entry.
  let files = []
  try {
    files = (await readdir(join(cacheDir, 'pages'))).filter(name => /^p\d+\.json$/.test(name)).sort()
  } catch {
    return { sections, figures, tables, clauses }
  }
  for (const file of files) {
    let model
    try {
      model = JSON.parse(await readFile(join(cacheDir, 'pages', file), 'utf8'))
    } catch {
      continue
    }
    const page = Number(model.page) || Number(file.slice(1, 5)) || 0
    if (page <= 0) continue
    for (const block of model.blocks || []) {
      const text = String(block.text || '').trim()
      // Skip "List of Figures/Tables" entries (dot leaders to a page number).
      if (/[.\u00b7\u2026]{3,}/.test(text)) continue
      const figure = /^Figure\s+(\d+)\b[.:]?\s*(.*)$/.exec(text)
      if (figure !== null) {
        if (!figures.has(figure[1])) figures.set(figure[1], { page, title: figure[2].slice(0, 120), blockId: block.id })
        continue
      }
      const table = /^Table\s+(\d+)\b[.:]?\s*(.*)$/.exec(text)
      if (table !== null && !tables.has(table[1])) tables.set(table[1], { page, title: table[2].slice(0, 120), blockId: block.id })
    }
  }
  return { sections, figures, tables, clauses }
}

/**
 * Map joined-text character offsets back to word indices.
 *
 * The words are joined with single spaces, the same way the reader's search
 * index does it, so an offset range can be turned into the span range the client
 * highlights.
 * @param words - page words `[{ t }]`.
 * @returns `{ text, starts }` where `starts[i]` is word i's offset in `text`.
 */
export function joinWords(words) {
  const list = Array.isArray(words) ? words : []
  const starts = []
  const parts = []
  let cursor = 0
  for (const word of list) {
    const text = String(word && word.t !== undefined ? word.t : '')
    starts.push(cursor)
    parts.push(text)
    cursor += text.length + 1
  }
  return { text: parts.join(' '), starts }
}

/**
 * Word range covering a joined-text offset range. Both ends are inclusive.
 * @param starts - word offsets from `joinWords`.
 * @param from - match start offset.
 * @param to - match end offset (exclusive).
 * @returns `{ fromWord, toWord }` or `undefined` when the range is empty.
 */
export function wordsForOffsets(starts, from, to) {
  if (starts.length === 0 || to <= from) return undefined
  let fromWord // first word whose end is past `from`
  let toWord = -1
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] - 1 : Number.MAX_SAFE_INTEGER
    if (fromWord === undefined && end > from) fromWord = index
    if (start < to) toWord = index
  }
  if (fromWord === undefined || toWord < fromWord) return undefined
  return { fromWord, toWord }
}

/**
 * Every resolvable reference on one page.
 * @param model - the page model.
 * @param index - the reference index from `buildRefIndex`.
 * @returns `[{ kind, label, targetPage, targetTitle, fromWord, toWord }]`.
 */
export function pageRefs(model, index) {
  const words = (model && model.words) || []
  const { text, starts } = joinWords(words)
  if (text === '') return []
  const refs = []
  const seen = new Set()
  const push = (kind, label, target, from, to) => {
    if (target === undefined || target.page === undefined) return
    const range = wordsForOffsets(starts, from, to)
    if (range === undefined) return
    // One clickable span per label per word range; the same "Table 10" mentioned
    // twice is two clickable spans, so the key includes the range.
    const key = `${kind}:${label}:${range.fromWord}:${range.toWord}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({
      kind,
      label,
      targetPage: target.page,
      targetTitle: target.title || '',
      targetBlockId: target.blockId || undefined,
      fromWord: range.fromWord,
      toWord: range.toWord,
    })
  }

  const figureTable = new RegExp(FIGURE_TABLE.source, 'g')
  let match
  while ((match = figureTable.exec(text)) !== null) {
    const kind = match[1] === 'Figure' ? 'figures' : 'tables'
    push(kind === 'figures' ? 'figure' : 'table', `${match[1]} ${match[2]}`, targetOf(kind, match[2], index), match.index, match.index + match[0].length)
  }

  const section = new RegExp(SECTION_NUMBER.source, 'g')
  while ((match = section.exec(text)) !== null) {
    push('section', match[1], index.sections.get(match[1]), match.index, match.index + match[0].length)
  }

  const clause = new RegExp(CLAUSE_ID.source, 'g')
  while ((match = clause.exec(text)) !== null) {
    push('clause', match[1], index.clauses.get(match[1]), match.index, match.index + match[0].length)
  }

  refs.sort((left, right) => left.fromWord - right.fromWord || left.toWord - right.toWord)
  return refs
}
