/**
 * Bilingual terminology for one document: the "term base".
 *
 * Why this exists: a 2000-page standard translates in hundreds of independent
 * model calls, and nothing forces the model to render `Queue Pair` the same way
 * on page 106 and page 1800. Term drift is what makes a long translation tiring
 * to read. A term base pins each term to one translation, so the reader meets
 * the same word every time.
 *
 * Storage is per document, beside the translation cache
 * (`<cacheDir>/terms-zh.tsv`), so it travels with the document exactly like
 * annotations do. Format, one term per line, tab separated:
 *
 *     en <TAB> zh <TAB> status <TAB> source <TAB> page
 *
 * `status` is `confirmed` (used by translation) or `candidate` (proposed, shown
 * for review). `source` records where the row came from: `kb` (the document's own
 * glossary), `ai` (generated), `manual` (typed by the user) or `import`.
 *
 * Terms are seeded from the document's knowledge base when one exists: the KB
 * already extracted every glossary entry with its English definition, which is
 * exactly the list a translator needs, minus the Chinese.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** The per-document term file, inside the document cache. */
export const TERMS_FILE = 'terms-zh.tsv'

/** Statuses a term row can have. */
const STATUSES = new Set(['confirmed', 'candidate'])

/** How many terms one generation request asks for. */
const GENERATE_BATCH = 60
/** Hard cap per request; the panel loops until nothing is pending. */
const GENERATE_MAX = 120

/** Parse a terms TSV into entries, tolerating a header row and short lines. */
export function parseTerms(text) {
  const entries = []
  const seen = new Set()
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.trim() === '' || line.startsWith('#')) continue
    const parts = line.split('\t')
    const en = (parts[0] || '').trim()
    const zh = (parts[1] || '').trim()
    if (en === '') continue
    // Skip the header row a hand-edited file may carry.
    if (en.toLowerCase() === 'en' && zh.toLowerCase() === 'zh') continue
    const statusRaw = (parts[2] || '').trim().toLowerCase()
    const status = STATUSES.has(statusRaw) ? statusRaw : (zh === '' ? 'candidate' : 'confirmed')
    const key = en.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({
      en: en,
      zh: zh,
      status: status,
      source: (parts[3] || '').trim() || 'manual',
      page: Number(parts[4]) > 0 ? Number(parts[4]) : undefined,
    })
  }
  return entries
}

/** Serialize entries back to TSV (definition text never goes in this file). */
export function formatTerms(entries) {
  const lines = ['en\tzh\tstatus\tsource\tpage']
  for (const entry of entries) {
    const fields = [
      entry.en,
      entry.zh,
      entry.status,
      entry.source,
      entry.page === undefined ? '' : String(entry.page),
    ].map(value => String(value === undefined ? '' : value).replace(/\t/g, ' '))
    lines.push(fields.join('\t'))
  }
  return lines.join('\n') + '\n'
}

/**
 * Collapse rows that differ only in the case of their English column.
 *
 * The reader dedupes case-insensitively when parsing, so an in-memory list that
 * holds both `AM` and `am` would silently shrink after the next reload — a count
 * that changes across a restart is a bug report waiting to happen.
 *
 * The winner keeps a confirmed status if any duplicate had one and a non-empty
 * Chinese name if any duplicate had one, so no reviewer's work is discarded.
 * @param entries - term rows.
 * @returns the de-duplicated rows, in first-seen order.
 */
export function dedupeEntries(entries) {
  const byKey = new Map()
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const en = String(entry.en === undefined ? '' : entry.en).trim()
    if (en === '') continue
    const key = en.toLowerCase()
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, Object.assign({}, entry, { en: en }))
      continue
    }
    const existingZh = String(existing.zh === undefined ? '' : existing.zh).trim()
    const nextZh = String(entry.zh === undefined ? '' : entry.zh).trim()
    if (existingZh === '' && nextZh !== '') existing.zh = nextZh
    if (existing.status !== 'confirmed' && entry.status === 'confirmed') existing.status = 'confirmed'
    if (existing.page === undefined && entry.page !== undefined) existing.page = entry.page
    // A human or agent edit outranks whatever the row was seeded from.
    if ((entry.source === 'manual' || entry.source === 'agent') && existing.source !== 'manual') {
      existing.source = entry.source
    }
  }
  return [...byKey.values()]
}

/**
 * The term base of one or more documents.
 */
