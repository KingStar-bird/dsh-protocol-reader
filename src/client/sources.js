/**
 * The `PageSource` contract and its two implementations.
 *
 * A source hides where a page comes from: the Host (Python, exact page model,
 * DOCX support) or the browser (pdf.js, no dependencies). Everything above this
 * layer — selection, annotations, the bilingual column, search — works on the
 * contract alone.
 */
import { api } from './api.js'
import { PREFIX } from './constants.js'
import { report } from './diagnostics.js'

    // Caches survive tab close and reopen within one page load. Keys carry the
    // document id, so a rebuilt document never serves a stale page model.
    /** Parsed page models, least recently used first. */
    const MODEL_CACHE = new Map()

    /** Cap on cached page models; ~300 pages is roughly 10 MB. */
    const MODEL_LIMIT = 300

    /** Model keys the reader is currently showing; never evicted. */
    const PINNED_MODELS = new Set()

    const MODEL_PENDING = new Map()

    const SCROLL_MEMORY = new Map()

    /** text -> translated text, so selecting the same passage again is instant. */
    const SELECTION_CACHE = new Map()

    /**
     * Live page sources, most recently used last.
     *
     * A browser source owns a pdf.js document and its worker, which for a
     * 2000-page file is well over 100 MB — they cannot simply accumulate. The cap
     * is 2 rather than 1 because switching between two documents and back is
     * common, and rebuilding a pdf.js document is expensive.
     */
    const SOURCES = new Map()

    const SOURCE_LIMIT = 2

    /** The lazily loaded pdf.js fallback chunk, or `undefined` while not loaded. */
    let PDFJS = undefined

    let PDFJS_PENDING = undefined


    /**
     * Load (once) the bundled pdf.js renderer.
     *
     * The chunk is served by the plugin's own Host route, but a `<script src>` to
     * that origin does not reliably reach the Host on this shell — the same
     * limitation that forces page images to be fetched and turned into blob URLs.
     * So the source is fetched as text, wrapped in a blob URL, injected as a
     * script, and read off a fixed global. It is only fetched when the browser
     * renderer is actually used, so a Host-rendered session never pays for it.
     */
    function loadPdfjs() {
      if (PDFJS !== undefined) return Promise.resolve(PDFJS)
      if (PDFJS_PENDING !== undefined) return PDFJS_PENDING
      PDFJS_PENDING = (async () => {
        const existing = window.__PROTOCOL_READER_PDFJS__
        if (existing !== undefined) {
          PDFJS = existing
          return existing
        }
        const response = await api.fetchAuthed(new URL(PREFIX + '/api/chunk', window.location.origin).toString())
        if (!response.ok) throw new Error('HTTP ' + response.status)
        const source = await response.text()
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
        try {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script')
            script.src = url
            script.async = true
            const timer = setTimeout(() => reject(new Error('pdf.js chunk timed out')), 30000)
            script.onload = () => {
              clearTimeout(timer)
              resolve()
            }
            script.onerror = () => {
              clearTimeout(timer)
              reject(new Error('pdf.js chunk failed to evaluate'))
            }
            document.head.appendChild(script)
          })
        } finally {
          // The script has been evaluated; the URL is no longer needed.
          URL.revokeObjectURL(url)
        }
        const loaded = window.__PROTOCOL_READER_PDFJS__
        if (loaded === undefined) throw new Error('pdf.js chunk loaded but registered nothing')
        PDFJS = loaded
        report('pdfjs-loaded', new Error(JSON.stringify(loaded.info || {})))
        return loaded
      })().catch((error) => {
        // A failed load must be retryable: the next attempt fetches again.
        PDFJS_PENDING = undefined
        report('pdfjs-load', error)
        throw error
      })
      return PDFJS_PENDING
    }


    /**
     * Open a document through the Host model (Python).
     * @returns a source object, or `{ status }` when the model is not usable.
     */
    async function openHostSource(address) {
      let reply
      try {
        reply = await api.get('/api/doc', { address: address })
      } catch (error) {
        return { status: 'error', message: String(error && error.message ? error.message : error) }
      }
      if (reply.status !== 'ready' || reply.doc === undefined) return { status: reply.status, progress: reply.progress, error: reply.error, converted: reply.converted }
      const doc = reply.doc
      return {
        kind: 'host',
        docId: doc.docId,
        pages: doc.pages,
        pageSizes: doc.pageSizes,
        outline: doc.outline,
        stats: doc.stats,
        bodyFontSize: doc.bodyFontSize,
        hasTextLayer: doc.hasTextLayer,
        fileName: doc.fileName,
        cache: doc.cache,
        converted: reply.converted,
        async pageModel(page, signal) {
          const answer = await api.get('/api/model', { address: address, pages: page }, signal)
          const model = answer && answer.pages && answer.pages[0]
          if (model === undefined) throw new Error('page model unavailable')
          return model
        },
        async pageImage(page, dpi) {
          const response = await api.fetchAuthed(api.pageUrl(address, page, dpi))
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const blob = await response.blob()
          return { url: URL.createObjectURL(blob), bytes: blob.size }
        },
        async search(query, limit, options = {}, signal) {
          return await api.get('/api/search', {
            address: address,
            q: query,
            limit: limit,
            case: options.caseSensitive ? 1 : 0,
            regex: options.regex ? 1 : 0,
            word: options.wholeWord ? 1 : 0,
          }, signal)
        },
        dispose() {},
      }
    }


    /**
     * Open a document with the bundled pdf.js renderer (no Python at all).
     *
     * This is the fallback path: the Host only serves raw bytes and the optional
     * language services, and everything structural comes from the browser.
     */
    async function openBrowserSource(address, onProgress) {
      const pdfjs = await loadPdfjs()
      const response = await api.fetchAuthed(api.rawUrl(address))
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (onProgress !== undefined) onProgress({ stage: 'parsing', bytes: bytes.length })
      const document = await pdfjs.open(bytes, {
        onProgress: (progress) => {
          if (onProgress !== undefined && progress && progress.total > 0) {
            onProgress({ stage: 'parsing', loaded: progress.loaded, total: progress.total })
          }
        },
      })
      const pageSizes = await document.pageSizes()
      const outline = await document.outline()
      const total = document.pages
      return {
        kind: 'browser',
        docId: 'pdfjs-' + total + '-' + (bytes.length || 0),
        pages: total,
        pageSizes: pageSizes,
        outline: outline,
        stats: { words: 0, blocks: 0, headings: outline.length },
        bodyFontSize: 10.5,
        hasTextLayer: true,
        fileName: String(address).split('/').pop(),
        converted: false,
        async pageModel(page) {
          return await document.model(page)
        },
        async pageImage(page, dpi) {
          return await document.render(page, dpi)
        },
        async search(query, limit, options = {}, signal) {
          // The Host cannot index a document it never parsed, so the search walks
          // the pages here. It searches the page's words joined by spaces — the
          // same text the Host indexes — so the offsets it returns can be turned
          // into highlight bands by the page sheet.
          const needle = String(query === undefined || query === null ? '' : query)
          let pattern = needle
          if (options.regex !== true) {
            pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            // Lookarounds, not `\b`: identifiers like `C9-26` start and end with
            // characters `\b` treats as non-word boundaries.
            if (options.wholeWord === true) pattern = `(?<![\\w])${pattern}(?![\\w])`
          }
          let expression
          try {
            expression = new RegExp(pattern, options.caseSensitive === true ? 'g' : 'gi')
          } catch (error) {
            return { hits: [], total: 0, truncated: false, error: 'bad-regex', message: String(error && error.message ? error.message : error) }
          }
          const hits = []
          let count = 0
          for (let page = 1; page <= total; page += 1) {
            // A browser-mode scan of a 2,000-page PDF takes seconds; stop as soon as
            // the query changed or the panel was closed.
            if (signal !== undefined && signal.aborted) throw Object.assign(new Error('search aborted'), { name: 'AbortError' })
            const model = await document.model(page)
            if (signal !== undefined && signal.aborted) throw Object.assign(new Error('search aborted'), { name: 'AbortError' })
            const words = Array.isArray(model.words) ? model.words : []
            const text = words.map(word => word.t).join(' ')
            if (text === '') continue
            expression.lastIndex = 0
            let perPage = 0
            let match = expression.exec(text)
            while (match !== null) {
              if (match[0] === '') {
                expression.lastIndex += 1
                match = expression.exec(text)
                continue
              }
              count += 1
              if (hits.length < limit && perPage < 60) {
                const start = match.index
                const end = start + match[0].length
                const from = Math.max(0, start - 40)
                const to = Math.min(text.length, end + 60)
                hits.push({
                  page: page,
                  start: start,
                  end: end,
                  text: match[0],
                  snippet: `${from > 0 ? '\u2026' : ''}${text.slice(from, to)}${to < text.length ? '\u2026' : ''}`,
                })
                perPage += 1
              }
              match = expression.exec(text)
            }
            if (hits.length >= limit) break
          }
          return { hits: hits, total: count, truncated: count > hits.length }
        },
        dispose() {
          try {
            document.destroy()
          } catch {
            // Already released.
          }
        },
      }
    }


    /**
     * Remember a source and evict the least recently used one beyond the cap.
     * @param key - cache key (`address|preference`).
     * @param source - the source to keep.
     */
    function rememberSource(key, source) {
      // Re-inserting moves the entry to the end, which is what makes this an LRU.
      SOURCES.delete(key)
      SOURCES.set(key, source)
      while (SOURCES.size > SOURCE_LIMIT) {
        const oldestKey = SOURCES.keys().next().value
        const evicted = SOURCES.get(oldestKey)
        SOURCES.delete(oldestKey)
        try {
          if (evicted !== undefined && typeof evicted.dispose === 'function') evicted.dispose()
        } catch (error) {
          report('source-dispose', error)
        }
      }
    }


    /** Resolve one source for an address, honouring the requested renderer. */
    async function openSource(address, preference, onProgress) {
      const cacheKey = address + '|' + preference
      const cached = SOURCES.get(cacheKey)
      if (cached !== undefined) {
        rememberSource(cacheKey, cached)
        return cached
      }
      const isPdf = /\.pdf$/i.test(address)
      if (preference === 'browser') {
        if (!isPdf) return { status: 'unsupported-format', message: 'pdf.js \u53ea\u80fd\u6e32\u67d3 PDF' }
        const source = await openBrowserSource(address, onProgress)
        rememberSource(cacheKey, source)
        return source
      }
      const host = await openHostSource(address)
      if (host.status === undefined) {
        rememberSource(cacheKey, host)
        return host
      }
      // Auto mode: every way the Host model can fail is a signal to fall back —
      // missing Python, a missing module, an unreadable format, a failed build.
      // Only `building` (a model on its way) and `unresolved`/`missing-file`
      // (errors pdf.js cannot fix either) stay on the Host path.
      const fallBack = preference === 'auto' && isPdf && (
        host.status === 'unsupported-format'
        || host.status === 'converter-unavailable'
        || host.status === 'conversion-failed'
        || host.status === 'failed'
        || host.status === 'error'
      )
      if (fallBack) {
        report('renderer-fallback', new Error(`host model unusable (${host.status}), using pdf.js`))
        const source = await openBrowserSource(address, onProgress)
        rememberSource(cacheKey, source)
        return source
      }
      return host
    }


    /**
     * Insert or refresh one page model, evicting the oldest unpinned entries.
     *
     * Page models are plain JSON, so eviction costs nothing but a re-fetch from
     * the Host (or a re-extraction in the browser renderer).
     * @param key - `${kind}:${docId}:${page}`.
     * @param model - the parsed model.
     */
    function rememberModel(key, model) {
      MODEL_CACHE.delete(key)
      MODEL_CACHE.set(key, model)
      while (MODEL_CACHE.size > MODEL_LIMIT) {
        let evicted = false
        for (const candidate of MODEL_CACHE.keys()) {
          if (PINNED_MODELS.has(candidate)) continue
          MODEL_CACHE.delete(candidate)
          evicted = true
          break
        }
        // Everything left is on screen; a temporary overshoot is better than
        // blanking a page the user is reading.
        if (!evicted) break
      }
    }


    /** Note that a model was used, so it is not the next eviction candidate. */
    function touchModel(key) {
      const model = MODEL_CACHE.get(key)
      if (model === undefined) return undefined
      MODEL_CACHE.delete(key)
      MODEL_CACHE.set(key, model)
      return model
    }


    /** Load one page model with in-flight sharing and abort support. */
    function loadPageModel(source, page, signal) {
      const key = `${source.kind}:${source.docId}:${page}`
      const cached = touchModel(key)
      if (cached !== undefined) return Promise.resolve(cached)
      const pending = MODEL_PENDING.get(key)
      if (pending !== undefined) return pending
      const task = source.pageModel(page, signal)
        .then((model) => {
          rememberModel(key, model)
          return model
        })
        .finally(() => { MODEL_PENDING.delete(key) })
      MODEL_PENDING.set(key, task)
      return task
    }


export { MODEL_CACHE, MODEL_LIMIT, PINNED_MODELS, MODEL_PENDING, SCROLL_MEMORY, SELECTION_CACHE, SOURCES, SOURCE_LIMIT, PDFJS, PDFJS_PENDING, loadPdfjs, openHostSource, openBrowserSource, rememberSource, openSource, rememberModel, touchModel, loadPageModel }
