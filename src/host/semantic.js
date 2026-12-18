/**
 * Semantic recall for the knowledge base.
 *
 * FTS5 is exact: it finds `NAK` when the document says `NAK`, not when the reader
 * asks about "negative acknowledgement" or writes the question in Chinese. This
 * module adds the second channel: an embedding of every clause, queried by
 * cosine similarity, fused with the FTS ranking through Reciprocal Rank Fusion.
 *
 * It is deliberately optional: the model is a local ONNX file the user installs
 * once (see `docs/COMPARISON.md` / `py/embed.py`), the vector artifact lives next
 * to the KB as `semantic.sqlite`, and every path here degrades to plain FTS when
 * either is missing. Nothing in the regular KB build or search depends on it.
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Model directory name under `~/.dsh/protocol-reader/models/`. */
export const DEFAULT_EMBED_MODEL = 'multilingual-e5-small'
/** Reciprocal Rank Fusion constant: 60 is the value from the original RRF paper. */
export const RRF_K = 60
/** How long a semantic-index status answer is reused (per KB directory). */
const STATUS_TTL_MS = 8000

/**
 * Run `py/embed.py status <kbDir>` and return the parsed JSON object.
 * @returns the status object, or undefined when the output was unreadable.
 */
function runStatus(python, script, kbDir, modelDir) {
  return new Promise((resolve) => {
    const args = [script, 'status', kbDir]
    if (typeof modelDir === 'string' && modelDir !== '') args.push('--model', modelDir)
    const child = spawn(python, args, { windowsHide: true })
    let stdout = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 15000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.once('error', () => { clearTimeout(timer); resolve(undefined) })
    child.once('close', () => {
      clearTimeout(timer)
      const lines = stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          resolve(JSON.parse(lines[index]))
          return
        } catch {
          // keep looking upward
        }
      }
      resolve(undefined)
    })
  })
}

/**
 * Fuse ranked lists with Reciprocal Rank Fusion.
 *
 * Each list contributes `1 / (k + rank)` (rank is 1-based) to every item it
 * contains; the fused score is the sum. RRF is rank-based on purpose: BM25 scores
 * and cosine similarities are not on the same scale, and normalizing them tends
 * to let one channel dominate. Items are identified by `blockId` (falling back to
 * `page:text`), duplicates within one list count once.
 * @param lists - `[{ name, items: [{ blockId?, page?, text?, ... }] }]`.
 * @param options - `{ k, limit }`.
 * @returns `{ items, total }` with `score`, `ftsRank`/`semanticRank` and `sources`.
 */
export function rrfFuse(lists, options = {}) {
  const k = Number.isFinite(options.k) ? Math.max(1, options.k) : RRF_K
  const limit = Number.isFinite(options.limit) ? Math.max(1, options.limit) : 20
  const merged = new Map()
  const order = []
  for (const list of Array.isArray(lists) ? lists : []) {
    if (list === null || typeof list !== 'object' || !Array.isArray(list.items)) continue
    const seen = new Set()
    list.items.forEach((item, index) => {
      if (item === null || typeof item !== 'object') return
      const key = item.blockId ? `b:${item.blockId}` : `p:${item.page}:${String(item.text || item.quote || '').slice(0, 80)}`
      if (seen.has(key)) return
      seen.add(key)
      let entry = merged.get(key)
      if (entry === undefined) {
        entry = { item: { ...item }, score: 0, ranks: {}, sources: [] }
        merged.set(key, entry)
        order.push(key)
      } else {
        // Keep the richer item: a later channel may carry fields the first lacks
        // (semantic rows carry `kind`; FTS rows carry `text`). Never overwrite a
        // field that is already present and non-empty.
        for (const [field, value] of Object.entries(item)) {
          if (entry.item[field] === undefined || entry.item[field] === null || entry.item[field] === '') entry.item[field] = value
        }
      }
      const rank = index + 1
      entry.ranks[list.name] = rank
      entry.score += 1 / (k + rank)
      if (!entry.sources.includes(list.name)) entry.sources.push(list.name)
    })
  }
  const items = order.map(key => merged.get(key)).sort((left, right) => right.score - left.score || Number(left.ranks.semantic || 1e9) - Number(right.ranks.semantic || 1e9))
  return {
    total: items.length,
    items: items.slice(0, limit).map((entry) => {
      const out = { ...entry.item }
      out.score = Number(entry.score.toFixed(6))
      out.rrf = { ...entry.ranks }
      out.sources = entry.sources.slice()
      return out
    }),
  }
}

