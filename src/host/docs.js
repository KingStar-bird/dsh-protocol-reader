/**
 * Document service: owns the Python document tooling from the Host side.
 *
 * One `open(address)` call is the only entry point the routes need. It resolves
 * the address, picks a cache directory, reuses an existing model when the file
 * has not changed, and otherwise starts (or joins) one build job. Page images,
 * page models and search then read from that cache.
 *
 * Two builders share one cache layout (`py/docmodel.py` for PDF, `py/docxmodel.py`
 * for DOCX), so every feature above this layer is format-agnostic.
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, dirname, extname, join } from 'node:path'

import { cacheDirOf, ensureCacheDir, extOf, resolveAddress } from './address.js'
import { runPythonEvents } from './jobs.js'
import { RenderPool } from './render.js'
import { missingGlossaryTerms, translationKey } from './translate.js'
import { buildRefIndex, pageRefs } from './refs.js'
import { formatNotesJson, formatNotesMarkdown } from './annotations.js'

/** DPI buckets the page renderer accepts; requests snap to the nearest one. */
/**
 * DPI buckets the renderer serves.
 * Kept discrete so a resize or a zoom nudge reuses an existing image instead of
 * rendering a slightly different one. The 26 bucket exists for thumbnails: a
 * thumbnail is displayed ~104 CSS px wide, so 26 dpi (221 px on a 612pt page) is
 * already generous on a high-DPI screen, and it keeps a 2000-page strip to about
 * 30 MB instead of 50 MB at 40 dpi.
 */
const DPI_BUCKETS = [26, 110, 144, 198, 264, 352]
/**
 * Delay before a queued render batch is flushed.
 *
 * A single scroll asks for every visible page at once, so a short wait turns N
 * render calls into one. It was 20 ms, which added that latency to every
 * single-page request for no benefit once the batch had already arrived.
 */
const RENDER_COALESCE_MS = 4
/** Extensions this service can model directly. */
const SUPPORTED_EXT = new Set(['.pdf'])
/** Office formats converted to PDF first, through the Host's own converter. */
const OFFICE_EXT = new Set(['.docx', '.doc'])
/** Name of the PDF produced from an Office source inside the cache directory. */
const CONVERTED_PDF = 'converted.pdf'

/** Snap a requested DPI to the nearest bucket so the image cache stays small. */
export function snapDpi(dpi) {
  const value = Number.isFinite(dpi) ? Number(dpi) : 144
  let best = DPI_BUCKETS[0]
  let distance = Math.abs(best - value)
  for (const bucket of DPI_BUCKETS) {
    const next = Math.abs(bucket - value)
    if (next < distance) {
      best = bucket
      distance = next
    }
  }
  return best
}