export class TermsService {
  /**
   * @param ctx - plugin context, for the LLM.
   * @param config - plugin configuration.
   * @param docs - document service, used for cache directories and the KB link.
   * @param kb - knowledge-base service, used to seed terms from a glossary.
   */
  constructor(ctx, config, docs, kb) {
    this.ctx = ctx
    this.config = config
    this.docs = docs
    this.kb = kb
    /** cacheDir -> entries */
    this.cache = new Map()
  }

  /** Path of a document's term file. */
  pathOf(cacheDir) {
    return join(cacheDir, TERMS_FILE)
  }

  /**
   * Load a document's terms, seeding from its knowledge base on first use.
   *
   * Seeding is what makes the feature usable immediately: the KB build already
   * found every glossary term, so the reviewer starts from a real list instead of
   * an empty table.
   * @param cacheDir - the document cache directory.
   * @returns entries in file order.
   */
  async load(cacheDir) {
    const cached = this.cache.get(cacheDir)
    if (cached !== undefined) return cached
    let entries = []
    let fileExists = false
    try {
      entries = parseTerms(await readFile(this.pathOf(cacheDir), 'utf8'))
      fileExists = true
    } catch {
      entries = []
    }
    if (entries.length === 0 && !fileExists) {
      // The KB contributes two lists: the document's own glossary chapter and the
      // prose-defined terms the builder extracted (`terms-auto.tsv`). Both are
      // candidates — nothing is applied to translations until reviewed.
      // Seeding only happens when the term file does not exist yet: an existing but
      // empty file means the reviewer deleted every term on purpose and must not
      // be silently resurrected on the next process start.
      const seeded = dedupeEntries([...(await this.seedFromKb(cacheDir)), ...(await this.seedAutoTerms(cacheDir))])
      if (seeded.length > 0) {
        entries = seeded
        await this.save(cacheDir, entries)
      }
    }
    this.cache.set(cacheDir, entries)
    return entries
  }

  /**
   * Seed terms from the document's knowledge base glossary.
   *
   * The KB's `glossary.tsv` carries `term`, `definition`, `page` for every entry
   * the document itself defines. Those become `candidate` rows with an empty
   * Chinese column, ready for generation or hand editing.
   * @param cacheDir - the document cache directory.
   * @returns seeded entries, or an empty list when there is no KB.
   */
  async seedFromKb(cacheDir) {
    try {
      const record = await this.kb.find({ path: await this.sourcePathOf(cacheDir) })
      if (record === undefined || record.kbDir === undefined) {
        // The cache directory name is derived from the document path hash, so an
        // unmatched cacheDir simply means no KB was built for this document.
        return []
      }
      const text = await readFile(join(record.kbDir, 'glossary.tsv'), 'utf8')
      const entries = []
      const seen = new Set()
      for (const line of text.split('\n')) {
        const parts = line.split('\t')
        const term = (parts[0] || '').trim()
        if (term === '' || term.toLowerCase() === 'term') continue
        const key = term.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        entries.push({
          en: term,
          zh: '',
          status: 'candidate',
          source: 'kb',
          page: Number(parts[2]) > 0 ? Number(parts[2]) : undefined,
        })
      }
      return entries
    } catch {
      return []
    }
  }

  /**
   * Seed term candidates the knowledge base extracted from the document's prose.
   *
   * `terms-auto.tsv` holds terms the builder found defined in the body text
   * ("Requester: the endpoint that…", "Remote Direct Memory Access (RDMA)") or
   * expanded acronyms, with a page and an occurrence count. They are candidates
   * like any other: review them, then generate/confirm the Chinese name.
   * @param cacheDir - the document cache directory.
   * @returns seeded entries, or an empty list when there are none.
   */
  async seedAutoTerms(cacheDir) {
    try {
      const record = await this.kb.find({ path: await this.sourcePathOf(cacheDir) })
      if (record === undefined || record.kbDir === undefined) return []
      const text = await readFile(join(record.kbDir, 'terms-auto.tsv'), 'utf8')
      const entries = []
      const seen = new Set()
      for (const line of text.split('\n').slice(1)) {
        if (line.trim() === '') continue
        const parts = line.split('\t')
        const term = (parts[0] || '').trim()
        if (term === '') continue
        const key = term.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        entries.push({
          en: term,
          zh: '',
          status: 'candidate',
          source: 'auto',
          page: Number(parts[2]) > 0 ? Number(parts[2]) : undefined,
        })
      }
      return entries
    } catch {
      return []
    }
  }