/** Where the embedding model lives: config, env, then the default under the user's DSH home. */
export function resolveModelDir(config = {}) {
  const configured = config.embedModelDir || config.embedModel
  if (typeof configured === 'string' && configured.trim() !== '') return configured
  const env = process.env.PROTOCOL_READER_EMBED_MODEL
  if (typeof env === 'string' && env.trim() !== '') return env
  return join(homedir(), '.dsh', 'protocol-reader', 'models', DEFAULT_EMBED_MODEL)
}

/**
 * The semantic index of one knowledge base.
 */
export class SemanticIndex {
  /**
   * @param options - `{ python, script, modelDir }`.
   */
  constructor(options = {}) {
    this.python = options.python || 'python'
    this.script = options.script
    this.modelDir = options.modelDir
    /** Query text -> normalized vector; a session-local cache. */
    this.queryCache = new Map()
    /** kbDir -> `{ at, stamp, value }` status cache (see `status`). */
    this.statusCache = new Map()
    /** kbDir -> in-flight build promise, so concurrent requests share one run. */
    this.building = new Map()
  }

  /** Whether the model files are present on disk. */
  modelPresent() {
    if (typeof this.modelDir !== 'string' || this.modelDir === '') return false
    if (!existsSync(join(this.modelDir, 'tokenizer.json'))) return false
    return ['onnx/model_quantized.onnx', 'onnx/model.onnx', 'model_quantized.onnx', 'model.onnx']
      .some(relative => existsSync(join(this.modelDir, relative)))
  }

  /**
   * Read the vector artifact's status for one KB.
   *
   * The artifact is a sqlite file, but whether it is *current* is decided by
   * `py/embed.py` (the same code that wrote it compares a fingerprint of the
   * embedded rows against the KB's clauses.jsonl). One short-lived python call
   * does the check; the answer is cached for `STATUS_TTL_MS` per KB directory.
   * @param kbDir - knowledge-base directory.
   * @returns `{ available, stale?, clauses?, dim?, model?, builtAt?, modelPresent }`.
   */
  async status(kbDir) {
    const modelPresent = this.modelPresent()
    try {
      const stamp = statSync(join(kbDir, 'clauses.jsonl')).mtimeMs
      const cached = this.statusCache.get(kbDir)
      if (cached !== undefined && cached.stamp === stamp && Date.now() - cached.at < STATUS_TTL_MS) {
        return { ...cached.value, modelPresent }
      }
      const raw = await runStatus(this.python, this.script, kbDir, this.modelDir)
      const parsed = raw === undefined ? { available: false, error: 'status-unreadable' } : raw
      this.statusCache.set(kbDir, { at: Date.now(), stamp, value: parsed })
      return { ...parsed, modelPresent }
    } catch (error) {
      return { available: false, error: String(error && error.message ? error.message : error), modelPresent }
    }
  }

  /**
   * Build (or refresh) the vector index for one KB by running `py/embed.py build`.
   * @param kbDir - knowledge-base directory.
   * @returns `{ ok, clauses, dim, ms, bytes }` or throws with a readable message.
   */
  async build(kbDir) {
    // One build per KB directory at a time. The Client's "busy" flag is local to
    // the mounted panel: leaving and re-entering the panel allowed a second click
    // to start another full embedding process over the same index simultaneously.
    const running = this.building.get(kbDir)
    if (running !== undefined) return await running
    const task = (async () => {
      if (!this.modelPresent()) {
        throw Object.assign(
          new Error(`semantic model not installed at ${this.modelDir} (expected tokenizer.json + onnx/model_quantized.onnx); see docs/PROTOCOL-READER.md`),
          { code: 'model-missing' })
      }
      const { events } = await runEvents({
        python: this.python,
        script: this.script,
        args: ['build', kbDir, '--model', this.modelDir, '--force'],
        timeoutMs: 30 * 60 * 1000,
      })
      const failed = events.find(event => event.event === 'error')
      if (failed !== undefined) throw Object.assign(new Error(String(failed.message || 'semantic index build failed')), { code: failed.code || 'build-failed' })
      const done = events.find(event => event.event === 'done')
      if (done === undefined) throw new Error('semantic index build produced no result')
      // The artifact just changed; do not serve a cached "not built / stale" answer.
      this.statusCache.clear()
      return { ok: true, clauses: done.clauses, dim: done.dim, ms: done.ms, bytes: done.bytes, threads: done.threads }
    })()
    this.building.set(kbDir, task)
    task.catch(() => undefined).finally(() => {
      if (this.building.get(kbDir) === task) this.building.delete(kbDir)
    })
    return await task
  }

