/**
 * Knowledge-base service: generation, registry, and the document ↔ KB mapping.
 *
 * This is the layer that makes the plugin useful beyond one standard. A knowledge
 * base is produced from whatever document model exists (PDF or DOCX), the build
 * detects the document's own conventions (see `py/kb_build.py`), and every KB is
 * recorded in a registry so it can be listed, opened, queried, rebuilt or removed
 * later — and so a document can be asked "do I already have a KB?".
 *
 * Registry file: `<kbRoot>/registry.json`, written atomically. KB directories live
 * under `<kbRoot>/<slug>-<kbId>/`.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runPythonEvents } from './jobs.js'
import { SemanticIndex, resolveModelDir, rrfFuse } from './semantic.js'
import { toFileAddress } from './tools.js'

/** Bumped when the builder's artifact layout changes; older KBs are marked stale. */
const KB_BUILDER_VERSION = 4

/** Files a KB directory is expected to contain. */
const ARTIFACTS = [
  'kb.json', 'profile.json', 'REPORT.md', 'sections.jsonl', 'clauses.jsonl',
  'toc.tsv', 'figures.tsv', 'tables.tsv', 'glossary.tsv', 'full-clean.txt', 'index.sqlite',
]

/** Default root for all knowledge bases. */
export function defaultKbRoot(config = {}) {
  if (typeof config.kbRoot === 'string' && config.kbRoot.trim() !== '') return config.kbRoot
  return join(homedir(), '.dsh', 'protocol-reader', 'kb')
}

