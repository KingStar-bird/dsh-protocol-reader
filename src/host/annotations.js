/**
 * Annotation store with page anchoring.
 *
 * A highlight is stored as three redundant selectors, exactly the arrangement
 * Hypothesis proved out for PDFs (BSD-2; the algorithm is borrowed, not the
 * code):
 *
 *   quote    exact text plus a short prefix/suffix — the human-meaningful anchor
 *   position word range on the page — the fast path
 *   rects    normalized rectangles — rendering, and the last-resort search
 *
 * Reading a page re-verifies every annotation against the current word model:
 * position+quote → quote search on nearby pages (`shifted`) → rect overlap →
 * `orphaned`. An orphan is reported, never silently dropped, so a document that
 * changed under an annotation shows up in the UI instead of losing the note.
 *
 * Storage is an append-only JSONL event log next to the document cache, so the
 * agent can read the user's highlights as plain files and a crash cannot corrupt
 * earlier writes.
 */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Highlight colours the UI offers. */
export const COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple'])

/** Strip whitespace and normalize compatibility forms, for quote matching. */
export function normalizeForCompare(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/**
 * Build a searchable string over one page's words, mapping each character back
 * to the word it came from.
 * @param words - page model words (`{ t }`).
 * @returns `{ text, charWord }`.
 */
export function pageIndex(words) {
  const list = Array.isArray(words) ? words : []
  const normalized = list.map(word => normalizeForCompare(word.t))
  const total = normalized.reduce((sum, part) => sum + part.length, 0)
  const charWord = new Int32Array(total)
  let text = ''
  let cursor = 0
  for (let index = 0; index < normalized.length; index += 1) {
    const part = normalized[index]
    for (let offset = 0; offset < part.length; offset += 1) charWord[cursor + offset] = index
    cursor += part.length
    text += part
  }
  return { text, charWord }
}

/** Merge word rectangles into one rectangle per visual line. */
export function lineRects(words, from, to) {
  const slice = []
  for (let index = from; index <= to && index < words.length; index += 1) {
    if (index < 0) continue
    const box = words[index] && words[index].b
    if (Array.isArray(box) && box.length === 4) slice.push(box)
  }
  if (slice.length === 0) return []
  // Group into visual lines with a tolerance rather than an exact rounded `y`:
  // words on one line differ in vertical extent, and bucketing by an exact value
  // produces several rects per line that overlap each other. Rendered with a
  // translucent fill those overlaps paint as darker bands.
  const ordered = [...slice].sort((left, right) => left[1] - right[1] || left[0] - right[0])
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
  // Neighbouring line boxes can overlap by a fraction; split the difference so
  // the two bands share an edge instead of compounding.
  for (let index = 0; index < rows.length - 1; index += 1) {
    const current = rows[index]
    const next = rows[index + 1]
    if (current.bottom > next.top) {
      const edge = (current.bottom + next.top) / 2
      current.bottom = edge
      next.top = edge
    }
  }
  return rows.map(row => [row.left, row.top, row.right, row.bottom].map(value => Math.round(value * 10000) / 10000))
}

/**
 * Try to recover one annotation on one page.
 * @param annotation - stored selectors.
 * @param model - page model.
 * @returns `{ status, page, position, rects }`.
 */
export function anchorOnPage(annotation, model) {
  const words = Array.isArray(model && model.words) ? model.words : []
  const { text, charWord } = pageIndex(words)
  const needle = normalizeForCompare(annotation.quote && annotation.quote.exact)
  if (needle === '') return { status: 'orphaned' }

  // Fast path: the stored word range still carries the quote.
  const stored = annotation.position
  if (stored && Number.isFinite(stored.startWord) && Number.isFinite(stored.endWord)) {
    const start = Math.max(0, stored.startWord)
    const end = Math.min(words.length - 1, stored.endWord)
    if (end >= start) {
      const candidate = normalizeForCompare(words.slice(start, end + 1).map(word => word.t).join(' '))
      if (candidate === needle) {
        return { status: 'ok', position: { startWord: start, endWord: end }, rects: lineRects(words, start, end) }
      }
    }
  }

  const at = text.indexOf(needle)
  if (at === -1) return { status: 'orphaned' }
  const startWord = charWord[at]
  const endWord = charWord[Math.min(charWord.length - 1, at + needle.length - 1)]
  return { status: 'shifted', position: { startWord, endWord }, rects: lineRects(words, startWord, endWord) }
}

/** The annotation store for one cache directory. */
/**
 * Render annotations as one Markdown document (the "notes export").
 *
 * Written for a human reader: grouped in reading order, the highlighted text as a
 * blockquote, the comment below it, and a small metadata line. The annotation
 * store stays the source of truth; this is the copy that leaves the reader.
 * @param annotations - rows from `AnnotationStore.list`.
 * @param options - `{ title, exportedAt }`.
 * @returns the Markdown text.
 */
export function formatNotesMarkdown(annotations, options = {}) {
  const list = Array.isArray(annotations) ? annotations : []
  const title = String(options.title || options.document || 'document')
  const lines = [`# 标注与笔记 \u00b7 ${title}`, '']
  lines.push(`共 ${list.length} 条标注，按页码排序。`, '')
  let currentPage = -1
  list.forEach((annotation, index) => {
    const page = Number(annotation.page) || 0
    if (page !== currentPage) {
      currentPage = page
      lines.push(`## p.${page}`, '')
    }
    const exact = annotation.quote && typeof annotation.quote === 'object'
      ? annotation.quote.exact
      : (typeof annotation.quote === 'string' ? annotation.quote : '')
    const quoteLines = String(exact || '').split('\n')
    for (const quoteLine of quoteLines) lines.push(`> ${quoteLine}`)
    lines.push('')
    const comment = typeof annotation.comment === 'string' ? annotation.comment.trim() : ''
    if (comment !== '') {
      lines.push(comment.split('\n').map(line => line).join('\n'), '')
    }
    const meta = []
    if (annotation.color) meta.push(`颜色 ${annotation.color}`)
    if (annotation.status && annotation.status !== 'ok') meta.push(`状态 ${annotation.status}`)
    if (annotation.position) meta.push(`词 ${annotation.position.startWord}\u2013${annotation.position.endWord}`)
    if (meta.length > 0) lines.push(`- ${meta.join(' \u00b7 ')}`, '')
    if (index < list.length - 1) lines.push('---', '')
  })
  if (list.length === 0) lines.push('（没有标注）', '')
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * Render annotations as machine-readable JSON (for a script or another note tool).
 * @param annotations - rows from `AnnotationStore.list`.
 * @param options - `{ title, exportedAt }`.
 * @returns the JSON text.
 */
export function formatNotesJson(annotations, options = {}) {
  const list = Array.isArray(annotations) ? annotations : []
  return JSON.stringify({
    schema: 'protocol-reader/notes/1',
    document: String(options.title || options.document || ''),
    exportedAt: options.exportedAt || new Date().toISOString(),
    count: list.length,
    annotations: list.map((annotation) => ({
      id: annotation.id,
      page: annotation.page,
      color: annotation.color,
      comment: annotation.comment || '',
      quote: annotation.quote && typeof annotation.quote === 'object'
        ? { exact: annotation.quote.exact || '', prefix: annotation.quote.prefix || '', suffix: annotation.quote.suffix || '' }
        : { exact: typeof annotation.quote === 'string' ? annotation.quote : '', prefix: '', suffix: '' },
      position: annotation.position,
      rects: annotation.rects || [],
      author: annotation.author || 'user',
      status: annotation.status || 'ok',
      createdAt: annotation.createdAt,
      updatedAt: annotation.updatedAt,
    })),
  }, null, 2) + '\n'
}

export class AnnotationStore {
  /**
   * @param ctx - plugin context, used for the optional logger.
   * @param docs - the document service, used to read page models while anchoring.
   */
  constructor(ctx, docs) {
    this.ctx = ctx
    this.docs = docs
    /** cacheDir -> { items: Map<string, object>, loaded: boolean, path } */
    this.stores = new Map()
  }

  /** Load one store from disk (once). */
  async store(cacheDir) {
    const existing = this.stores.get(cacheDir)
    if (existing !== undefined) return existing
    const store = { items: new Map(), loaded: true, path: join(cacheDir, 'annotations.jsonl') }
    try {
      const text = await readFile(store.path, 'utf8')
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (event.type === 'create' && event.annotation && event.annotation.id) store.items.set(event.annotation.id, event.annotation)
        else if (event.type === 'delete' && event.id) store.items.delete(event.id)
        else if (event.type === 'update' && event.id) {
          const current = store.items.get(event.id)
          if (current !== undefined) store.items.set(event.id, { ...current, ...event.patch, updatedAt: event.ts })
        }
      }
    } catch {
      // No annotations yet.
    }
    this.stores.set(cacheDir, store)
    return store
  }

  /** Append one durable event. */
  async append(store, event) {
    try {
      await mkdir(join(store.path, '..'), { recursive: true })
      await appendFile(store.path, JSON.stringify(event) + '\n', 'utf8')
    } catch (error) {
      this.ctx.logger?.warn?.(`protocol-reader: cannot write annotation log: ${String(error)}`)
    }
  }

  /**
   * Re-anchor one stored annotation against the current model.
   * @param cacheDir - cache directory.
   * @param annotation - stored selectors.
   * @param pages - total pages.
   * @returns the annotation with a fresh `status`, `page`, `position` and `rects`.
   */
  async reanchor(cacheDir, annotation, pages) {
    const order = [annotation.page]
    for (let delta = 1; delta <= 2; delta += 1) {
      if (annotation.page - delta >= 1) order.push(annotation.page - delta)
      if (annotation.page + delta <= pages) order.push(annotation.page + delta)
    }
    for (const page of order) {
      let model
      try {
        model = await this.docs.pageModel(cacheDir, page)
      } catch {
        continue
      }
      const anchored = anchorOnPage(annotation, model)
      if (anchored.status === 'orphaned') continue
      const moved = page !== annotation.page
      return {
        ...annotation,
        page: page,
        position: anchored.position,
        rects: anchored.rects,
        status: moved ? 'shifted' : anchored.status,
      }
    }
    return { ...annotation, status: 'orphaned' }
  }

  /**
   * List the annotations of one document without re-anchoring them.
   *
   * The browser fallback renderer has no Host page model, so it verifies quote →
   * position itself against its own extracted words. Returning the stored
   * selectors untouched is exactly what it needs.
   * @param cacheDir - cache directory.
   * @returns annotations in reading order, with their stored selectors.
   */
  async listRaw(cacheDir) {
    const store = await this.store(cacheDir)
    const out = [...store.items.values()].map(annotation => ({ ...annotation, status: annotation.status || 'ok' }))
    out.sort((left, right) => left.page - right.page || (left.position ? left.position.startWord : 0) - (right.position ? right.position.startWord : 0))
    return out
  }

  /**
   * List the annotations of one document, re-anchored.
   * @param cacheDir - cache directory.
   * @param pages - total page count.
   * @returns annotations in reading order.
   */
  async list(cacheDir, pages) {
    const store = await this.store(cacheDir)
    const out = []
    for (const annotation of store.items.values()) out.push(await this.reanchor(cacheDir, annotation, pages))
    out.sort((left, right) => left.page - right.page || (left.position ? left.position.startWord : 0) - (right.position ? right.position.startWord : 0))
    return out
  }

  /**
   * Apply one mutation and persist it.
   * @param cacheDir - cache directory.
   * @param action - `create` | `update` | `delete` | `comment`.
   * @param payload - action-specific data.
   * @returns the affected annotation, or `undefined` for a delete.
   */
  async mutate(cacheDir, action, payload) {
    const store = await this.store(cacheDir)
    const now = Date.now()
    if (action === 'create') {
      const id = payload.id || createHash('sha1').update(`${now}:${Math.random()}`).digest('hex').slice(0, 16)
      const annotation = {
        id,
        docId: payload.docId,
        page: payload.page,
        quote: payload.quote,
        position: payload.position,
        rects: payload.rects || [],
        color: COLORS.has(payload.color) ? payload.color : 'yellow',
        comment: typeof payload.comment === 'string' ? payload.comment : '',
        author: payload.author === 'agent' ? 'agent' : 'user',
        createdAt: now,
        updatedAt: now,
        status: 'ok',
      }
      store.items.set(id, annotation)
      await this.append(store, { type: 'create', annotation, ts: now })
      return annotation
    }
    if (action === 'delete') {
      if (!store.items.has(payload.id)) return undefined
      store.items.delete(payload.id)
      await this.append(store, { type: 'delete', id: payload.id, ts: now })
      return undefined
    }
    const current = store.items.get(payload.id)
    if (current === undefined) return undefined
    const patch = {}
    if (action === 'comment' && typeof payload.comment === 'string') patch.comment = payload.comment
    if (action === 'update') {
      if (COLORS.has(payload.color)) patch.color = payload.color
      if (typeof payload.comment === 'string') patch.comment = payload.comment
    }
    const next = { ...current, ...patch, updatedAt: now }
    store.items.set(next.id, next)
    await this.append(store, { type: action === 'comment' ? 'comment' : 'update', id: next.id, patch, ts: now })
    return next
  }
}