  /**
   * Embed query text(s) through the model (one short-lived python process).
   * @param texts - strings to embed.
   * @param prefix - e5 prefix (`query: ` or `passage: `).
   * @returns `{ vectors: number[][], dim }`.
   */
  async encode(texts, prefix = 'query: ') {
    if (!this.modelPresent()) throw Object.assign(new Error(`semantic model not installed at ${this.modelDir}`), { code: 'model-missing' })
    const child = spawn(this.python, [this.script, 'encode', '--model', this.modelDir], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 120000)
    try {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.stdin.end(JSON.stringify({ texts, prefix }))
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', resolve)
      })
      const lines = stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
      let parsed
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          parsed = JSON.parse(lines[index])
          break
        } catch {
          // keep looking upward for the JSON line
        }
      }
      if (code !== 0 || parsed === undefined || !Array.isArray(parsed.vectors)) {
        const message = (parsed && parsed.message) || stderr.trim().split('\n').slice(-1)[0] || `embed process exited with ${code}`
        throw new Error(message)
      }
      return { vectors: parsed.vectors, dim: parsed.dim || 0 }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Semantic top-k over the KB's clause vectors.
   * @param kbDir - knowledge-base directory.
   * @param query - natural-language question.
   * @param limit - how many hits to return.
   * @returns `{ hits: [{ blockId, page, section, kind, score }], available, reason? }`.
   */
  async search(kbDir, query, limit = 50) {
    const status = await this.status(kbDir)
    if (!status.available) return { hits: [], available: false, reason: 'not-built' }
    if (status.stale === true) return { hits: [], available: false, reason: 'stale' }
    if (!this.modelPresent()) return { hits: [], available: false, reason: 'model-missing' }
    let vector = this.queryCache.get(query)
    if (vector === undefined) {
      const encoded = await this.encode([query], 'query: ')
      vector = encoded.vectors[0]
      this.queryCache.set(query, vector)
      if (this.queryCache.size > 40) {
        const first = this.queryCache.keys().next()
        if (!first.done) this.queryCache.delete(first.value)
      }
    }
    const dim = vector.length
    if (dim === 0 || status.dim !== dim) return { hits: [], available: false, reason: 'dimension-mismatch' }
    let database
    try {
      const { default: nodeSqlite } = await import('node:sqlite').catch(() => ({ default: undefined }))
      if (nodeSqlite === undefined) throw new Error('node:sqlite unavailable')
      database = new nodeSqlite.DatabaseSync(join(kbDir, 'semantic.sqlite'), { readOnly: true })
      const rows = database.prepare('SELECT blockId, page, section, kind, vec FROM clause_vectors').all()
      const scored = []
      for (const row of rows) {
        const bytes = row.vec
        const buffer = new Uint8Array(bytes.length)
        buffer.set(bytes)
        const values = new Float32Array(buffer.buffer)
        if (values.length !== dim) continue
        let dot = 0
        for (let index = 0; index < dim; index += 1) dot += values[index] * vector[index]
        scored.push({ blockId: row.blockId, page: row.page, section: row.section, kind: row.kind, score: dot })
      }
      scored.sort((left, right) => right.score - left.score)
      return { hits: scored.slice(0, Math.max(1, limit)), available: true }
    } catch (error) {
      return { hits: [], available: false, reason: 'read-failed', message: String(error && error.message ? error.message : error) }
    } finally {
      try {
        if (database !== undefined) database.close()
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Run a python script and collect its JSON-line events.
 * @param options - `{ python, script, args, timeoutMs }`.
 * @returns `{ events }`.
 */
function runEvents(options) {
  return new Promise((resolve, reject) => {
    const child = spawn(options.python, [options.script, ...(options.args || [])], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
    const events = []
    let buffered = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, options.timeoutMs || 300000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffered += chunk
      let index = buffered.indexOf('\n')
      while (index !== -1) {
        const line = buffered.slice(0, index).trim()
        buffered = buffered.slice(index + 1)
        index = buffered.indexOf('\n')
        if (line === '') continue
        try {
          events.push(JSON.parse(line))
        } catch {
          // non-JSON stdout is ignored; errors come on stderr
        }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 && !events.some(event => event.event === 'error')) {
        reject(new Error(stderr.trim().split('\n').slice(-1)[0] || `embed process exited with ${code}`))
        return
      }
      resolve({ events })
    })
  })
}