/** Directory-safe slug from a document name. */
function slugOf(name) {
  return String(name || 'document')
    .replace(/\.[^.]+$/, '')
    .replace(/[^0-9A-Za-z\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .toLowerCase() || 'document'
}

/**
 * Registry key for one document: its normalized source path.
 *
 * A `kbId` is content-derived, so two copies of the same standard share one id and
 * one KB directory. The registry therefore keys on the path, which is what a
 * reader actually opens, and lets both copies point at the shared directory.
 * @param entry - a registry row.
 * @returns the normalized path, or `''` for a row without one.
 */
function registryKeyOf(entry) {
  const path = entry === undefined || entry === null ? '' : entry.sourcePath
  return String(path === undefined || path === null ? '' : path).replace(/\\/g, '/').toLowerCase()
}

/** Read a JSON file, or `undefined` when it is missing or unreadable. */
async function readJsonSafe(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Write JSON atomically so a crash cannot truncate the registry. */
async function writeJsonAtomic(path, value) {
  const temporary = `${path}.tmp-${process.pid}`
  await writeFile(temporary, JSON.stringify(value, null, 1), 'utf8')
  await rename(temporary, path)
}

/**
 * The knowledge-base service.
 *
 * The user-facing entry point for this layer is intentionally three verbs:
 * `build` (generate from the open document), `list` (see and manage what exists),
 * and `query` (read it with page-anchored results). Everything else — document
 * profiling, artifact layout, the search index — is an implementation detail.
 */
export class KbService {
  /**
   * @param ctx - plugin context.
   * @param config - plugin configuration (`kbRoot`).
   * @param docs - the document service, which owns the document model.
   * @param translate - the translation service, used for glossary seeding (optional).
   */
  constructor(ctx, config, docs) {
    this.ctx = ctx
    this.config = config
    this.docs = docs
    this.root = defaultKbRoot(config)
    this.registryPath = join(this.root, 'registry.json')
    this.script = fileURLToPath(new URL('../../py/kb_build.py', import.meta.url))
    this.python = config.pythonPath || 'python'
    /** Optional semantic channel: embeddings of the same clause rows, fused with FTS5. */
    this.semantic = new SemanticIndex({
      python: this.python,
      script: fileURLToPath(new URL('../../py/embed.py', import.meta.url)),
      modelDir: resolveModelDir(config),
    })
    /** `${address}|${kbId ?? ''}` -> build job record */
    this.jobs = new Map()
    this.registry = undefined
  }

  /** Load the registry (once), creating an empty one when absent. */
  async loadRegistry() {
    if (this.registry !== undefined) return this.registry
    const existing = await readJsonSafe(this.registryPath)
    this.registry = existing !== undefined && Array.isArray(existing.items)
      ? existing
      : { version: 1, items: [] }
    return this.registry
  }

  /** Persist the registry. */
  async saveRegistry() {
    const registry = await this.loadRegistry()
    registry.updatedAt = new Date().toISOString()
    await mkdir(this.root, { recursive: true })
    await writeJsonAtomic(this.registryPath, registry)
  }

  /**
   * Every knowledge base, newest first, annotated with whether its source file
   * still matches the recorded content.
   */
  async list() {
    const registry = await this.loadRegistry()
    // How many registrations point at each directory: identical content at two
    // paths shares one KB, and deleting one must not take the other down.
    const usersOfDir = new Map()
    for (const item of registry.items) {
      usersOfDir.set(item.kbDir, (usersOfDir.get(item.kbDir) || 0) + 1)
    }
    const items = []
    for (const item of registry.items) {
      let available = true
      let reason
      try {
        const info = await stat(item.kbDir)
        if (!info.isDirectory()) { available = false; reason = 'kb-missing' }
      } catch {
        available = false
        reason = 'kb-missing'
      }
      let sourceExists = true
      try {
        const info = await stat(item.sourcePath)
        if (!info.isFile()) sourceExists = false
      } catch {
        sourceExists = false
      }
      items.push({
        ...item,
        available,
        reason,
        sourceExists,
        stale: item.kbBuilderVersion !== KB_BUILDER_VERSION,
        /** Another document with identical content shares this directory. */
        sharedWith: Math.max(0, (usersOfDir.get(item.kbDir) || 1) - 1),
      })
    }
    items.sort((left, right) => String(right.builtAt).localeCompare(String(left.builtAt)))
    return items
  }

  /** Find a KB record by id, by source path or by address. */
  async find({ kbId, path, address }) {
    const items = await this.list()
    if (kbId) return items.find(item => item.kbId === kbId)
    if (path) {
      const normalized = String(path).replace(/\\/g, '/').toLowerCase()
      return items.find(item => String(item.sourcePath).replace(/\\/g, '/').toLowerCase() === normalized)
    }
    if (address) {
      const opened = await this.docs.open(address)
      if (!opened.ok) return undefined
      const resolved = String(opened.resolved.resolvedPath).replace(/\\/g, '/').toLowerCase()
      return items.find(item => String(item.sourcePath).replace(/\\/g, '/').toLowerCase() === resolved)
    }
    return undefined
  }

  /** Whether a document already has a KB whose content hash still matches. */
  async statusOfAddress(address) {
    const opened = await this.docs.open(address)
    if (!opened.ok || opened.doc === undefined) return { status: opened.status }
    const job = this.jobs.get(address)
    const record = await this.find({ path: opened.resolved.resolvedPath })
    // A running (re)build must win over an existing record: otherwise `status`
    // kept reporting the old KB as "ready" while the new one was being generated,
    // so the panel never showed progress, stopped polling, and later displayed
    // stale stats / a stale kbId (semantic embed then targeted the old id).
    if (job !== undefined && job.state === 'running') {
      return {
        status: 'building',
        progress: job.progress,
        errors: job.errors,
        ...(record !== undefined ? { previousKbId: record.kbId, fresh: record.sourceSha256 === opened.doc.sha256 } : {}),
      }
    }
    if (record !== undefined) {
      const sameContent = record.sourceSha256 === opened.doc.sha256
      return {
        status: 'ready',
        kbId: record.kbId,
        kbDir: record.kbDir,
        fresh: sameContent,
        stats: record.stats,
        profile: record.profile,
        builtAt: record.builtAt,
      }
    }
    if (job !== undefined && job.state === 'failed') return { status: 'failed', error: job.error }
    return { status: 'absent' }
  }

  /**
   * Build (or rebuild) the KB for one document.
   *
   * The document model is opened first — that is what makes KB generation work for
   * any file the reader can display, without the caller knowing its format.
   * @param address - file address from the editor or a plain absolute path.
   * @param options - `force` rebuilds even when the KB is current.
   * @returns a job record; progress is observable through `statusOfAddress`.
   */
  async build(address, options = {}) {
    const opened = await this.docs.open(address)
    if (!opened.ok) throw new Error(`cannot open document: ${opened.status}`)
    if (opened.doc === undefined) {
      // Building the document model is a prerequisite, so a KB cannot exist yet.
      // Report why, rather than implying the caller should simply wait.
      const job = {
        state: 'preparing',
        progress: opened.progress,
        address,
        startedAt: Date.now(),
      }
      this.jobs.set(address, job)
      if (opened.status === 'building') {
        throw Object.assign(new Error('document model is still being built; retry once the reader shows the pages'), { code: 'model-building' })
      }
      throw Object.assign(
        new Error(`the document model is unavailable (${opened.status})${opened.error ? ': ' + String(opened.error) : ''}. Knowledge bases are built from the reader\'s page model, so it must open first.`),
        { code: 'model-unavailable', status: opened.status },
      )
    }
    const existing = this.jobs.get(address)
    if (existing !== undefined && existing.state === 'running') return existing

    const fileName = opened.doc.fileName || basename(opened.resolved.resolvedPath)
    // The id must match the one the Python builder writes into `kb.json`, which
    // hashes the content with the page count. Deriving it the same way here keeps
    // the directory name, the manifest and the registry in agreement.
    const kbId = createHash('sha1').update(`${opened.doc.sha256}:${opened.doc.pages}`).digest('hex').slice(0, 12)
    const kbDir = join(this.root, `${slugOf(fileName)}-${kbId}`)

    const job = {
      state: 'running',
      address,
      kbId,
      kbDir,
      progress: { stage: 'building', page: 0, pages: opened.doc.pages },
      errors: [],
      startedAt: Date.now(),
    }
    this.jobs.set(address, job)
    job.promise = runPythonEvents({
      python: this.python,
      script: this.script,
      args: ['build', opened.doc.cache, '--out', kbDir, ...(options.force ? ['--force'] : [])],
      timeoutMs: 30 * 60 * 1000,
      onEvent: (event) => {
        if (event.event === 'profile') job.progress = { ...job.progress, stage: 'profile', profile: event }
        else if (event.event === 'sections') job.progress = { ...job.progress, stage: 'sections', sections: event.count }
        else if (event.event === 'chapters') job.progress = { ...job.progress, stage: 'chapters', chapters: event.count }
        else if (event.event === 'clauses') job.progress = { ...job.progress, stage: 'clauses', clauses: event.count }
        else if (event.event === 'captions') job.progress = { ...job.progress, stage: 'captions', figures: event.figures, tables: event.tables }
        else if (event.event === 'glossary') job.progress = { ...job.progress, stage: 'glossary', glossary: event.count }
        else if (event.event === 'done') job.progress = { ...job.progress, stage: 'done', ms: event.ms }
      },
    }).result.then(async (settled) => {
      const done = settled.events.find(event => event.event === 'done')
      const manifest = await readJsonSafe(join(kbDir, 'kb.json'))
      job.state = 'done'
      job.finishedAt = Date.now()
      if (manifest !== undefined) await this.upsert(manifest)
      return { job, manifest, done }
    }).catch(async (error) => {
      job.state = 'failed'
      job.error = String(error && error.message ? error.message : error)
      job.finishedAt = Date.now()
      // The KB directory may hold a partial build; keep it but do not register it.
      return { job, error }
    })
    job.promise.catch(() => undefined)
    return job
  }

  /**
   * Insert or update one registry entry from a `kb.json` manifest.
   *
   * The registry is keyed by **source path**, not by `kbId`. A `kbId` is derived
   * from the document's content alone, so the same standard copied to a second
   * location gets the same `kbId` — and keying on it meant building the copy
   * overwrote the original's record, after which the original appeared to have no
   * knowledge base and deleting the copy removed the original's registration.
   *
   * Sharing the *directory* on identical content is intentional and kept: there
   * is no reason to build the same bytes twice. Only the bookkeeping is per path,
   * and `remove` refuses to delete a directory another path still points at.
   */
  async upsert(manifest) {
    const registry = await this.loadRegistry()
    const entry = {
      kbId: manifest.kbId,
      kbBuilderVersion: KB_BUILDER_VERSION,
      title: manifest.title,
      sourcePath: manifest.source && manifest.source.path,
      fileName: manifest.source && manifest.source.fileName,
      sourceSha256: manifest.source && manifest.source.sha256,
      sha256: manifest.source && manifest.source.sha256,
      contentId: manifest.source && manifest.source.extractVersion,
      pages: manifest.source && manifest.source.pages,
      builtAt: manifest.builtAt,
      buildMs: manifest.buildMs,
      profile: summarizeProfile(manifest.profile),
      stats: manifest.stats,
      index: manifest.index,
      kbDir: manifest.kbDir,
    }
    const key = registryKeyOf(entry)
    // Fall back to the id only for legacy rows that carry no path at all.
    const index = registry.items.findIndex(item => (key === ''
      ? item.kbId === entry.kbId
      : registryKeyOf(item) === key))
    if (index === -1) registry.items.push(entry)
    else registry.items[index] = { ...registry.items[index], ...entry }
    await this.saveRegistry()
    return entry
  }

  /**
   * Remove one KB registration, and its directory when nothing else uses it.
   * @param kbId - the KB to remove.
   * @param options - `path` narrows the removal to one source path when several
   *   documents share the same content-derived id.
   * @returns `{ removed, directoryRemoved, shared, entry, reason }`.
   */
  async remove(kbId, options = {}) {
    const registry = await this.loadRegistry()
    const wantedPath = typeof options.path === 'string' && options.path !== ''
      ? options.path.replace(/\\/g, '/').toLowerCase()
      : undefined
    const index = registry.items.findIndex(item => item.kbId === kbId
      && (wantedPath === undefined || registryKeyOf(item) === wantedPath))
    if (index === -1) return { removed: false, reason: 'not-found' }
    const [entry] = registry.items.splice(index, 1)
    // Do not delete a KB directory while its semantic index is being built: the
    // embedding process still writes `semantic.sqlite` there. Restore the entry
    // and report the refusal instead of leaving a half-deleted KB registered.
    if (entry.kbDir && this.semantic.building !== undefined && this.semantic.building.has(entry.kbDir)) {
      registry.items.splice(index, 0, entry)
      return { removed: false, reason: 'embedding', entry }
    }
    await this.saveRegistry()
    // Another document with identical content still points at this directory.
    const stillUsed = registry.items.some(item => item.kbDir === entry.kbDir)
    let directoryRemoved = false
    // Only delete a directory that is strictly inside the KB root. A prefix test
    // without a separator also matched sibling roots sharing a prefix (old
    // `.../kb-v1` after `kbRoot` moved to `.../kb`) and would have removed them.
    const rootPath = resolve(this.root)
    const kbPath = entry.kbDir ? resolve(entry.kbDir) : ''
    const insideRoot = kbPath !== '' && kbPath !== rootPath && kbPath.startsWith(rootPath + sep)
    if (!stillUsed && insideRoot) {
      try {
        await rm(entry.kbDir, { recursive: true, force: true })
        directoryRemoved = true
      } catch {
        directoryRemoved = false
      }
    }
    return { removed: true, directoryRemoved, shared: stillUsed, entry }
  }

  /**
   * Query one KB through its FTS index, falling back to reading its artifacts.
   * @param kbId - registry id.
   * @param options - `q`, `kind` (`pages`|`clauses`|`figures`|`tables`|`glossary`|`sections`), `limit`,
   *   `hybrid` (clauses only: fuse FTS5 with semantic recall through RRF).
   * @returns query results, every row carrying a page number.
   */
  async query(kbId, options = {}) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    const kind = options.kind || 'pages'
    const query = String(options.q || '').trim()
    const limit = Math.min(100, Math.max(1, Number(options.limit) || 20))
    const index = await readJsonSafe(join(entry.kbDir, 'kb.json'))
    if (index === undefined) throw new Error(`knowledge base is incomplete: ${kbId}`)
    const wantsHybrid = options.hybrid === true || options.hybrid === '1' || options.hybrid === 1
    // The vector index covers clauses; a hybrid request on another kind is served
    // by the ordinary path so the caller still gets an answer.
    if (wantsHybrid && kind === 'clauses' && query !== '') return this.hybridSearch(entry, query, limit)

    if (kind === 'figures' || kind === 'tables') {
      const file = kind === 'figures' ? 'figures.tsv' : 'tables.tsv'
      const rows = await readTsv(join(entry.kbDir, file))
      const filtered = query === '' ? rows : rows.filter(row => JSON.stringify(row).toLowerCase().includes(query.toLowerCase()))
      // `blockId` makes a caption citable: the answer can name the exact block and
      // the citation can be verified. Figures have no cell matrix; tables do, and
      // it is parsed only when the caller asked for it (`cells: true`) so a plain
      // list stays small.
      const wantCells = options.cells === true || options.cells === '1' || options.cells === 1
      return {
        kind,
        total: filtered.length,
        items: filtered.slice(0, limit).map((row) => {
          const item = {
            number: row.number,
            title: row.title,
            page: Number(row.page),
            ...(row.blockId ? { blockId: row.blockId } : {}),
          }
          if (kind === 'tables') {
            const cellRows = Number(row.rows) || 0
            const cellCols = Number(row.cols) || 0
            if (cellRows > 0) {
              item.rows = cellRows
              item.cols = cellCols
              if (wantCells) {
                try {
                  const cells = row.cells ? JSON.parse(row.cells) : []
                  if (Array.isArray(cells)) item.cells = cells
                } catch {
                  // A torn cell column is reported as absent, not fatal.
                }
                try {
                  const notes = row.notes ? JSON.parse(row.notes) : []
                  if (Array.isArray(notes) && notes.length > 0) item.notes = notes
                } catch {
                  // Same as above.
                }
              }
            }
          }
          return item
        }),
      }
    }
    if (kind === 'glossary') {
      const rows = await readTsv(join(entry.kbDir, 'glossary.tsv'))
      const filtered = query === '' ? rows : rows.filter(row => `${row.term} ${row.definition}`.toLowerCase().includes(query.toLowerCase()))
      return { kind, total: filtered.length, items: filtered.slice(0, limit).map(row => ({ term: row.term, definition: row.definition, page: Number(row.page) })) }
    }
    if (kind === 'sections') {
      const rows = await readJsonl(join(entry.kbDir, 'sections.jsonl'))
      const filtered = query === '' ? rows : rows.filter(row => `${row.id} ${row.title}`.toLowerCase().includes(query.toLowerCase()))
      return { kind, total: filtered.length, items: filtered.slice(0, limit) }
    }
    // Text kinds use the FTS5 index; a missing index degrades to a scan.
    const hits = await this.ftsSearch(entry, kind, query, limit)
    return { kind, total: hits.total, items: hits.items, via: hits.via }
  }

  /**
   * Hybrid retrieval over clauses: FTS5 + semantic vectors, fused with RRF.
   *
   * Each channel proposes its own top candidates (`candidateCount`), then
   * Reciprocal Rank Fusion merges them by rank. When the semantic index or the
   * model is missing the call degrades to plain FTS and says so in `semantic`.
   * @param entry - KB registry row.
   * @param query - natural-language question.
   * @param limit - number of fused results to return.
   * @returns `{ kind, total, items, via, semantic, rrf }`.
   */
  async hybridSearch(entry, query, limit) {
    const candidateCount = Math.max(30, Math.min(100, limit * 3))
    const fts = await this.ftsSearch(entry, 'clauses', query, candidateCount)
    let semanticStatus = { available: false }
    try {
      semanticStatus = await this.semantic.status(entry.kbDir)
    } catch {
      semanticStatus = { available: false }
    }
    if (!semanticStatus.available || semanticStatus.stale === true) {
      const reason = semanticStatus.stale === true
        ? 'stale'
        : (semanticStatus.modelPresent === false ? 'model-missing' : 'not-built')
      return {
        kind: 'clauses',
        total: fts.total,
        items: fts.items,
        via: 'fts5',
        semantic: {
          available: false,
          reason,
          stale: semanticStatus.stale === true,
          hint: reason === 'stale'
            ? (semanticStatus.modelChanged === true
              ? 'the embedding model changed since the index was built; run protocol_kb op "embed" (or /api/kb/embed) again'
              : 'the KB was rebuilt after the semantic index was made; run protocol_kb op "embed" (or /api/kb/embed) again')
            : reason === 'model-missing'
              ? 'embedding model not installed; keyword search only'
              : 'semantic index not built for this KB; run protocol_kb op "embed" (or /api/kb/embed) once',
        },
      }
    }
    let semantic
    try {
      semantic = await this.semantic.search(entry.kbDir, query, candidateCount)
    } catch (error) {
      semantic = { hits: [], available: false, reason: 'encode-failed', message: String(error && error.message ? error.message : error) }
    }
    if (semantic.available !== true || !Array.isArray(semantic.hits) || semantic.hits.length === 0) {
      return {
        kind: 'clauses',
        total: fts.total,
        items: fts.items,
        via: 'fts5',
        semantic: { available: false, reason: semantic.reason || 'no-vectors' },
      }
    }
    // Semantic rows carry ids only; the text/section/ids come from clauses.jsonl
    // (the same rows FTS searched), keyed by blockId.
    const byBlock = new Map()
    for (const row of await readJsonl(join(entry.kbDir, 'clauses.jsonl'))) {
      if (row.blockId) byBlock.set(row.blockId, row)
    }
    const semanticItems = []
    for (const hit of semantic.hits) {
      const row = byBlock.get(hit.blockId)
      if (row === undefined) continue
      semanticItems.push({
        page: Number(row.page) || hit.page,
        section: row.section || hit.section || '',
        blockId: hit.blockId,
        text: String(row.quote || '').slice(0, 600),
        kind: row.kind || hit.kind || 'clause',
        sectionTitle: row.sectionTitle || '',
        vectorScore: Number(hit.score.toFixed(6)),
      })
    }
    const fused = rrfFuse([
      { name: 'fts', items: fts.items || [] },
      { name: 'semantic', items: semanticItems },
    ], { k: 60, limit })
    return {
      kind: 'clauses',
      total: fused.total,
      items: fused.items,
      via: 'hybrid',
      semantic: { available: true, model: semanticStatus.model, clauses: semanticStatus.clauses, dim: semanticStatus.dim },
      rrf: { k: 60, ftsCandidates: (fts.items || []).length, semanticCandidates: semanticItems.length },
    }
  }

  /**
   * Status of the semantic index for one KB (artifact + model availability).
   * @param kbId - registry id.
   */
  async semanticStatus(kbId) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    const status = await this.semantic.status(entry.kbDir)
    return { ...status, modelDir: this.semantic.modelDir }
  }

  /**
   * Build (or refresh) the semantic index for one KB.
   * @param kbId - registry id.
   * @returns `{ ok, clauses, dim, ms, bytes }`.
   */
  async embed(kbId) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    // Refuse to embed a KB that is being rebuilt under the same directory: the
    // sqlite artifact would race the rebuild's own writes and the index could be
    // left describing rows from two different KB versions.
    for (const job of this.jobs.values()) {
      if (job.state === 'running' && job.kbDir === entry.kbDir) {
        throw Object.assign(new Error('the knowledge base is being rebuilt; wait for it to finish before building the semantic index'), { code: 'kb-building' })
      }
    }
    return this.semantic.build(entry.kbDir)
  }

  /** FTS5 search over pages or clauses, with a scan fallback. */
  async ftsSearch(entry, kind, query, limit) {
    if (query === '') {
      const rows = kind === 'clauses'
        ? await readJsonl(join(entry.kbDir, 'clauses.jsonl'))
        : await readJsonl(join(entry.kbDir, 'sections.jsonl'))
      return { via: 'empty-query', total: rows.length, items: rows.slice(0, limit) }
    }
    const dbPath = join(entry.kbDir, 'index.sqlite')
    try {
      const { default: nodeSqlite } = await import('node:sqlite').catch(() => ({ default: undefined }))
      if (nodeSqlite === undefined) throw new Error('node:sqlite unavailable')
      const database = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true })
      try {
        const table = kind === 'clauses' ? 'clauses_fts' : 'pages_fts'
        const column = kind === 'clauses' ? 'quote' : 'text'
        const safe = query.replace(/["*]/g, ' ').trim()
        if (safe === '') throw new Error('empty after sanitizing')
        // `clauses_fts` carries the clause ids; selecting them costs nothing and
        // gives the answer a citable identity it can print.
        const statement = kind === 'clauses'
          ? database.prepare(`SELECT page, section, ids, quote AS text, bm25(clauses_fts) AS rank FROM clauses_fts WHERE clauses_fts MATCH ? ORDER BY rank LIMIT ?`)
          : database.prepare(`SELECT page, section, text, bm25(pages_fts) AS rank FROM pages_fts WHERE pages_fts MATCH ? ORDER BY rank LIMIT ?`)
        const rows = statement.all(`"${safe}"`, limit)
        const count = database.prepare(`SELECT count(*) AS total FROM ${table} WHERE ${table} MATCH ?`).get(`"${safe}"`)
        if (kind === 'clauses') {
          // FTS rows have no blockId column (the schema predates citation
          // verification), so map each hit back through `clauses.jsonl`. One read
          // of the artifact per query is cheap next to the index lookup.
          const byKey = new Map()
          for (const row of await readJsonl(join(entry.kbDir, 'clauses.jsonl'))) {
            if (!row.blockId) continue
            byKey.set(`${row.page}\u0000${row.section || ''}\u0000${row.quote || ''}`, row.blockId)
          }
          return {
            via: 'fts5',
            total: count ? count.total : rows.length,
            items: rows.map(row => {
              const item = { page: row.page, section: row.section, text: String(row.text).slice(0, 600) }
              const blockId = byKey.get(`${row.page}\u0000${row.section || ''}\u0000${row.text || ''}`)
              if (blockId !== undefined) item.blockId = blockId
              return item
            }),
          }
        }
        return {
          via: 'fts5',
          total: count ? count.total : rows.length,
          items: rows.map(row => ({ page: row.page, section: row.section, text: String(row.text).slice(0, 600) })),
        }
      } finally {
        database.close()
      }
    } catch (error) {
      // Fall back to reading the artifacts so a missing FTS build never breaks search.
      const rows = kind === 'clauses'
        ? await readJsonl(join(entry.kbDir, 'clauses.jsonl'))
        : await readJsonl(join(entry.kbDir, 'sections.jsonl'))
      const needle = query.toLowerCase()
      const matched = rows.filter(row => JSON.stringify(row).toLowerCase().includes(needle))
      return { via: 'scan-fallback', total: matched.length, items: matched.slice(0, limit), error: String(error && error.message ? error.message : error) }
    }
  }

  /**
   * Verify block citations mechanically.
   *
   * An answer that cites `p.291` cannot be checked — a page always exists. A
   * citation that names a `blockId` can: the id either exists in the document
   * model, on the claimed page, or it does not. That turns "the model says it is
   * on page 291" into "the model pointed at a real block, and here is what it
   * actually says".
   *
   * The id format is `p<page>b<index>`, which is what lets a block outside the
   * KB's clause/caption index be checked by reading just its own page.
   * @param kbId - registry id.
   * @param citations - `[{ blockId, page? }]`.
   * @returns `{ total, valid, invalid }`.
   */
  async verify(kbId, citations) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    const list = Array.isArray(citations) ? citations.slice(0, 200) : []
    const known = new Map()
    for (const row of await readJsonl(join(entry.kbDir, 'clauses.jsonl'))) {
      if (row.blockId) {
        known.set(row.blockId, {
          page: Number(row.page),
          section: row.section || '',
          kind: row.kind || 'clause',
          text: row.quote || '',
        })
      }
    }
    for (const [file, kind] of [['figures.tsv', 'figure'], ['tables.tsv', 'table']]) {
      for (const row of await readTsv(join(entry.kbDir, file))) {
        if (row.blockId) {
          known.set(row.blockId, {
            page: Number(row.page),
            section: '',
            kind: kind,
            text: `${kind} ${row.number}: ${row.title}`,
          })
        }
      }
    }
    let cacheDir
    const pageCache = new Map()
    const loadPage = async (page) => {
      if (pageCache.has(page)) return pageCache.get(page)
      if (cacheDir === undefined) {
        try {
          const opened = await this.docs.open(toFileAddress(entry.sourcePath))
          cacheDir = opened.ok && opened.doc !== undefined ? opened.doc.cache : null
        } catch {
          cacheDir = null
        }
      }
      let model
      if (cacheDir !== null) {
        try {
          model = await this.docs.pageModel(cacheDir, page)
        } catch {
          model = undefined
        }
      }
      pageCache.set(page, model)
      return model
    }
    const valid = []
    const invalid = []
    for (const raw of list) {
      const blockId = String(raw && raw.blockId !== undefined ? raw.blockId : raw || '').trim()
      const claimedPage = raw && raw.page !== undefined && raw.page !== null && raw.page !== ''
        ? Number(raw.page)
        : undefined
      if (blockId === '') {
        invalid.push({ blockId: '', reason: 'missing-block-id' })
        continue
      }
      let found = known.get(blockId)
      if (found === undefined) {
        const match = /^p(\d+)b\d+$/.exec(blockId)
        if (match !== null) {
          const page = Number(match[1])
          const model = await loadPage(page)
          const block = model === undefined ? undefined : (model.blocks || []).find(candidate => candidate.id === blockId)
          if (block !== undefined) {
            found = { page: page, section: block.section || '', kind: block.kind || 'block', text: String(block.text || '') }
          }
        }
      }
      if (found === undefined) {
        invalid.push({ blockId, reason: 'unknown-block', ...(claimedPage !== undefined ? { claimedPage } : {}) })
        continue
      }
      if (claimedPage !== undefined && Number.isFinite(claimedPage) && claimedPage !== found.page) {
        invalid.push({ blockId, reason: 'page-mismatch', claimedPage, actualPage: found.page })
        continue
      }
      valid.push({
        blockId,
        page: found.page,
        kind: found.kind,
        section: found.section,
        text: clipText(found.text, 240),
      })
    }
    return { total: list.length, valid, invalid }
  }

  /**
   * Auto-extracted term candidates for one KB (prose definitions and acronyms).
   *
   * These complement `glossary.tsv` (the document's own glossary chapter): they are
   * terms the document defines in its body text, meant to be reviewed in the term
   * panel before they are applied to translations.
   * @param kbId - registry id.
   * @returns `{ total, items: [{ term, kind, page, count, definition }] }`.
   */
  async termCandidates(kbId) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    let rows = []
    try {
      rows = await readTsv(join(entry.kbDir, 'terms-auto.tsv'))
    } catch {
      rows = []
    }
    return {
      total: rows.length,
      items: rows.slice(0, 300).map(row => ({
        term: row.term || '',
        kind: row.kind || 'definition',
        page: Number(row.page) || 0,
        count: Number(row.count) || 0,
        definition: row.definition || '',
      })),
    }
  }

  /** Which artifacts actually exist for one KB (used by `info`). */
  async artifactsOf(kbId) {
    const entry = await this.find({ kbId })
    if (entry === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
    const present = []
    const missing = []
    for (const name of ARTIFACTS) {
      try {
        const info = await stat(join(entry.kbDir, name))
        present.push({ name, bytes: info.size })
      } catch {
        missing.push(name)
      }
    }
    let chapters = 0
    try {
      const { readdir } = await import('node:fs/promises')
      chapters = (await readdir(join(entry.kbDir, 'chapters'))).length
    } catch {
      chapters = 0
    }
    return { present, missing, chapters }
  }
}