/** Read `doc.json` from a cache directory, or `undefined` when absent. */
async function readDocJson(cacheDir) {
  try {
    return JSON.parse(await readFile(join(cacheDir, 'doc.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * The document service.
 */
export class DocService {
  /**
   * @param ctx - plugin context (used for address resolution against live Sessions).
   * @param config - plugin configuration.
   * @param translate - the translation service this document service delegates to.
   */
  constructor(ctx, config = {}, translate, annotations) {
    this.ctx = ctx
    this.config = config
    this.translate = translate
    this.annotations = annotations
    this.python = config.pythonPath || 'python'
    this.cacheRoot = config.cacheRoot
    this.script = fileURLToPath(new URL('../../py/docmodel.py', import.meta.url))
    this.docxScript = fileURLToPath(new URL('../../py/docxmodel.py', import.meta.url))
    this.annotExportScript = fileURLToPath(new URL('../../py/annot_export.py', import.meta.url))
    /** cacheDir -> { state, progress, promise, error, startedAt } */
    this.builds = new Map()
    /** cacheDir -> per-page searchable text (the page's words joined by spaces). */
    this.wordTexts = new Map()
    /** cacheDir -> `{ stamp, index }`, the Smart Jump reference index (built once). */
    this.refIndexes = new Map()
    /** `${cacheDir}|${bucket}` -> coalescing render queue */
    this.renderQueues = new Map()
    /** cacheDir -> the builder script that must also render its pages */
    this.renderScripts = new Map()
    /**
     * Persistent renderers, one per cache directory. Optional by design: when a
     * session cannot start, rendering falls back to a one-shot process.
     */
    this.renderPool = new RenderPool({
      python: this.python,
      serverScript: fileURLToPath(new URL('../../py/render_server.py', import.meta.url)),
      idleMs: Number(config.renderIdleMs) > 0 ? Number(config.renderIdleMs) : 5 * 60 * 1000,
      logger: ctx === undefined || ctx.logger === undefined ? undefined : ctx.logger,
    })
    /** Recent client-side failures, newest last; read through `/api/diag`. */
    this.clientLog = []
    /** Recent request outcomes, newest last. */
    this.requestLog = []
  }

  /** Record one request outcome for `/api/diag`. */
  recordRequest(entry) {
    this.requestLog.push({ time: Date.now(), ...entry })
    if (this.requestLog.length > 60) this.requestLog.splice(0, this.requestLog.length - 60)
  }

  /**
   * Record one Client-side diagnostic (render crash, unhandled error).
   * @param payload - what the page reported.
   */
  recordClientLog(payload) {
    const entry = { time: Date.now(), ...(payload || {}) }
    this.clientLog.push(entry)
    if (this.clientLog.length > 40) this.clientLog.splice(0, this.clientLog.length - 40)
    try {
      this.ctx.logger?.warn?.(`protocol-reader client ${entry.kind || 'error'}: ${entry.message || ''}`)
    } catch {
      // Logging is best effort.
    }
  }

  /** Snapshot for `/api/diag`: what the page reported plus recent request outcomes. */
  diagnostics() {
    return {
      clientErrors: this.clientLog.slice(-20),
      requests: this.requestLog.slice(-40),
      render: this.renderPool.status(),
      builds: [...this.builds.entries()].map(([cacheDir, record]) => ({
        cacheDir,
        state: record.state,
        page: record.progress && record.progress.page,
        pages: record.progress && record.progress.pages,
        error: record.error,
      })),
    }
  }

  /**
   * Open one address: resolve it, reuse or build its model.
   *
   * A PDF is modelled directly. A DOCX/DOC is first converted to PDF by the
   * Harness's own Office converter (LibreOffice under the hood), and the model is
   * then built from the converted PDF — so reading, translation, anchoring and
   * the agent tools are all identical for both formats.
   * @param address - `dsh-resource://file/…` address from the tab record.
   * @returns a status payload for the Client half.
   */
  async open(address) {
    const resolved = await resolveAddress(this.ctx, address)
    if (!resolved.ok) return { ok: false, status: 'unresolved', resolved }
    const ext = extOf(resolved.resolvedPath)
    const office = OFFICE_EXT.has(ext)
    if (!SUPPORTED_EXT.has(ext) && !office) {
      return { ok: false, status: 'unsupported-format', resolved, ext }
    }
    let fileStat
    try {
      fileStat = await stat(resolved.resolvedPath)
    } catch (error) {
      return { ok: false, status: 'missing-file', resolved, message: String(error && error.message ? error.message : error) }
    }
    if (!fileStat.isFile()) return { ok: false, status: 'not-a-file', resolved }

    const cached = await ensureCacheDir(cacheDirOf(resolved.resolvedPath, this.cacheRoot), resolved.resolvedPath)
    const doc = await readDocJson(cached.dir)
    // Size alone missed a same-size replacement; newer models record the source
    // mtime too, so a changed document is rebuilt instead of serving the old model.
    // A DOCX model cached before `mtimeMs` existed is rebuilt once: the old DOCX
    // paginator duplicated every block on every page, and treating a missing
    // timestamp as "unchanged" would keep serving that broken model. A legacy PDF
    // cache is kept: PDF extraction did not change and rebuilding the 1,981-page IB
    // model on upgrade would cost users time for no gain.
    const sameSize = doc !== undefined && doc.bytes === fileStat.size
    const sameMtime = doc !== undefined && doc.mtimeMs !== undefined && Math.abs(Number(doc.mtimeMs) - fileStat.mtimeMs) < 5
    const legacy = doc !== undefined && doc.mtimeMs === undefined
    if (sameSize && (sameMtime || (legacy && !office))) {
      return { ok: true, status: 'ready', resolved, cache: cached, doc: this.summarize(doc, cached), converted: doc.convertedFrom !== undefined }
    }
    if (office) {
      // DOCX is laid out and rendered by our own engine, not LibreOffice: the
      // bundled converter is unusable on some machines (it dies with an access
      // violation), and a self-contained layout keeps the text layer and the page
      // image in exact agreement by construction.
      const build = await this.buildFor(cached.dir, resolved.resolvedPath, undefined, ext)
      return {
        ok: true,
        status: build.error ? 'failed' : build.state === 'building' ? 'building' : 'ready',
        resolved,
        cache: cached,
        converted: true,
        progress: build.progress,
        error: build.error,
        doc: build.state === 'done' ? this.summarize(build.doc, cached) : undefined,
      }
    }
    const build = await this.buildFor(cached.dir, resolved.resolvedPath)
    return {
      ok: true,
      status: build.error ? 'failed' : build.state === 'building' ? 'building' : 'ready',
      resolved,
      cache: cached,
      progress: build.progress,
      error: build.error,
      doc: build.state === 'done' ? this.summarize(build.doc, cached) : undefined,
    }
  }

  /**
   * The renderer script for one cache directory.
   *
   * The two builders draw differently (PDF through PyMuPDF, DOCX through our own
   * layout), so a page image must be produced by the same engine that produced the
   * word boxes. The choice is recorded in `doc.json` by `extractVersion`.
   * @param cacheDir - cache directory.
   * @returns the script path to invoke for `render`.
   */
  async renderScriptFor(cacheDir) {
    const cached = this.renderScripts.get(cacheDir)
    if (cached !== undefined) return cached
    let script = this.script
    try {
      const doc = await readDocJson(cacheDir)
      if (doc !== undefined && String(doc.extractVersion || '').startsWith('docxmodel')) script = this.docxScript
    } catch {
      // Default to the PDF renderer.
    }
    this.renderScripts.set(cacheDir, script)
    return script
  }

  /**
   * Convert one Office document to PDF inside the cache directory.
   *
   * The Harness converter takes an authorized source whose `read()` is called
   * after admission, so the file is read here rather than handed over as bytes.
   * The result is cached and reused while the source's size and mtime match.
   * @param cacheDir - cache directory.
   * @param sourcePath - absolute path of the .docx/.doc.
   * @param ext - lowercase extension including the dot.
   * @param mtimeMs - source modification time, used for cache invalidation.
   * @returns `{ ok: true, pdfPath }` or a failure status.
   */
  async convertOffice(cacheDir, sourcePath, ext, mtimeMs) {
    const target = join(cacheDir, CONVERTED_PDF)
    const marker = join(cacheDir, 'converted.json')
    try {
      const recorded = JSON.parse(await readFile(marker, 'utf8'))
      const info = await stat(target)
      if (recorded.sourcePath === sourcePath && recorded.mtimeMs === mtimeMs && info.size > 0) {
        return { ok: true, pdfPath: target, cached: true }
      }
    } catch {
      // No usable conversion yet.
    }
    const officeKit = this.ctx.get('officeKit')
    if (officeKit === undefined) {
      return { ok: false, status: 'converter-unavailable', message: '\u672c profile \u672a\u6302\u8f7d officeKit\uff0c\u65e0\u6cd5\u5c06 DOCX \u8f6c\u4e3a PDF' }
    }
    try {
      const source = {
        key: sourcePath,
        version: String(mtimeMs),
        read: async (signal, maxBytes) => {
          const bytes = await readFile(sourcePath, { signal })
          if (bytes.length > maxBytes) throw new Error(`source exceeds ${maxBytes} bytes`)
          return { bytes: new Uint8Array(bytes), version: String(mtimeMs) }
        },
      }
      const converted = await officeKit.convert({
        extension: ext.slice(1),
        priority: 'foreground',
        source,
      })
      await mkdir(cacheDir, { recursive: true })
      await writeFile(target, converted.pdf)
      await writeFile(marker, JSON.stringify({ sourcePath, mtimeMs, missingFonts: converted.missingFonts || [] }), 'utf8')
      return { ok: true, pdfPath: target, cached: false, missingFonts: converted.missingFonts || [] }
    } catch (error) {
      const detail = [
        error && error.message ? String(error.message) : String(error),
        error && error.cause && error.cause.message ? `cause: ${error.cause.message}` : '',
        error && error.code ? `code: ${error.code}` : '',
      ].filter(part => part !== '').join(' | ')
      this.ctx.logger?.warn?.(`protocol-reader: office conversion failed: ${detail}`)
      return { ok: false, status: 'conversion-failed', message: detail }
    }
  }

  /**
   * Check what the Host can actually do, so the Client can pick a renderer.
   *
   * Runs one Python process that reports which modules import, and caches the
   * answer: a missing interpreter is the normal case for the fallback renderer,
   * not an error.
   * @returns `{ python, pymupdf, pillow, docx, ok, detail }`.
   */
  async probe() {
    if (this.probeResult !== undefined) return this.probeResult
    const script = [
      'import json, sys',
      'result = {"python": True, "executable": sys.executable, "version": sys.version.split()[0]}',
      'for name in ("pymupdf", "fitz", "PIL", "docx"):',
      '    try:',
      '        __import__(name)',
      '        result[name] = True',
      '    except Exception:',
      '        result[name] = False',
      'print(json.dumps(result))',
    ].join('\n')
    const promise = new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      try {
        const child = spawn(this.python, ['-c', script], { windowsHide: true })
        let out = ''
        let err = ''
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk) => { out += chunk })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk) => { err += chunk })
        child.once('error', (error) => finish({ python: false, detail: String(error && error.message ? error.message : error) }))
        child.once('close', (code) => {
          if (code !== 0) {
            finish({ python: false, detail: err.trim().split('\n').slice(-1)[0] || `exit ${code}` })
            return
          }
          try {
            const parsed = JSON.parse(out.trim())
            const pymupdf = Boolean(parsed.pymupdf || parsed.fitz)
            const pillow = Boolean(parsed.PIL)
            const docx = Boolean(parsed.docx)
            finish({
              python: true,
              executable: parsed.executable,
              version: parsed.version,
              pymupdf,
              pillow,
              docx,
              // PDF needs PyMuPDF; DOCX needs python-docx and Pillow.
              pdf: pymupdf,
              docxFormat: docx && pillow,
            })
          } catch (error) {
            finish({ python: true, detail: `unparsable probe output: ${String(error)}` })
          }
        })
      } catch (error) {
        finish({ python: false, detail: String(error && error.message ? error.message : error) })
      }
    })
    const result = await promise
    // A probe result is stable for a running Host; a missing Python is the common
    // case, so caching avoids spawning a process on every page open.
    this.probeResult = result
    return result
  }

  /**
   * A cache directory for the fallback renderer: derived from the resolved path
   * only, without touching the document model.
   * @param address - file address.
   * @returns `{ ok, cacheDir }` or `{ ok: false, reason }`.
   */
  async liteCacheDir(address) {
    const resolved = await resolveAddress(this.ctx, address)
    if (!resolved.ok) return { ok: false, reason: resolved.reason }
    const cached = await ensureCacheDir(cacheDirOf(resolved.resolvedPath, this.cacheRoot), resolved.resolvedPath)
    return { ok: true, cacheDir: cached.dir, resolvedPath: resolved.resolvedPath }
  }

  /** Annotation helpers for the browser fallback (stored selectors, no re-anchor). */
  async liteAnnotations(address) {
    const cache = await this.liteCacheDir(address)
    if (!cache.ok) return { ok: false, reason: cache.reason }
    return {
      ok: true,
      listRaw: () => this.annotations.listRaw(cache.cacheDir),
      mutate: (action, payload) => this.annotations.mutate(cache.cacheDir, action, payload),
    }
  }

  /** Batch translation for the browser fallback, which supplies its own blocks. */
  async liteTranslate(address) {
    const cache = await this.liteCacheDir(address)
    if (!cache.ok) return { ok: false, reason: cache.reason }
    return {
      ok: true,
      translate: async (blocks, lang) => {
        const store = await this.translate.store(cache.cacheDir, lang)
        const model = this.translate.resolveModel()
        const fingerprint = await this.translate.glossaryFingerprint(cache.cacheDir)
        const translations = {}
        const missing = []
        for (const block of blocks) {
          const key = translationKey(String(block.text), lang, `${model.provider}/${model.model}`, fingerprint)
          const cached = store.entries.get(key)
          if (cached !== undefined && cached.text) translations[block.id] = cached.text
          else missing.push({ id: block.id, text: String(block.text) })
        }
        let failed = []
        if (missing.length > 0) {
          const result = await this.translate.ensure({
            cacheDir: cache.cacheDir,
            lang,
            blocks: missing,
            model,
          })
          Object.assign(translations, result.translations)
          failed = result.failed
        }
        // Same post-translation glossary check as the Host-modelled path.
        const glossary = await this.translate.glossary(cache.cacheDir)
        const termMisses = []
        if (glossary.length > 0) {
          for (const block of blocks) {
            const translated = translations[block.id]
            if (translated === undefined) continue
            for (const miss of missingGlossaryTerms(glossary, String(block.text), String(translated))) {
              termMisses.push({ id: block.id, en: miss.en, zh: miss.zh })
            }
          }
        }
        return { translations, failed, cached: blocks.length - missing.length, termMisses }
      },
    }
  }

  /**
   * The public shape of `doc.json` (drops the full outline for summaries). */
  summarize(doc, cached) {
    return {
      docId: doc.docId,
      sha256: doc.sha256,
      fileName: doc.fileName,
      pages: doc.pages,
      hasTextLayer: doc.hasTextLayer,
      pageSizes: doc.pageSizes,
      outline: doc.outline,
      stats: doc.stats,
      bodyFontSize: doc.bodyFontSize,
      createdAt: doc.createdAt,
      convertedFrom: doc.convertedFrom,
      cache: cached.dir,
    }
  }

  /**
   * Write the reader's annotations into a copy of the source PDF.
   *
   * The source is never modified: the output is `<name>-annotated.pdf` beside it,
   * written atomically by `py/annot_export.py`. Annotations are already stored as
   * normalized page rectangles, so the export is a pure coordinate conversion and
   * cannot drift.
   * @param cacheDir - document cache directory.
   * @param annotations - annotation rows from `annotations.list`.
   * @returns `{ ok, path, applied, skipped }` or `{ ok: false, code, message }`.
   */
  async exportAnnotatedPdf(cacheDir, annotations) {
    const doc = await readDocJson(cacheDir)
    if (doc === undefined) return { ok: false, code: 'model-missing', message: '文档模型尚未生成' }
    const sourcePath = String(doc.path || '')
    if (!sourcePath.toLowerCase().endsWith('.pdf')) {
      return { ok: false, code: 'not-pdf', message: '仅 PDF 支持把注释写回文件' }
    }
    try {
      const info = await stat(sourcePath)
      if (!info.isFile()) return { ok: false, code: 'missing-source', message: '源 PDF 不存在或已移动' }
    } catch {
      return { ok: false, code: 'missing-source', message: '源 PDF 不存在或已移动' }
    }
    const outPath = join(dirname(sourcePath), `${basename(sourcePath, extname(sourcePath))}-annotated.pdf`)
    const payloadPath = join(cacheDir, 'annotations-export.json')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(payloadPath, JSON.stringify({ items: annotations }), 'utf8')
    const { result } = runPythonEvents({
      python: this.python,
      script: this.annotExportScript,
      args: ['--source', sourcePath, '--annotations', payloadPath, '--out', outPath],
      timeoutMs: 180000,
    })
    try {
      const settled = await result
      const done = settled.events.find(event => event.event === 'done')
      if (done === undefined) throw new Error('导出进程没有返回结果')
      return { ok: true, path: done.out, applied: done.applied, skipped: done.skipped, bytes: done.bytes }
    } catch (error) {
      return { ok: false, code: 'export-failed', message: String(error && error.message ? error.message : error) }
    }
  }

  /**
   * Write the annotations as a notes file next to the source document.
   *
   * `format` chooses `<name>-notes.md` (Markdown for a human) or
   * `<name>-notes.json` (for a script). The source document is never touched; the
   * write is atomic (temp sibling + rename) so a crash cannot leave a half file.
   * @param cacheDir - document cache directory.
   * @param annotations - annotation rows from `annotations.list`.
   * @param format - `md` (default) or `json`.
   * @param options - `{ includeContent }` to return the text as well.
   * @returns `{ ok, path, count, bytes, content? }` or `{ ok: false, code, message }`.
   */
  async exportNotes(cacheDir, annotations, format = 'md', options = {}) {
    const doc = await readDocJson(cacheDir)
    if (doc === undefined) return { ok: false, code: 'model-missing', message: '文档模型尚未生成' }
    const sourcePath = String(doc.path || '')
    if (sourcePath === '') return { ok: false, code: 'missing-source', message: '源文件路径未知' }
    const extension = format === 'json' ? 'json' : 'md'
    const exportedAt = new Date().toISOString()
    const content = extension === 'json'
      ? formatNotesJson(annotations, { title: doc.fileName, exportedAt })
      : formatNotesMarkdown(annotations, { title: doc.fileName, exportedAt })
    const outPath = join(dirname(sourcePath), `${basename(sourcePath, extname(sourcePath))}-notes.${extension}`)
    try {
      const temporary = `${outPath}.tmp-${process.pid}`
      await writeFile(temporary, content, 'utf8')
      try {
        await rename(temporary, outPath)
      } catch (error) {
        // Rename can fail on a file the user has open (e.g. a viewer holding the
        // previous export). Fall back to an in-place write; if that also fails,
        // report the original error. Either way the temp file is removed, and a
        // successful fallback is reported as success instead of "write-failed".
        let recovered = false
        try {
          await writeFile(outPath, content, 'utf8')
          recovered = true
        } catch {
          recovered = false
        }
        await rm(temporary, { force: true }).catch(() => undefined)
        if (!recovered) throw error
      }
    } catch (error) {
      return { ok: false, code: 'write-failed', message: String(error && error.message ? error.message : error) }
    }
    return {
      ok: true,
      path: outPath,
      count: Array.isArray(annotations) ? annotations.length : 0,
      bytes: Buffer.byteLength(content, 'utf8'),
      ...(options.includeContent === true ? { content } : {}),
    }
  }

  /**
   * Start or join the build job for one cache directory.
   * @param cacheDir - resolved cache directory.
   * @param pdfPath - absolute path of the PDF to model (the source, or the converted PDF).
   * @param meta - optional provenance recorded into `doc.json` after the build.
   * @param ext - source extension, which selects the builder (`.docx`/`.doc` use the DOCX layout engine).
   * @returns the live job record.
   */
  async buildFor(cacheDir, pdfPath, meta, ext = '.pdf') {
    const existing = this.builds.get(cacheDir)
    // Only an in-flight build is joined. Terminal records used to stay in the map
    // forever: a failed build was never retried, and after a finished build a
    // changed document kept returning the old record (old pages) until restart.
    if (existing !== undefined && existing.state === 'building') return existing
    const record = { state: 'building', progress: { page: 0, pages: 0 }, error: undefined, doc: undefined, startedAt: Date.now() }
    this.builds.set(cacheDir, record)
    // A rebuild replaces every derived artifact. Old page files beyond the new
    // page count, old rendered PNGs and the old word index would otherwise be
    // served alongside the new model. User data (annotations, terms, translation
    // cache) is deliberately left alone.
    this.wordTexts.delete(cacheDir)
    this.refIndexes.delete(cacheDir)
    this.renderScripts.delete(cacheDir)
    try { await this.renderPool.drop(cacheDir) } catch { /* nothing to stop */ }
    for (const directory of ['pages', 'pages_clean', 'pages_raw', 'img', 'search']) {
      try { await rm(join(cacheDir, directory), { recursive: true, force: true }) } catch { /* absent on a first build */ }
    }
    const office = OFFICE_EXT.has(String(ext || '').toLowerCase())
    const { result } = runPythonEvents({
      python: this.python,
      script: office ? this.docxScript : this.script,
      args: ['build', pdfPath, '--cache', cacheDir, '--force'],
      onEvent: (event) => {
        if (event.event === 'progress') record.progress = { page: event.page, pages: event.pages, words: event.words, blocks: event.blocks }
        else if (event.event === 'analyzed') record.progress = { ...record.progress, pages: event.pages, analyzed: true, bodyFontSize: event.bodyFontSize }
        else if (event.event === 'done') record.progress = { ...record.progress, page: event.pages, pages: event.pages }
      },
    })
    record.promise = result.then(async (settled) => {
      const built = await readDocJson(cacheDir)
      if (built !== undefined && meta !== undefined) {
        // Provenance for a converted source: the model's bytes are the converted
        // PDF's, so the caller's own staleness check needs the original size.
        built.convertedFrom = meta.convertedFrom
        built.originalBytes = meta.originalBytes
        built.bytes = meta.originalBytes
        try {
          await writeFile(join(cacheDir, 'doc.json'), JSON.stringify(built, null, 1), 'utf8')
        } catch {
          // Provenance is a convenience; the model itself is already usable.
        }
      }
      record.doc = built
      record.state = 'done'
      record.progress = { ...record.progress, page: record.doc?.pages ?? record.progress.pages, pages: record.doc?.pages ?? record.progress.pages }
      if (this.builds.get(cacheDir) === record) this.builds.delete(cacheDir)
      return settled
    }).catch((error) => {
      record.state = 'failed'
      record.error = String(error && error.message ? error.message : error)
      // Drop the failed record too: the next open retries instead of replaying
      // the old failure for the rest of the Host's lifetime.
      if (this.builds.get(cacheDir) === record) this.builds.delete(cacheDir)
      throw error
    })
    // The rejection is observed by requesters; keep an unhandled-rejection guard.
    record.promise.catch(() => undefined)
    return record
  }

  /** Read one page model file. */
  async pageModel(cacheDir, page) {
    const text = await readFile(join(cacheDir, 'pages', `p${String(page).padStart(4, '0')}.json`), 'utf8')
    return JSON.parse(text)
  }

  /**
   * Read a range of page models.
   * @param cacheDir - cache directory.
   * @param pages - 1-based page numbers.
   * @returns page models in the requested order, skipping pages that do not exist.
   */
  async pageModels(cacheDir, pages) {
    const out = []
    for (const page of pages) {
      try {
        out.push(await this.pageModel(cacheDir, page))
      } catch {
        // A page beyond the end of the document is simply absent.
      }
    }
    return out
  }

  /**
   * Resolvable references on one page (Smart Jump).
   *
   * The reference index is built once per document and rebuilt when the knowledge
   * base appears or is rebuilt, because the KB is where figure/table/clause targets
   * come from. Without a KB the index falls back to scanning page models.
   * @param cacheDir - document cache directory.
   * @param sourcePath - the resolved source path (for the KB lookup).
   * @param doc - the document summary.
   * @param page - 1-based page number.
   * @returns `{ refs }`.
   */
  async pageRefs(cacheDir, sourcePath, doc, page) {
    let kbEntry
    try {
      kbEntry = this.kb === undefined ? undefined : await this.kb.find({ path: sourcePath })
    } catch {
      kbEntry = undefined
    }
    const stamp = kbEntry === undefined ? 'no-kb' : `kb:${kbEntry.kbId}:${kbEntry.builtAt || ''}`
    let cached = this.refIndexes.get(cacheDir)
    if (cached === undefined || cached.stamp !== stamp) {
      // Concurrent page requests (a window opens several sheets at once) must join
      // one build: the index scan reads every page model, and three parallel scans
      // of a 2,000-page document would turn the first paint into a stall.
      const build = buildRefIndex(doc, cacheDir, kbEntry).then(index => ({ stamp, index }))
      this.refIndexes.set(cacheDir, { stamp, index: undefined, build })
      cached = this.refIndexes.get(cacheDir)
    }
    if (cached.build !== undefined) {
      const resolved = await cached.build
      this.refIndexes.set(cacheDir, resolved)
      cached = resolved
    }
    const model = await this.pageModel(cacheDir, page)
    return pageRefs(model, cached.index)
  }

  /**
   * Ensure page images exist at one DPI bucket and return their paths.
   *
   * Requests arriving together (a scroll adds several sheets at once) are
   * coalesced into ONE Python process: opening the PDF dominates the cost, so
   * rendering five pages in one process is far cheaper than five processes.
   * @param cacheDir - cache directory.
   * @param pages - 1-based page numbers.
   * @param dpi - requested DPI (snapped to a bucket).
   * @returns page number to `{ path, dpi, bytes }`.
   */
  async pageImages(cacheDir, pages, dpi) {
    const bucket = snapDpi(dpi)
    const wanted = [...new Set(pages.filter(page => Number.isFinite(page) && page > 0))]
    const key = `${cacheDir}|${bucket}`
    let queue = this.renderQueues.get(key)
    if (queue === undefined) {
      queue = { pending: new Set(), waiters: [], scheduled: false }
      this.renderQueues.set(key, queue)
    }
    const result = new Promise((resolve, reject) => {
      queue.waiters.push({ resolve, reject, pages: wanted, images: {}, remaining: wanted.length })
    })
    for (const page of wanted) queue.pending.add(page)
    if (!queue.scheduled) {
      queue.scheduled = true
      // Just enough slack to collect the sibling requests a single scroll
      // produces — the Client issues every visible page's fetch synchronously, so
      // they land in the same few milliseconds. This used to be 20 ms, which was
      // pure added latency on a single-page request: measured cold-page p50 went
      // from 124 ms to 107 ms just by shortening it, with batching unaffected.
      setTimeout(() => { void this.flushRenderQueue(key, cacheDir, bucket) }, RENDER_COALESCE_MS)
    }
    return await result
  }

  /** Run one Python render for everything queued for one cache + bucket. */
  async flushRenderQueue(key, cacheDir, bucket) {
    const queue = this.renderQueues.get(key)
    if (queue === undefined) return
    // At most 24 pages per renderer call. Pages beyond the batch stay queued and
    // their waiters stay pending for the next round. Results of each batch are
    // accumulated per waiter, so a caller that asked for more than 24 pages (or
    // whose pages straddle two batches) finally receives the union of its pages.
    // The old code cleared all of `pending` and resolved every waiter with only
    // the first batch's images: pages 25+ never rendered and the waiting
    // `pageImage()` threw "render produced no image for page N".
    const pages = [...queue.pending].slice(0, 24)
    const batch = new Set(pages)
    for (const page of pages) queue.pending.delete(page)
    queue.scheduled = false
    // Fold the batch's images into each waiter's accumulated result and hand back
    // every waiter whose requested pages are now all available.
    const collectReady = (images) => {
      const done = []
      const still = []
      for (const waiter of queue.waiters) {
        for (const page of waiter.pages) {
          if (images[page] !== undefined && waiter.images[page] === undefined) {
            waiter.images[page] = images[page]
            waiter.remaining -= 1
          }
        }
        if (waiter.remaining <= 0) done.push(waiter)
        else still.push(waiter)
      }
      queue.waiters = still
      return done
    }
    const scheduleNext = () => {
      if (queue.pending.size === 0 || queue.scheduled) return
      queue.scheduled = true
      setTimeout(() => { void this.flushRenderQueue(key, cacheDir, bucket) }, 0)
    }
    // Waiters whose pages were in this failed batch are rejected; the rest stay
    // queued for the next batch.
    const failBatch = (error) => {
      const still = []
      for (const waiter of queue.waiters) {
        if (waiter.pages.some(page => batch.has(page))) waiter.reject(error)
        else still.push(waiter)
      }
      queue.waiters = still
    }
    if (pages.length === 0) {
      for (const waiter of collectReady({})) waiter.resolve({})
      scheduleNext()
      return
    }
    // Answer what is already on disk in-process: spawning Python just to learn
    // that a cached PNG exists would cost more than serving the byte stream.
    const images = {}
    const missing = []
    for (const page of pages) {
      const path = join(cacheDir, 'img', `p${String(page).padStart(4, '0')}-${String(bucket)}.png`)
      try {
        const info = await stat(path)
        if (info.isFile() && info.size > 0) {
          images[page] = { path, dpi: bucket, bytes: info.size }
          continue
        }
      } catch {
        // Missing: render below.
      }
      missing.push(page)
    }
    if (missing.length === 0) {
      for (const waiter of collectReady(images)) waiter.resolve(waiter.images)
      scheduleNext()
      return
    }
    // Preferred path: the persistent renderer, which already holds this document
    // open. It removes ~430 ms of per-request startup (interpreter, PyMuPDF
    // import, PDF open) that used to dominate a cold page.
    try {
      const rendered = await this.renderPool.render(cacheDir, missing, bucket)
      for (const [page, image] of Object.entries(rendered)) images[page] = image
      for (const waiter of collectReady(images)) waiter.resolve(waiter.images)
      scheduleNext()
      return
    } catch {
      // Fall through to the one-shot process. A broken or absent persistent
      // renderer must only cost speed, never correctness.
    }
    try {
      const { result } = runPythonEvents({
        python: this.python,
        script: await this.renderScriptFor(cacheDir),
        args: ['render', cacheDir, ...missing.map(String), '--dpi', String(bucket)],
        timeoutMs: 180000,
      })
      const settled = await result
      for (const event of settled.events) {
        if (event.event !== 'image') continue
        images[event.page] = { path: event.path, dpi: bucket, bytes: event.bytes }
      }
      for (const waiter of collectReady(images)) waiter.resolve(waiter.images)
    } catch (error) {
      failBatch(error)
    }
    scheduleNext()
  }

  /**
   * Ensure one page image exists (convenience wrapper over `pageImages`).
   * @param cacheDir - cache directory.
   * @param page - 1-based page number.
   * @param dpi - requested DPI.
   * @returns `{ path, dpi, bytes }`.
   */
  async pageImage(cacheDir, page, dpi) {
    const images = await this.pageImages(cacheDir, [page], dpi)
    const image = images[page]
    if (image === undefined) throw new Error(`render produced no image for page ${page}`)
    return image
  }

  /**
   * Collect translatable blocks from a page range.
   *
   * Headings are included (a translated outline is useful), but blocks that are
   * only digits, punctuation or a lone symbol are dropped: they cost tokens and
   * have nothing to translate.
   * @param cacheDir - cache directory.
   * @param pages - 1-based page numbers.
   * @returns blocks with `id`, `text`, `page`, `section` and `kind`.
   */
  async blocksOfPages(cacheDir, pages) {
    const out = []
    for (const page of pages) {
      let model
      try {
        model = await this.pageModel(cacheDir, page)
      } catch {
        continue
      }
      for (const block of model.blocks || []) {
        const text = String(block.textNorm || block.text || '').trim()
        if (text.length < 2) continue
        if (/^[\d\s.,;:()\-–—_/|]+$/.test(text)) continue
        out.push({
          id: block.id,
          text,
          page,
          section: block.section || undefined,
          kind: block.kind || 'para',
        })
      }
    }
    return out
  }

  /**
   * Read cached translations for one page range.
   *
   * The key includes the term-base fingerprint, exactly like the writer in
   * `TranslateService.ensure`. Omitting it here meant that as soon as a document
   * had confirmed terms, every cached translation became unreachable: the reader
   * showed "待翻译" forever and each poll asked for a job that had already run.
   * @param cacheDir - document cache directory.
   * @param lang - language code.
   * @param pages - 1-based page numbers.
   * @returns `{ translations, missing, blocks, termMisses }` keyed by block id.
   */
  async translationsOfPages(cacheDir, lang, pages) {
    const blocks = await this.blocksOfPages(cacheDir, pages)
    const store = await this.translate.store(cacheDir, lang)
    const model = this.translate.resolveModel()
    const fingerprint = await this.translate.glossaryFingerprint(cacheDir)
    const glossary = await this.translate.glossary(cacheDir)
    const translations = {}
    const missing = []
    for (const block of blocks) {
      const key = translationKey(block.text, lang, `${model.provider}/${model.model}`, fingerprint)
      const cached = store.entries.get(key)
      if (cached !== undefined && cached.text) translations[block.id] = cached.text
      else missing.push(block.id)
    }
    // Terms present in a block's source but absent from its translation: the model
    // did not follow the forced glossary. Reported, not silently accepted.
    const termMisses = []
    if (glossary.length > 0) {
      for (const block of blocks) {
        const translated = translations[block.id]
        if (translated === undefined) continue
        for (const miss of missingGlossaryTerms(glossary, block.text, translated)) {
          termMisses.push({ id: block.id, page: block.page, en: miss.en, zh: miss.zh })
        }
      }
    }
    return { translations, missing, blocks, termMisses }
  }

  /**
   * Keyword search over the cleaned page texts.
   *
   * Deliberately simple for P1: exact substring search with a bounded result
   * count, reading the page files concurrently (a sequential scan of ~2000 small
   * files spends its time in syscalls, not in matching). The knowledge-base
   * phase replaces this with an FTS index (PLAN §4.6).
   * @param cacheDir - cache directory.
   * @param query - literal query (case-insensitive).
   * @param limit - maximum hits.
   * @returns hits with page, line and a small context window.
   */
  /**
   * Per-page searchable text, built once and cached.
   *
   * The text is the page's words joined by single spaces — exactly what the
   * Client can rebuild from the same page model. That equality is what makes a
   * character offset returned by the Host usable as a highlight on screen; the
   * older implementation searched `pages_clean`, whose line joining differs from
   * the word list, so matches could not be mapped back to words.
   * @param cacheDir - the document cache directory.
   * @returns `{ pages: [{ page, text }], built }`.
   */
  async wordTextIndex(cacheDir) {
    const cached = this.wordTexts.get(cacheDir)
    if (cached !== undefined) return cached
    const path = join(cacheDir, 'search', 'words.txt')
    try {
      const text = await readFile(path, 'utf8')
      const pages = []
      for (const line of text.split('\n')) {
        const tab = line.indexOf('\t')
        if (tab <= 0) continue
        pages.push({ page: Number(line.slice(0, tab)), text: line.slice(tab + 1) })
      }
      if (pages.length > 0) {
        this.wordTexts.set(cacheDir, pages)
        return pages
      }
    } catch {
      // Not built yet.
    }

    // Build from the page models. Bounded concurrency keeps a 2000-page document
    // from opening all its files at once.
    let names
    try {
      names = (await readdir(join(cacheDir, 'pages'))).filter(name => /^p\d+\.json$/.test(name)).sort()
    } catch {
      return []
    }
    const pages = new Array(names.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < names.length) {
        const index = cursor
        cursor += 1
        const name = names[index]
        try {
          const model = JSON.parse(await readFile(join(cacheDir, 'pages', name), 'utf8'))
          const words = Array.isArray(model.words) ? model.words : []
          pages[index] = { page: Number(model.page) || Number(name.slice(1, 5)), text: words.map(word => word.t).join(' ') }
        } catch {
          pages[index] = undefined
        }
      }
    }
    await Promise.all(Array.from({ length: 16 }, worker))
    const built = pages.filter(entry => entry !== undefined)
    this.wordTexts.set(cacheDir, built)
    try {
      await mkdir(join(cacheDir, 'search'), { recursive: true })
      await writeFile(path, built.map(entry => `${entry.page}\t${entry.text}`).join('\n') + '\n', 'utf8')
    } catch {
      // The index is a cache; a failed write only costs a rebuild next time.
    }
    return built
  }

  /**
   * Search the document, browser-style.
   *
   * Supports regular expressions and case sensitivity, and returns a character
   * offset per hit so the Client can paint the exact words that matched.
   * @param cacheDir - the document cache directory.
   * @param query - the needle, or a pattern when `regex` is set.
   * @param options - `limit`, `caseSensitive`, `regex`, `maxPerPage`.
   * @returns `{ hits, total, truncated, error }`.
   */
  async search(cacheDir, query, options = {}) {
    const needle = String(query === undefined || query === null ? '' : query)
    const limit = Math.max(1, Math.min(2000, Number(options.limit) || 500))
    const maxPerPage = Math.max(1, Math.min(500, Number(options.maxPerPage) || 60))
    if (needle.trim() === '') return { hits: [], total: 0, truncated: false }

    // A plain query is a regex with the metacharacters escaped, so both modes run
    // through one code path and behave identically otherwise.
    let pattern = needle
    if (options.regex !== true) {
      pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Whole-word matching uses lookarounds rather than `\b`: identifiers in a
      // standard may start or end with a punctuation character (`C9-26`, `:`, `*`)
      // where `\b` either fails to match or matches in the wrong place.
      if (options.wholeWord === true) pattern = `(?<![\\w])${pattern}(?![\\w])`
    }
    if (pattern.length > 300) return { hits: [], total: 0, truncated: false, error: 'pattern-too-long' }
    let expression
    try {
      expression = new RegExp(pattern, options.caseSensitive === true ? 'g' : 'gi')
    } catch (error) {
      return { hits: [], total: 0, truncated: false, error: 'bad-regex', message: String(error && error.message ? error.message : error) }
    }

    const pages = await this.wordTextIndex(cacheDir)
    if (pages.length === 0) return { hits: [], total: 0, truncated: false, error: 'model-not-built' }

    const hits = []
    let total = 0
    let truncated = false
    for (const entry of pages) {
      if (entry === undefined || entry.text === '') continue
      let perPage = 0
      expression.lastIndex = 0
      let match = expression.exec(entry.text)
      while (match !== null) {
        // A zero-width match would loop forever; step past it.
        if (match[0] === '') {
          expression.lastIndex += 1
          match = expression.exec(entry.text)
          continue
        }
        total += 1
        if (hits.length < limit && perPage < maxPerPage) {
          const start = match.index
          const end = start + match[0].length
          const from = Math.max(0, start - 40)
          const to = Math.min(entry.text.length, end + 60)
          hits.push({
            page: entry.page,
            start: start,
            end: end,
            text: match[0],
            snippet: `${from > 0 ? '\u2026' : ''}${entry.text.slice(from, to)}${to < entry.text.length ? '\u2026' : ''}`,
          })
          perPage += 1
        } else if (hits.length >= limit) {
          truncated = true
        }
        match = expression.exec(entry.text)
      }
      if (hits.length >= limit) break
    }
    return { hits, total, truncated, pages: pages.length }
  }
}