  /**
   * Merge prose-extracted candidates into an existing term base.
   *
   * Only terms not already present are added, so a reviewer who deleted a noisy
   * candidate never sees it again after pressing the button; the count returned is
   * the number of genuinely new rows.
   * @param cacheDir - the document cache directory.
   * @returns `{ added, entries }`.
   */
  async mergeAutoCandidates(cacheDir) {
    const entries = await this.load(cacheDir)
    const existing = new Set(entries.map(entry => entry.en.toLowerCase()))
    const additions = (await this.seedAutoTerms(cacheDir)).filter(entry => !existing.has(entry.en.toLowerCase()))
    if (additions.length === 0) return { added: 0, entries }
    const merged = await this.save(cacheDir, [...entries, ...additions])
    return { added: additions.length, entries: merged }
  }

  /** Resolve the source document path that owns a cache directory. */
  async sourcePathOf(cacheDir) {
    const record = this.docs.cacheOwners === undefined ? undefined : this.docs.cacheOwners.get(cacheDir)
    if (record !== undefined) return record
    // Fall back to reading the model, which records its own source path.
    try {
      const doc = JSON.parse(await readFile(join(cacheDir, 'doc.json'), 'utf8'))
      return doc && typeof doc.path === 'string' ? doc.path : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Write the term file and refresh the in-memory copy.
   *
   * Rows are de-duplicated case-insensitively before writing, because the reader
   * dedupes that way when parsing. Without this, an in-memory list could hold
   * `AM` and `am` as two entries and silently collapse to one after the next
   * reload — a count that shrinks across a restart is a bug report waiting to
   * happen.
   */
  async save(cacheDir, entries) {
    const unique = dedupeEntries(entries)
    this.cache.set(cacheDir, unique)
    await mkdir(dirname(this.pathOf(cacheDir)), { recursive: true })
    await writeFile(this.pathOf(cacheDir), formatTerms(unique), 'utf8')
    return unique
  }

  /**
   * The terms translation should enforce.
   *
   * Only `confirmed` rows with a non-empty Chinese column take part: a candidate
   * is a proposal, and leaking proposals into translation would defeat the point
   * of reviewing them.
   * @param cacheDir - the document cache directory.
   * @returns `[{ en, zh }]`.
   */
  async activeGlossary(cacheDir) {
    // Without a document there are no per-document terms to apply; a selection
    // translated outside any document still gets the shared glossary.
    const entries = cacheDir === undefined || cacheDir === null || cacheDir === ''
      ? []
      : await this.load(cacheDir)
    const active = entries
      .filter(entry => entry.status === 'confirmed' && entry.zh.trim() !== '')
      .map(entry => ({ en: entry.en, zh: entry.zh }))
    // An explicitly configured global glossary still contributes; the document's
    // own terms win on conflict because they were reviewed in context.
    const global = await this.globalGlossary()
    if (global.length === 0) return active
    const seen = new Set(active.map(entry => entry.en.toLowerCase()))
    return [...active, ...global.filter(entry => !seen.has(entry.en.toLowerCase()))]
  }

  /** The optional global glossary from configuration (shared across documents). */
  async globalGlossary() {
    if (this.globalCache !== undefined) return this.globalCache
    const path = this.config.glossaryPath
    if (typeof path !== 'string' || path.trim() === '') {
      this.globalCache = []
      return this.globalCache
    }
    try {
      this.globalCache = parseTerms(await readFile(path, 'utf8'))
        .filter(entry => entry.zh !== '')
        .map(entry => ({ en: entry.en, zh: entry.zh }))
    } catch {
      this.globalCache = []
    }
    return this.globalCache
  }

  /** Stable fingerprint of the active glossary, used in translation cache keys. */
  async fingerprint(cacheDir) {
    const active = await this.activeGlossary(cacheDir)
    if (active.length === 0) return 'none'
    const joined = active.map(entry => `${entry.en}\u0001${entry.zh}`).sort().join('\u0002')
    return createHash('sha1').update(joined).digest('hex').slice(0, 12)
  }

  /**
   * Confirm every candidate that already has a Chinese name.
   *
   * Reviewing a 260-term glossary one row at a time is not review, it is typing:
   * the AI proposes, a human skims and bulk-accepts, then fixes the few that are
   * wrong. Rows with no Chinese yet are left alone — there is nothing to confirm.
   * @param cacheDir - the document cache directory.
   * @param options - `only` restricts to a source (`ai`, `kb`, `manual`).
   * @returns `{ entries, confirmed }`.
   */
  async confirmAll(cacheDir, options = {}) {
    const entries = await this.load(cacheDir)
    const only = typeof options.only === 'string' ? options.only : undefined
    let confirmed = 0
    for (const entry of entries) {
      if (entry.zh.trim() === '') continue
      if (entry.status === 'confirmed') continue
      if (only !== undefined && entry.source !== only) continue
      entry.status = 'confirmed'
      confirmed += 1
    }
    if (confirmed > 0) await this.save(cacheDir, entries)
    return { entries: entries, confirmed: confirmed }
  }

  /** Summary counts for the panel header. */
  async stats(cacheDir) {
    const entries = cacheDir === undefined || cacheDir === null || cacheDir === ''
      ? []
      : await this.load(cacheDir)
    const confirmed = entries.filter(entry => entry.status === 'confirmed' && entry.zh.trim() !== '').length
    const candidates = entries.filter(entry => entry.status !== 'confirmed' || entry.zh.trim() === '').length
    // Rows that still have no Chinese at all: this is what "generate" works down,
    // so it is also the progress counter the panel shows.
    const pending = entries.filter(entry => entry.zh.trim() === '').length
    const glossary = await this.activeGlossary(cacheDir)
    return {
      total: entries.length,
      confirmed: confirmed,
      candidates: candidates,
      pending: pending,
      active: glossary.length,
      seededFromKb: entries.some(entry => entry.source === 'kb'),
    }
  }

  /**
   * Merge incoming rows into the term base.
   *
   * Existing rows keep their status unless the incoming row is explicitly
   * confirmed, so re-importing a seed list cannot silently un-confirm reviewed
   * terms.
   * @param cacheDir - the document cache directory.
   * @param rows - `[{ en, zh, status?, source? }]`.
   * @param options - `replace` drops rows that are not in `rows`.
   */
  async merge(cacheDir, rows, options = {}) {
    const entries = await this.load(cacheDir)
    const byKey = new Map(entries.map(entry => [entry.en.toLowerCase(), entry]))
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      const en = String(row.en === undefined ? '' : row.en).trim()
      if (en === '') continue
      const key = en.toLowerCase()
      const nextZh = String(row.zh === undefined ? '' : row.zh).trim()
      const wanted = STATUSES.has(row.status) ? row.status : undefined
      const existing = byKey.get(key)
      if (existing === undefined) {
        const entry = {
          en: en,
          zh: nextZh,
          status: wanted === undefined ? (nextZh === '' ? 'candidate' : 'confirmed') : wanted,
          source: String(row.source === undefined ? 'manual' : row.source),
          page: Number(row.page) > 0 ? Number(row.page) : undefined,
        }
        byKey.set(key, entry)
        continue
      }
      if (nextZh !== '') existing.zh = nextZh
      if (wanted !== undefined) existing.status = wanted
      else if (existing.zh !== '') existing.status = 'confirmed'
      // Keep the row's origin when an AI suggestion fills it in: "came from the
      // document's glossary" stays true even after the Chinese was generated.
      if (row.source !== undefined && row.source !== 'ai') existing.source = String(row.source)
    }
    let next = [...byKey.values()]
    if (options.replace === true) {
      const keep = new Set(rows.map(row => String(row.en || '').trim().toLowerCase()))
      next = next.filter(entry => keep.has(entry.en.toLowerCase()))
    }
    return await this.save(cacheDir, next)
  }

  /** Remove one term by its English form. */
  async remove(cacheDir, en) {
    const entries = await this.load(cacheDir)
    const key = String(en || '').trim().toLowerCase()
    return await this.save(cacheDir, entries.filter(entry => entry.en.toLowerCase() !== key))
  }

  /**
   * Ask the model for Chinese renderings of pending terms.
   *
   * The English definition from the knowledge base goes into the prompt: a term
   * in a standard often cannot be translated from the word alone (`Binding` means
   * something specific here), and the definition is what makes the suggestion
   * usable.
   * @param cacheDir - the document cache directory.
   * @param options - `limit` caps how many terms are proposed this call.
   * @returns the updated entries plus which terms were proposed.
   */
  async generate(cacheDir, options = {}) {
    const limit = Math.min(GENERATE_MAX, Math.max(1, Number(options.limit) || GENERATE_BATCH))
    const entries = await this.load(cacheDir)
    const pending = entries.filter(entry => entry.zh.trim() === '')
    if (pending.length === 0) return { proposed: 0, entries: entries }
    const batch = pending.slice(0, limit)
    const definitions = await this.definitionsFor(cacheDir)
    const model = this.docs.explain.resolveModel()
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('llm service unavailable')

    const payload = batch.map(entry => ({
      en: entry.en,
      definition: definitions.get(entry.en.toLowerCase()) || undefined,
    }))
    const system = [
      'You build a bilingual terminology base for a technical protocol standard.',
      'For each English term, give the established Simplified Chinese rendering used in Chinese technical literature.',
      'Rules:',
      '1. Prefer the conventional translation professionals actually use; keep an acronym in Latin letters when it is normally kept (HCA, CQE, MTU).',
      '2. If a term is an acronym or an identifier, keep it unchanged rather than inventing a translation.',
      '3. When the term is ambiguous alone, use the provided English definition to choose the sense.',
      '4. Return strict JSON only: an array of objects with exactly the keys "en" and "zh".',
      '5. Never leave "zh" empty; if no conventional rendering exists, transliterate or keep the English term.',
    ].join('\n')
    const user = JSON.stringify(payload, null, 0)
    let raw = ''
    for await (const chunk of llm.stream({
      provider: model.provider,
      model: model.model,
      ...(this.config.translateReasoningEffort ? { reasoningEffort: this.config.translateReasoningEffort } : {}),
      system: system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0.1,
      maxTokens: Math.min(4096, 200 + payload.length * 90),
    })) {
      if (chunk === undefined || chunk === null) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
    }
    const parsed = parseJsonArrayLoose(raw)
    const proposals = []
    for (const item of parsed || []) {
      if (item === null || typeof item !== 'object') continue
      const en = String(item.en || '').trim()
      const zh = String(item.zh || '').trim()
      if (en === '' || zh === '') continue
      proposals.push({ en: en, zh: zh, status: 'candidate', source: 'ai' })
    }
    if (proposals.length === 0) return { proposed: 0, entries: entries, raw: String(raw).slice(0, 400) }
    const merged = await this.merge(cacheDir, proposals)
    return { proposed: proposals.length, entries: merged }
  }

  /** English definitions from the KB glossary, keyed by lowercased term. */
  async definitionsFor(cacheDir) {
    const map = new Map()
    try {
      const path = await this.sourcePathOf(cacheDir)
      if (path === undefined) return map
      const record = await this.kb.find({ path: path })
      if (record === undefined || record.kbDir === undefined) return map
      const text = await readFile(join(record.kbDir, 'glossary.tsv'), 'utf8')
      for (const line of text.split('\n')) {
        const parts = line.split('\t')
        const term = (parts[0] || '').trim().toLowerCase()
        const definition = (parts[1] || '').trim()
        if (term !== '' && definition !== '') map.set(term, definition)
      }
    } catch {
      // Definitions are an aid, not a requirement.
    }
    return map
  }

  /** Export the term base as portable TSV. */
  async exportTsv(cacheDir) {
    return formatTerms(await this.load(cacheDir))
  }

  /**
   * Write the term base beside the source document.
   *
   * A file the user can find, mail to a colleague or check into a repo is more
   * useful than a clipboard blob, and it works on shells where the clipboard API
   * is unavailable.
   * @param cacheDir - the document cache directory.
   * @param sourcePath - the document path, used to choose the output location.
   * @returns `{ path, bytes, entries }`.
   */
  async exportToFile(cacheDir, sourcePath) {
    const text = await this.exportTsv(cacheDir)
    const base = String(sourcePath || '').replace(/\.[^.\\/]+$/, '')
    const target = base === '' ? this.pathOf(cacheDir) : `${base}-terms-zh.tsv`
    await writeFile(target, text, 'utf8')
    const entries = await this.load(cacheDir)
    return { path: target, bytes: Buffer.byteLength(text, 'utf8'), entries: entries.length }
  }

  /** Import TSV into the term base (merged, never destructive by default). */
  async importTsv(cacheDir, text, options = {}) {
    const rows = parseTerms(text).map(entry => ({ ...entry, source: 'import' }))
    const merged = await this.merge(cacheDir, rows, options)
    return { imported: rows.length, entries: merged }
  }
}

/**
 * Pull the first JSON array out of a reply that may be fenced or chatty.
 * @param text - raw model output.
 * @returns the parsed array, or an empty list.
 */
function parseJsonArrayLoose(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?/gim, '')
    .replace(/```$/gim, '')
    .trim()
  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start === -1 || end === -1 || end <= start) return []
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}