/** Reduce a full profile to what a list view shows. */
function summarizeProfile(profile) {
  if (profile === undefined || profile === null) return undefined
  return {
    documentKind: profile.documentKind,
    sectionNumbering: profile.sectionNumbering,
    clauseIds: (profile.clauseIds || []).map(item => item.name),
    normativeWords: (profile.normativeWords || []).slice(0, 6).map(item => item.name),
    figureCaption: profile.figureCaption ? profile.figureCaption.name : null,
    tableCaption: profile.tableCaption ? profile.tableCaption.name : null,
    glossary: profile.glossary ? profile.glossary.title : null,
  }
}

/** Read a TSV file into objects using its header row. */
/** Truncate a string for a tool line, keeping the head. */
function clipText(text, limit) {
  const value = String(text === undefined || text === null ? '' : text)
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** Read a TSV file into objects, keyed by its header row. */
async function readTsv(path) {
  const text = await readFile(path, 'utf8')
  const lines = text.split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return []
  const header = lines[0].split('\t')
  return lines.slice(1).map((line) => {
    const parts = line.split('\t')
    const row = {}
    for (let index = 0; index < header.length; index += 1) row[header[index]] = parts[index] ?? ''
    return row
  })
}

/** Read a JSONL file into objects. */
async function readJsonl(path) {
  const text = await readFile(path, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      // A torn line is skipped.
    }
  }
  return rows
}
