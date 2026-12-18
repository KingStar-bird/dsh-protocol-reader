/**
 * Client half of the protocol reader — P1 reader.
 *
 * Registers one right-sidebar tab type that claims `.pdf` addresses, and a body
 * that renders a page-anchored reading surface: page images from the Host's
 * document model, an absolutely positioned word layer for native selection and
 * copy, an outline tree from the PDF bookmarks, and keyword search.
 *
 * Geometry rule: every word box arrives from the Host normalized to 0..1 of the
 * page, so zoom, pane width and DPI changes only multiply; stored positions
 * never go stale. Annotation anchoring in P3 builds on the same coordinates.
 *
 * Format: `window.__ModuleLoader__.load({ id, factory(require) })`. Only the
 * seed module table is require-able; `react` is one of its entries.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-protocol-reader',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** This implementation's identity in the tab system (also the body slot key). */
    const IMPL_ID = '@local/dsh-protocol-reader'
    /** Tab kind this implementation owns. */
    const KIND = 'protocol-reader'
    /** Host route prefix. */
    const PREFIX = '/protocol-reader'
    /** Extensions this reader claims in this phase. */
    const CLAIMED_EXT = /\.(pdf|docx|doc)$/i
    const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'
    /** Gap between page sheets, in CSS pixels. */
    const PAGE_GAP = 12
    /** Inset around the sheet column. */
    const COLUMN_INSET = 16
    const ZOOM_MIN = 0.35
    const ZOOM_MAX = 4

    // ------------------------------------------------------------------ styles
    const S = {
      root: {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        font: 'inherit', color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-base, transparent)', position: 'relative',
      },
      toolbar: {
        display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto', flexWrap: 'wrap',
        padding: '6px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
        background: 'var(--dsw-alias-bg-base, transparent)',
      },
      spacer: { flex: '1 1 auto' },
      main: { display: 'flex', flex: '1 1 auto', minHeight: 0 },
      side: {
        flex: '0 0 260px', minWidth: 180, maxWidth: '60%', overflow: 'auto',
        borderRight: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
        padding: '8px 6px', display: 'flex', flexDirection: 'column', gap: 2,
      },
      scroller: {
        flex: '1 1 auto', minWidth: 0, overflow: 'auto', position: 'relative',
        scrollbarGutter: 'stable',
        background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))',
      },
      sheet: {
        position: 'relative', margin: `0 auto ${PAGE_GAP}px auto`, overflow: 'hidden',
        background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,.28)', borderRadius: 2,
      },
      image: { display: 'block', width: '100%', height: 'auto', userSelect: 'none' },
      textLayer: {
        position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden',
        lineHeight: 1, color: 'transparent', zIndex: 2,
      },
      word: {
        position: 'absolute', whiteSpace: 'pre', color: 'transparent',
        transformOrigin: '0 0', cursor: 'text',
      },
      placeholder: {
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))', fontSize: 12,
        background: 'var(--dsw-alias-bg-base, #fafafa)',
      },
      btn: {
        appearance: 'none', border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', borderRadius: 6, fontSize: 12,
        lineHeight: '20px', padding: '2px 8px', cursor: 'pointer', font: 'inherit',
      },
      btnActive: {
        background: 'var(--dsw-alias-bg-layer-2, rgba(64,120,200,.16))',
        borderColor: 'var(--dsw-alias-brand-primary, rgba(64,120,200,.6))',
      },
      input: {
        flex: '0 1 180px', minWidth: 80, fontSize: 12, padding: '3px 7px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-base, transparent)', color: 'inherit', font: 'inherit',
      },
      pageInput: {
        width: 52, textAlign: 'center', fontSize: 12, padding: '2px 4px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', font: 'inherit',
      },
      muted: { fontSize: 11, opacity: 0.62 },
      outlineRow: {
        display: 'block', width: '100%', textAlign: 'left', background: 'transparent',
        border: 'none', color: 'inherit', font: 'inherit', fontSize: 12, lineHeight: '18px',
        padding: '2px 6px', borderRadius: 4, cursor: 'pointer', overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      hit: {
        display: 'block', width: '100%', textAlign: 'left', background: 'transparent',
        border: 'none', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
        color: 'inherit', font: 'inherit', fontSize: 12, lineHeight: '17px', padding: '5px 6px',
        cursor: 'pointer',
      },
      card: {
        margin: '16px auto', maxWidth: 560, padding: '14px 16px', borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-base, transparent)', fontSize: 12, lineHeight: '19px',
      },
      bar: {
        height: 4, borderRadius: 2, background: 'var(--dsw-alias-bg-layer-2, rgba(64,120,200,.2))',
        overflow: 'hidden', marginTop: 8,
      },
      barFill: { height: '100%', background: 'var(--dsw-alias-brand-primary, #4078c8)', transition: 'width .25s linear' },
      badge: {
        display: 'inline-block', padding: '0 6px', borderRadius: 4, fontSize: 11, lineHeight: '18px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
      },
    }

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

    // -------------------------------------------------------------- diagnostics
    // A crash inside a slot entry blanks the panel with no visible reason, and a
    // ResizeObserver oscillation freezes the page. Both are invisible from the
    // Host, so the reader reports them to its own route and renders them inline.
    const REPORTED = new Set()

    /** Send one diagnostic record to the Host (best effort, never throws). */
    function report(kind, error, extra) {
      const message = error && error.message ? String(error.message) : String(error)
      const key = kind + '|' + message
      if (REPORTED.has(key) || REPORTED.size > 40) return
      REPORTED.add(key)
      const payload = {
        kind,
        message,
        stack: error && error.stack ? String(error.stack).slice(0, 4000) : undefined,
        extra: extra === undefined ? undefined : String(extra).slice(0, 2000),
        location: typeof window !== 'undefined' && window.location ? window.location.href : undefined,
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
        time: Date.now(),
      }
      try {
        console.error('[protocol-reader]', kind, payload)
      } catch {
        // Console may be missing in exotic contexts.
      }
      try {
        fetch(PREFIX + '/api/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(() => undefined)
      } catch {
        // Reporting is never allowed to break the reader.
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('error', (event) => report('window-error', event.error || event.message))
      window.addEventListener('unhandledrejection', (event) => report('unhandled-rejection', event.reason))
    }

    /**
     * Current client-side resource footprint.
     *
     * Caches are capped, but "capped" is only meaningful if it can be observed:
     * this is what the diagnostics panel shows and what makes a regression in
     * eviction visible instead of a slow memory climb nobody notices.
     */
    function resourceStats() {
      const sources = []
      for (const [key, source] of SOURCES) sources.push({ key: key.split('|').pop(), kind: source.kind, pages: source.pages })
      return {
        sources: sources,
        sourceLimit: SOURCE_LIMIT,
        models: MODEL_CACHE.size,
        modelLimit: MODEL_LIMIT,
        pinned: PINNED_MODELS.size,
        selectionCache: SELECTION_CACHE.size,
        pdfjsLoaded: PDFJS !== undefined,
      }
    }

    /** Send one statistics snapshot to the Host (not deduplicated like errors). */
    function reportStats(label) {
      let body
      try {
        body = JSON.stringify({
          kind: 'stats',
          message: label,
          extra: JSON.stringify(resourceStats()),
          time: Date.now(),
        })
      } catch {
        return
      }
      try {
        fetch(PREFIX + '/api/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body,
          keepalive: true,
        }).catch(() => undefined)
      } catch {
        // Diagnostics are never allowed to break the reader.
      }
    }

    /** Render-error boundary: shows the failure instead of blanking the panel. */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: undefined }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        report('render', error, info && info.componentStack ? info.componentStack : undefined)
      }

      render() {
        const error = this.state.error
        if (error === undefined) return this.props.children
        return h('div', { style: S.root },
          h('div', { style: S.card },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '\u9605\u8bfb\u5668\u6e32\u67d3\u5931\u8d25'),
            h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, String(error && error.message ? error.message : error)),
            h('div', {
              style: sx(S.muted, {
                marginTop: 8, whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto',
                fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
              }),
            }, String(error && error.stack ? error.stack : '').slice(0, 2000)),
            h('div', { style: sx(S.muted, { marginTop: 8 }) },
              '\u9519\u8bef\u5df2\u4e0a\u62a5\u5230 Host\uff08/protocol-reader/api/diag\uff09\uff0c\u53ef\u636e\u6b64\u4fee\u590d\u3002'),
          ),
        )
      }
    }

    // --------------------------------------------------------------------- api
    const api = (() => {
      const token = (typeof window !== 'undefined' && window.__PROTOCOL_READER__ && window.__PROTOCOL_READER__.token) || ''
      const headers = token ? { 'x-pr-token': token } : {}
      /** GET a JSON endpoint under the plugin prefix. */
      async function get(path, params, signal) {
        const url = new URL(PREFIX + path, window.location.origin)
        for (const entry of Object.entries(params || {})) {
          const key = entry[0]
          const value = entry[1]
          if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
        }
        const res = await fetch(url.toString(), { headers, signal })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      }
      /** URL of one rendered page image. */
      function pageUrl(address, page, dpi) {
        const url = new URL(PREFIX + '/api/page', window.location.origin)
        url.searchParams.set('address', address)
        url.searchParams.set('p', String(page))
        url.searchParams.set('dpi', String(Math.round(dpi)))
        return url.toString()
      }
      /** URL of a document's raw bytes (used by the browser fallback renderer). */
      function rawUrl(address) {
        const url = new URL(PREFIX + '/api/raw', window.location.origin)
        url.searchParams.set('address', address)
        return url.toString()
      }
      /** POST a JSON body to one endpoint under the plugin prefix. */
      async function postJson(path, body, signal) {
        const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body === undefined ? {} : body),
          signal,
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      }
      /**
       * POST and consume a server-sent-event reply. `onEvent` receives each
       * decoded JSON event; the promise settles when the stream closes.
       */
      async function postStream(path, body, onEvent, signal) {
        const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
          body: JSON.stringify(body === undefined ? {} : body),
          signal,
        })
        if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`)
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const step = await reader.read()
          if (step.done) break
          buffer += decoder.decode(step.value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue
              const payload = line.slice(5).trim()
              if (payload === '') continue
              try {
                onEvent(JSON.parse(payload))
              } catch {
                // A truncated event is dropped; the next one is complete.
              }
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      }
      return { get, postJson, postStream, pageUrl, rawUrl, token }
    })()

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
    /** One-shot layout diagnostics flag (see `report`). */
    const LAYOUT_REPORTED = { done: false }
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
        const response = await fetch(new URL(PREFIX + '/api/chunk', window.location.origin).toString())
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
          const response = await fetch(api.pageUrl(address, page, dpi), { headers: api.token ? { 'x-pr-token': api.token } : {} })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const blob = await response.blob()
          return { url: URL.createObjectURL(blob), bytes: blob.size }
        },
        async search(query, limit) {
          return await api.get('/api/search', { address: address, q: query, limit: limit }, undefined)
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
      const response = await fetch(api.rawUrl(address))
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
        async search(query, limit) {
          // The Host cannot index a document it never parsed, so the search walks
          // the pages here, caching each page's text as it goes.
          const needle = String(query || '').toLowerCase()
          const hits = []
          let count = 0
          for (let page = 1; page <= total; page += 1) {
            const model = await document.model(page)
            const lines = String(model.text || '').split('\n')
            for (let index = 0; index < lines.length; index += 1) {
              const at = lines[index].toLowerCase().indexOf(needle)
              if (at === -1) continue
              count += 1
              if (hits.length < limit) {
                const line = lines[index]
                const from = Math.max(0, at - 40)
                const to = Math.min(line.length, at + needle.length + 60)
                hits.push({
                  page: page,
                  line: index + 1,
                  text: line,
                  snippet: `${from > 0 ? '\u2026' : ''}${line.slice(from, to)}${to < line.length ? '\u2026' : ''}`,
                })
              }
            }
            if (count > limit * 4) break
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

    // ------------------------------------------------------------------ hooks
    /**
     * Resolve the document for one tab.
     * @param address - file address.
     * @param preference - `auto` | `host` | `browser`.
     * @returns `{ status, ...summary, source }`.
     */
    function useDoc(address, preference) {
      const [state, setState] = React.useState({ status: 'loading' })
      React.useEffect(() => {
        if (!address) {
          setState({ status: 'no-address' })
          return undefined
        }
        let cancelled = false
        let timer
        setState({ status: 'loading' })
        const run = async () => {
          try {
            const source = await openSource(address, preference, (progress) => {
              if (!cancelled) setState({ status: 'building', progress: progress, renderer: 'browser' })
            })
            if (cancelled) return
            if (source.status !== undefined) {
              setState(source)
              if (source.status === 'building') {
                timer = setTimeout(run, 700)
                return
              }
              return
            }
            setState({
              status: 'ready',
              pages: source.pages,
              pageSizes: source.pageSizes,
              outline: source.outline,
              stats: source.stats,
              bodyFontSize: source.bodyFontSize,
              hasTextLayer: source.hasTextLayer,
              fileName: source.fileName,
              cache: source.cache,
              converted: source.converted,
              renderer: source.kind,
              source: source,
            })
          } catch (error) {
            if (!cancelled) {
              report('open-source', error, preference)
              setState({ status: 'error', message: String(error && error.message ? error.message : error) })
            }
          }
        }
        run()
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [address, preference])
      return state
    }

    /** Load one page's word/block model when the page becomes worth rendering. */
    function usePageModel(source, page, wanted) {
      const key = source === undefined ? null : `${source.kind}:${source.docId}:${page}`
      const [state, setState] = React.useState({ key: null })
      React.useEffect(() => {
        if (!wanted || source === undefined || key === null) return undefined
        const cached = touchModel(key)
        if (cached !== undefined) {
          setState({ key: key, status: 'ready', model: cached })
          return undefined
        }
        const controller = new AbortController()
        setState({ key: key, status: 'loading' })
        loadPageModel(source, page, controller.signal)
          .then((model) => {
            if (!controller.signal.aborted) setState({ key: key, status: 'ready', model: model })
          })
          .catch((error) => {
            if (!controller.signal.aborted) {
              setState({ key: key, status: 'error', error: String(error && error.message ? error.message : error) })
            }
          })
        return () => controller.abort()
      }, [wanted, key, source, page])
      // A state from another page must never leak into this one.
      return state.key === key ? state : { key: key, status: 'idle' }
    }

    // ------------------------------------------------------------- components
    /** One toolbar button. */
    function Btn(props) {
      return h('button', {
        type: 'button',
        title: props.title,
        onClick: props.onClick,
        disabled: props.disabled,
        style: sx(S.btn, props.active ? S.btnActive : null, props.disabled ? { opacity: 0.45, cursor: 'default' } : null, props.style),
      }, props.children)
    }

    /**
     * Load one page image as a Blob URL.
     *
     * The page is served by the desktop shell's own `dsh-app://` origin. A plain
     * `<img src>` to that origin never reaches the Host on this build, while a
     * `fetch` through the same origin does, so images are fetched and handed to
     * the sheet as object URLs. Revoking on release keeps memory bounded.
     */
    function usePageImage(source, page, dpi, active, attempt) {
      const [state, setState] = React.useState({ status: 'idle' })
      React.useEffect(() => {
        if (!active || source === undefined) {
          setState({ status: 'idle' })
          return undefined
        }
        let cancelled = false
        let objectUrl
        setState({ status: 'loading' })
        source.pageImage(page, dpi)
          .then((image) => {
            objectUrl = image.url
            if (cancelled) {
              URL.revokeObjectURL(image.url)
              return
            }
            setState({ status: 'ready', url: image.url })
          })
          .catch((error) => {
            if (cancelled) return
            report('page-image', error, `page ${page} dpi ${dpi}`)
            setState({ status: 'error', message: String(error && error.message ? error.message : error) })
          })
        return () => {
          cancelled = true
          if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
        }
      }, [active, source, page, dpi, attempt])
      return state
    }

    /**
     * Annotation highlights, with a comment card that appears on hover and edits
     * in place on click.
     *
     * The card lives next to the highlight rather than only in the side panel:
     * the whole point of marking a passage is to see and fix the note without
     * leaving the page. Stored rects are re-merged on render because annotations
     * written by an older build carry one rect per word, which paints as darker
     * overlapping bands.
     */
    function AnnotationLayer(props) {
      const width = props.width
      const height = props.height
      const annotations = props.annotations || []
      const [hovered, setHovered] = React.useState(undefined)
      const [editing, setEditing] = React.useState(undefined)
      const [draft, setDraft] = React.useState('')
      const [saving, setSaving] = React.useState(false)

      if (annotations.length === 0) return null

      const beginEdit = (annotation) => {
        setEditing(annotation.id)
        setDraft(annotation.comment || '')
        setHovered(annotation.id)
      }

      const commit = async (annotation) => {
        setSaving(true)
        try {
          if (props.onComment) await props.onComment(annotation, draft)
          setEditing(undefined)
        } finally {
          setSaving(false)
        }
      }

      return h('div', {
        style: { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none', zIndex: 4 },
      }, annotations.map((annotation) => {
        const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow
        const rects = mergeRectRows(annotation.rects || [])
        if (rects.length === 0) return null
        const isEditing = editing === annotation.id
        const isHovered = hovered === annotation.id
        const cardVisible = isEditing || isHovered
        const anchor = rects[0]
        const anchorTop = anchor[1] * height
        const anchorBottom = rects[rects.length - 1][3] * height
        const anchorLeft = Math.min(Math.max(4, anchor[0] * width), Math.max(4, width - 300))
        // The sheet clips its overflow, so the card has to fit: place it below the
        // passage unless that would run past the page, in which case put it above.
        const estimated = isEditing ? 140 : 64
        const placeAbove = anchorBottom + 8 + estimated > height && anchorTop - 8 - estimated > 0
        const cardPosition = placeAbove
          ? { left: anchorLeft, bottom: Math.max(0, height - anchorTop + 8) + 'px' }
          : { left: anchorLeft, top: Math.min(anchorBottom + 8, Math.max(4, height - 24)) + 'px' }

        return h('div', { key: annotation.id }, rects.map((rect, rectIndex) => h('div', {
          key: 'r' + rectIndex,
          onMouseEnter: () => setHovered(annotation.id),
          onMouseLeave: () => setHovered((current) => (current === annotation.id && !isEditing ? undefined : current)),
          onClick: (event) => {
            event.stopPropagation()
            beginEdit(annotation)
          },
          style: {
            position: 'absolute',
            left: (rect[0] * width) + 'px',
            top: (rect[1] * height) + 'px',
            width: Math.max(2, (rect[2] - rect[0]) * width) + 'px',
            height: Math.max(2, (rect[3] - rect[1]) * height) + 'px',
            background: isHovered || isEditing ? palette.hover || palette.fill : palette.fill,
            borderBottom: '1.5px solid ' + palette.line,
            borderRadius: 1,
            pointerEvents: 'auto',
            cursor: 'pointer',
          },
        })),
        // A small affordance at the end of the passage, like the note marker in
        // word processors: it tells the reader there is a comment to read.
        h('button', {
          key: 'marker',
          type: 'button',
          title: annotation.comment ? '\u67e5\u770b / \u7f16\u8f91\u6279\u6ce8' : '\u6dfb\u52a0\u6279\u6ce8',
          onMouseEnter: () => setHovered(annotation.id),
          onClick: (event) => {
            event.stopPropagation()
            beginEdit(annotation)
          },
          style: {
            position: 'absolute',
            left: Math.min(Math.max(0, anchor[0] * width), width - 16) + 'px',
            top: Math.max(0, anchor[1] * height - 17) + 'px',
            width: 15, height: 15, padding: 0, borderRadius: 3,
            border: '1px solid ' + palette.line,
            background: annotation.comment ? palette.line : 'rgba(255,255,255,.92)',
            color: annotation.comment ? '#fff' : palette.line,
            fontSize: 9, lineHeight: '13px', textAlign: 'center',
            cursor: 'pointer', pointerEvents: 'auto', zIndex: 6,
          },
        }, '\u25ad'),
        cardVisible
          ? h('div', {
            key: 'card',
            onMouseEnter: () => setHovered(annotation.id),
            onMouseLeave: () => setHovered((current) => (current === annotation.id && !isEditing ? undefined : current)),
            style: {
              position: 'absolute',
              ...cardPosition,
              width: 280,
              background: 'var(--dsw-alias-bg-overlay, Canvas)',
              color: 'var(--dsw-alias-label-primary, CanvasText)',
              border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))',
              borderRadius: 8,
              boxShadow: '0 6px 20px rgba(0,0,0,.22)',
              padding: '7px 9px',
              fontSize: 11.5,
              lineHeight: '17px',
              pointerEvents: 'auto',
              zIndex: 7,
            },
          },
            isEditing
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary, #666)' } },
                  '\u6b63\u5728\u7f16\u8f91\u6279\u6ce8'),
                h('textarea', {
                  autoFocus: true,
                  value: draft,
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') { setEditing(undefined); setHovered(undefined) }
                    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) void commit(annotation)
                  },
                  style: {
                    width: '100%', minHeight: 56, resize: 'vertical', boxSizing: 'border-box',
                    font: 'inherit', fontSize: 11.5, lineHeight: '17px', padding: '4px 6px',
                    border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.45))',
                    borderRadius: 5,
                    background: 'var(--dsw-alias-bg-layer-1, Canvas)',
                    color: 'inherit',
                  },
                }),
                h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
                  h(Btn, { onClick: () => { void commit(annotation) }, disabled: saving }, saving ? '\u4fdd\u5b58\u4e2d\u2026' : '\u4fdd\u5b58'),
                  h(Btn, { onClick: () => { setEditing(undefined); setHovered(undefined) } }, '\u53d6\u6d88'),
                  h('div', { style: { flex: '1 1 auto' } }),
                  h(Btn, {
                    title: '\u5220\u9664\u8fd9\u6761\u6807\u6ce8',
                    onClick: () => {
                      setEditing(undefined)
                      setHovered(undefined)
                      if (props.onDelete) void props.onDelete(annotation)
                    },
                  }, '\u5220\u9664'),
                ),
                h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary, #666)' } },
                  'Ctrl+Enter \u4fdd\u5b58 \u00b7 Esc \u53d6\u6d88'),
              )
              : h('div', null,
                // No quoted text here: the passage is right under the card, so
                // repeating it only pushes the comment out of the way.
                annotation.comment
                  ? h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, annotation.comment)
                  : h('div', { style: { color: 'var(--dsw-alias-label-secondary, #666)' } },
                    '\u8fd8\u6ca1\u6709\u6279\u6ce8\uff0c\u70b9\u51fb\u6dfb\u52a0'),
              ),
          )
          : null,
        )
      }))
    }

    /** A page sheet: image plus word layer, or a placeholder while off-screen. */
    function PageSheet(props) {
      const source = props.source
      const doc = props.doc
      const index = props.index
      const width = props.width
      const active = props.active
      const page = index + 1
      const size = doc.pageSizes[index] || doc.pageSizes[0] || [612, 792]
      const aspect = size[1] / size[0]
      const cssHeight = Math.max(40, Math.round(width * aspect))
      const dpr = typeof window !== 'undefined' ? clamp(window.devicePixelRatio || 1, 1, 2) : 1
      const dpi = Math.round((72 * width * dpr) / size[0])
      const [retry, setRetry] = React.useState(0)
      const model = usePageModel(source, page, active)
      const image = usePageImage(source, page, dpi, active, retry)
      const words = model.status === 'ready' ? model.model.words : undefined

      return h('div', {
        style: sx(S.sheet, { width: width + 'px', height: cssHeight + 'px' }),
        'data-page': page,
        'data-page-index': index,
      },
        image.status === 'ready' && image.url !== undefined
          ? h('img', {
            src: image.url,
            alt: '',
            draggable: false,
            decoding: 'async',
            style: S.image,
          })
          : h('div', { style: sx(S.placeholder, { width: '100%', height: '100%' }) },
            image.status === 'error' ? '\u7b2c ' + page + ' \u9875\u52a0\u8f7d\u5931\u8d25' : String(page)),
        words !== undefined
          ? h('div', { className: 'pr-text-layer', style: S.textLayer, 'data-text-layer': page },
            words.map((word, wordIndex) => {
              const b = word.b
              const wordWidth = Math.max(1, (b[2] - b[0]) * width)
              const wordHeight = Math.max(1, (b[3] - b[1]) * cssHeight)
              return h('span', {
                key: wordIndex + ':' + retry,
                'data-w': word.i,
                'data-page': page,
                style: sx(S.word, {
                  left: (b[0] * width).toFixed(2) + 'px',
                  top: (b[1] * cssHeight).toFixed(2) + 'px',
                  width: wordWidth.toFixed(2) + 'px',
                  height: wordHeight.toFixed(2) + 'px',
                  fontSize: Math.round(wordHeight) + 'px',
                  lineHeight: Math.round(wordHeight) + 'px',
                }),
              }, word.t)
            }),
          )
          : null,
        // Our own selection highlight: one translucent band per line, drawn after
        // the text layer so it sits under nothing but the flash/annotation layers.
        words !== undefined && props.selection !== undefined && props.selection.page === page
          ? h('div', { style: { position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2 } },
            rangeRects(words, props.selection.fromWord, props.selection.toWord).map((rect, rectIndex) => h('div', {
              key: 'sel' + rectIndex,
              style: {
                position: 'absolute',
                left: (rect[0] * width).toFixed(2) + 'px',
                top: (rect[1] * cssHeight).toFixed(2) + 'px',
                width: Math.max(2, (rect[2] - rect[0]) * width).toFixed(2) + 'px',
                height: Math.max(2, (rect[3] - rect[1]) * cssHeight).toFixed(2) + 'px',
                background: 'rgba(64,128,255,.32)',
              },
            })),
          )
          : null,
        props.flash !== undefined && props.flash.page === page
          ? h('div', {
            style: {
              position: 'absolute',
              left: (props.flash.rect[0] * width) + 'px',
              top: (props.flash.rect[1] * cssHeight) + 'px',
              width: Math.max(4, (props.flash.rect[2] - props.flash.rect[0]) * width) + 'px',
              height: Math.max(4, (props.flash.rect[3] - props.flash.rect[1]) * cssHeight) + 'px',
              background: 'rgba(246,196,69,.34)',
              border: '1px solid rgba(214,160,20,.85)',
              borderRadius: 2,
              pointerEvents: 'none',
              zIndex: 3,
            },
          })
          : null,
        (props.annotations || []).length > 0
          ? h(AnnotationLayer, {
            width: width,
            height: cssHeight,
            annotations: props.annotations,
            onComment: props.onAnnotationComment,
            onDelete: props.onAnnotationDelete,
          })
          : null,
        image.status === 'error'
          ? h('div', {
            style: sx(S.placeholder, {
              position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
              background: 'rgba(220,80,80,.08)', cursor: 'pointer',
            }),
            onClick: () => setRetry(value => value + 1),
            title: '\u70b9\u51fb\u91cd\u8bd5',
          }, '\u7b2c ' + page + ' \u9875\u6e32\u67d3\u5931\u8d25\uff0c\u70b9\u51fb\u91cd\u8bd5')
          : null,
      )
    }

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

    /** One outline row with collapsible children. */
    function OutlineNode(props) {
      const node = props.node
      const depth = props.depth
      const onJump = props.onJump
      const [open, setOpen] = React.useState(depth < 1)
      const hasChildren = node.children.length > 0
      return h('div', null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 2 } },
          hasChildren
            ? h('button', {
              type: 'button',
              onClick: () => setOpen(value => !value),
              style: sx(S.btn, { border: 'none', padding: '0 3px', fontSize: 10, lineHeight: '16px', background: 'transparent' }),
              title: open ? '\u6298\u53e0' : '\u5c55\u5f00',
            }, open ? '\u25be' : '\u25b8')
            : h('span', { style: { width: 14, display: 'inline-block' } }),
          h('button', {
            type: 'button',
            onClick: () => onJump(node.page),
            style: sx(S.outlineRow, { paddingLeft: 0 }),
            title: `${node.title}  (p.${node.page})`,
          }, node.title),
          h('span', { style: sx(S.muted, { marginLeft: 'auto', paddingLeft: 6 }) }, String(node.page)),
        ),
        hasChildren && open
          ? h('div', { style: { paddingLeft: 12 } }, node.children.map((child, childIndex) => h(OutlineNode, {
            key: childIndex, node: child, depth: depth + 1, onJump: onJump,
          })))
          : null,
      )
    }

    /** Search results list. */
    function SearchPanel(props) {
      const source = props.source
      const onJump = props.onJump
      const [query, setQuery] = React.useState('')
      const [state, setState] = React.useState({ status: 'idle' })
      const run = async () => {
        const needle = query.trim()
        if (needle === '') return
        if (source === undefined) {
          setState({ status: 'error', message: '\u6587\u6863\u5c1a\u672a\u5c31\u7eea' })
          return
        }
        setState({ status: 'loading' })
        try {
          // The source decides where the search runs: the Host index when the
          // Host modelled the document, the page texts when pdf.js did.
          const reply = await source.search(needle, 80)
          setState({ status: 'ready', hits: reply.hits || [], total: reply.total || 0, truncated: reply.truncated })
        } catch (error) {
          report('search', error)
          setState({ status: 'error', message: String(error && error.message ? error.message : error) })
        }
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { display: 'flex', gap: 4 } },
          h('input', {
            style: sx(S.input, { flex: '1 1 auto' }),
            placeholder: '\u5728\u6b63\u6587\u4e2d\u641c\u7d22\u2026',
            value: query,
            onChange: event => setQuery(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter') run() },
          }),
          h(Btn, { onClick: run }, '\u641c\u7d22'),
        ),
        state.status === 'loading' ? h('div', { style: S.muted }, '\u641c\u7d22\u4e2d\u2026') : null,
        state.status === 'error'
          ? h('div', { style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, state.message)
          : null,
        state.status === 'ready' ? h('div', { style: S.muted }, `${state.total} \u5904\u547d\u4e2d${state.truncated ? '\uff08\u5df2\u622a\u65ad\uff09' : ''}`) : null,
        state.status === 'ready'
          ? (state.hits || []).map((hit, index) => h('button', {
            key: index,
            type: 'button',
            style: S.hit,
            onClick: () => onJump(hit.page),
            title: hit.text,
          },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
              h('span', { style: { fontWeight: 600 } }, 'p.' + hit.page),
              h('span', { style: S.muted }, hit.snippet),
            ),
          ))
          : null,
      )
    }

    /** A non-ready document state: building progress, unsupported, or failure. */
    function StatusCard(props) {
      const doc = props.doc
      if (doc.status === 'loading') {
        return h('div', { style: S.card }, h('div', { style: { fontWeight: 600 } }, '\u6b63\u5728\u8fde\u63a5\u6587\u6863\u670d\u52a1\u2026'))
      }
      if (doc.status === 'building') {
        const progress = doc.progress || {}
        const pages = progress.pages || 0
        const done = progress.page || 0
        const percent = pages > 0 ? Math.round((done / pages) * 100) : 0
        return h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '\u6b63\u5728\u89e3\u6790\u6587\u6863\u2026'),
          h('div', { style: S.muted }, pages > 0 ? `\u5df2\u5904\u7406 ${done} / ${pages} \u9875` : '\u6b63\u5728\u8bfb\u53d6 PDF \u76ee\u5f55\u4e0e\u5b57\u4f53\u2026'),
          h('div', { style: S.bar }, h('div', { style: sx(S.barFill, { width: percent + '%' }) })),
          h('div', { style: sx(S.muted, { marginTop: 8 }) },
            '\u9996\u6b21\u6253\u5f00\u9700\u8981\u5efa\u7acb\u9875/\u8bcd/\u5757\u6a21\u578b\uff081981 \u9875\u7ea6 45 \u79d2\uff09\uff0c\u4e4b\u540e\u6253\u5f00\u662f\u6beb\u79d2\u7ea7\u3002'),
        )
      }
      const reasons = {
        unresolved: '\u65e0\u6cd5\u89e3\u6790\u8fd9\u4e2a\u6587\u4ef6\u5730\u5740',
        'unsupported-format': '\u4e0d\u652f\u6301\u7684\u683c\u5f0f\uff08Host \u652f\u6301 PDF/DOCX/DOC\uff0cpdf.js \u53ea\u652f\u6301 PDF\uff09',
        'converter-unavailable': '\u672c profile \u672a\u6302\u8f7d Office \u8f6c\u6362\u5668\uff0cDOCX \u65e0\u6cd5\u8f6c\u4e3a PDF',
        'conversion-failed': 'DOCX \u8f6c PDF \u5931\u8d25',
        'missing-file': '\u6e90\u6587\u4ef6\u4e0d\u53ef\u8bfb\u6216\u5df2\u88ab\u79fb\u52a8',
        'not-a-file': '\u8fd9\u4e2a\u5730\u5740\u4e0d\u662f\u666e\u901a\u6587\u4ef6',
        'no-address': '\u6ca1\u6709\u62ff\u5230\u6587\u4ef6\u5730\u5740\uff08\u5df2\u81ea\u52a8\u4e0a\u62a5\u6807\u7b7e\u9875\u53c2\u6570\u5f62\u72b6\uff09',
        error: '\u8bfb\u53d6\u6587\u6863\u5931\u8d25',
        failed: '\u89e3\u6790\u6587\u6863\u5931\u8d25',
      }
      const reason = reasons[doc.status] || doc.status
      return h('div', { style: S.card },
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, reason),
        doc.resolved && doc.resolved.resolvedPath
          ? h('div', { style: sx(S.muted, { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', wordBreak: 'break-all' }) }, doc.resolved.resolvedPath)
          : null,
        doc.resolved && doc.resolved.reason
          ? h('div', { style: sx(S.muted, { marginTop: 4 }) }, '\u539f\u56e0\uff1a' + doc.resolved.reason)
          : null,
        doc.message ? h('div', { style: sx(S.muted, { marginTop: 4 }) }, doc.message) : null,
        doc.error
          ? h('div', { style: sx(S.muted, { marginTop: 4, color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, doc.error)
          : null,
      )
    }

    /** One page-number box: edits locally, commits on Enter or blur. */
    function PageBox(props) {
      const page = props.page
      const pages = props.pages
      const onJump = props.onJump
      const [draft, setDraft] = React.useState(String(page))
      React.useEffect(() => { setDraft(String(page)) }, [page])
      const commit = () => {
        const value = Number.parseInt(draft, 10)
        if (Number.isFinite(value)) onJump(clamp(value, 1, pages))
        else setDraft(String(page))
      }
      return h('input', {
        style: S.pageInput,
        value: draft,
        inputMode: 'numeric',
        title: '\u5f53\u524d\u9875 / \u603b\u9875\u6570',
        onChange: (event) => setDraft(event.target.value.replace(/[^0-9]/g, '')),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter') { commit(); event.currentTarget.blur() }
          else if (event.key === 'Escape') { setDraft(String(page)); event.currentTarget.blur() }
        },
      })
    }

    /** Report the body's prop shape once, so a contract mismatch is diagnosable. */
    const SHAPE_REPORTED = { done: false }
    function reportShapeOnce(props) {
      if (SHAPE_REPORTED.done) return
      SHAPE_REPORTED.done = true
      try {
        const shape = {
          keys: props ? Object.keys(props).slice(0, 40) : null,
          hooks: props && props.hooks ? Object.keys(props.hooks) : null,
          sessionId: typeof (props && props.sessionId),
          tabKeys: props && props.tab ? Object.keys(props.tab) : null,
        }
        report('props-shape', new Error(JSON.stringify(shape)))
      } catch (error) {
        report('props-shape', error)
      }
    }

    /**
     * Resolve the tab's content address across the shapes a body may receive.
     *
     * The documented path is `props.hooks.tabInfo().tab.navigation.address`; the
     * alternatives are cheap insurance against a different injection shape, and
     * the first one that yields a string wins (a stable choice per mount).
     */
    function resolveTabAddress(props) {
      const hooks = props && props.hooks
      const readers = [hooks && hooks.tabInfo, props && props.useTabInfo, props && props.tabInfo]
      for (let index = 0; index < readers.length; index += 1) {
        const reader = readers[index]
        if (typeof reader !== 'function') continue
        try {
          const info = reader()
          const tab = info && info.tab
          const address = tab && ((tab.navigation && tab.navigation.address) || tab.contentId || tab.address)
          if (typeof address === 'string' && address !== '') return { address, info }
        } catch (error) {
          report('tab-info', error, 'reader#' + index)
        }
      }
      const direct = props && ((props.tab && (props.tab.contentId || props.tab.address)) || props.contentId)
      if (typeof direct === 'string' && direct !== '') return { address: direct, info: undefined }
      return { address: '', info: undefined }
    }

    /** Shared empty map: returning a fresh `{}` each render would retrigger effects. */
    const EMPTY_BLOCKS = {}

    /** Load the block lists for a page window (used by the translation column). */
    function useBlocksByPage(source, from, to, enabled) {
      const [state, setState] = React.useState({ key: '', map: {} })
      const key = source === undefined ? '' : `${source.kind}:${source.docId}:${from}-${to}`
      React.useEffect(() => {
        if (!enabled || source === undefined) return undefined
        let cancelled = false
        const pages = []
        for (let page = from; page <= to; page += 1) pages.push(page)
        void (async () => {
          const map = {}
          await Promise.all(pages.map(async (page) => {
            let model = MODEL_CACHE.get(`${source.kind}:${source.docId}:${page}`)
            if (model === undefined) {
              try {
                model = await loadPageModel(source, page)
              } catch {
                return
              }
            }
            const blocks = []
            for (const block of model.blocks || []) {
              const text = String(block.textNorm || block.text || '').trim()
              if (text.length < 2) continue
              if (/^[\d\s.,;:()\-–—_/|]+$/.test(text)) continue
              blocks.push({
                id: block.id,
                text: text,
                page: page,
                section: block.section,
                kind: block.kind,
                rect: block.rect,
                fontSize: block.fontSize,
              })
            }
            map[page] = blocks
          }))
          if (!cancelled) setState({ key: key, map: map })
        })()
        return () => { cancelled = true }
      }, [source, from, to, enabled, key])
      return state.key === key ? state.map : EMPTY_BLOCKS
    }

    /**
     * Fetch cached block translations for a page window and ask the Host to
     * translate what is missing. Polls while a job runs.
     *
     * Two Host paths exist: a document it modelled can translate a page range
     * itself; a document it never parsed (browser renderer) sends its blocks with
     * the request instead.
     */
    function useTranslations(address, source, blocksByPage, lang, from, to, enabled, revision) {
      const [state, setState] = React.useState({ translations: {}, missing: [], status: { state: 'idle' } })
      const rangeKey = `${from}-${to}`
      const browser = source !== undefined && source.kind === 'browser'
      React.useEffect(() => {
        if (!enabled || !address) return undefined
        let cancelled = false
        let timer
        let started = false
        const collectBlocks = () => {
          const blocks = []
          for (let page = from; page <= to; page += 1) {
            for (const block of blocksByPage[page] || []) blocks.push({ id: block.id, text: block.text })
          }
          return blocks
        }
        const load = async () => {
          try {
            if (!browser) {
              const reply = await api.get('/api/translate/blocks', { address: address, lang: lang, from: from, to: to })
              if (cancelled || !reply.ok) return
              setState({
                translations: reply.translations || {},
                missing: reply.missing || [],
                status: reply.status || { state: 'idle' },
              })
              const status = reply.status || { state: 'idle' }
              const hasMissing = (reply.missing || []).length > 0
              // One start attempt per range: a failing model must not turn into a
              // start/retry loop. A running job is simply polled.
              if (hasMissing && status.state !== 'running' && !started) {
                started = true
                await api.postJson('/api/translate/start', { address: address, from: from, to: to, lang: lang }).catch(() => undefined)
                if (!cancelled) timer = setTimeout(load, 600)
                return
              }
              if (status.state === 'running') timer = setTimeout(load, 900)
              return
            }
            const blocks = collectBlocks()
            if (blocks.length === 0) return
            const reply = await api.postJson('/api/lite/translate', { address: address, blocks: blocks, lang: lang })
            if (cancelled) return
            if (!reply.ok) {
              setState({ translations: {}, missing: [], status: { state: 'failed', error: reply.code } })
              return
            }
            const missing = []
            for (const block of blocks) if (reply.translations[block.id] === undefined) missing.push(block.id)
            setState({
              translations: reply.translations || {},
              missing: missing,
              status: missing.length === 0 ? { state: 'done' } : { state: 'partial', failed: missing.length },
            })
          } catch (error) {
            if (!cancelled) report('translate', error, rangeKey)
          }
        }
        load()
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [address, lang, from, to, enabled, rangeKey, browser, blocksByPage, revision])
      return state
    }

    /**
     * Lay translated blocks out the way the original page does.
     *
     * The page keeps the original geometry: each block keeps its own left edge
     * and width (so indents and centred headings survive), the gap between two
     * blocks is the gap the original had, and the browser measures the real
     * height of the Chinese text. Estimating heights from the English length
     * over-reserves space and leaves the huge gaps this used to show.
     */
    function TranslationPage(props) {
      const page = props.page
      const size = props.size || [612, 792]
      const sheetWidth = props.sheetWidth
      const blocks = props.blocks || []
      const translations = props.translations
      const textScale = props.textScale
      const onJump = props.onJump
      const bodySize = props.bodySize || 10.5
      const naturalHeight = Math.round(sheetWidth * (size[1] / size[0]))
      const scale = sheetWidth / Math.max(1, size[0])
      if (page === 1 && !LAYOUT_REPORTED.done) {
        LAYOUT_REPORTED.done = true
        try {
          const first = rows[0]
          report('translate-layout', new Error(JSON.stringify({
            sheetWidth: sheetWidth,
            pageSize: size,
            scale: Math.round(scale * 1000) / 1000,
            blocks: rows.length,
            bodySize: bodySize,
            textScale: textScale,
            firstFontSize: first ? Math.round(first.fontSize * 10) / 10 : null,
            firstRect: first ? first.block.rect : null,
            firstGap: first ? first.gap : null,
          })))
        } catch {
          // Diagnostics must never break layout.
        }
      }

      let previousBottom = null
      const rows = []
      for (const block of blocks) {
        const rect = block.rect || [0, 0, 1, 1]
        const left = Math.round(rect[0] * sheetWidth)
        const originalWidth = Math.round((rect[2] - rect[0]) * sheetWidth)
        const width = Math.max(56, Math.min(sheetWidth - left - 4, Math.max(originalWidth, sheetWidth * 0.3)))
        const top = rect[1] * naturalHeight
        const bottom = rect[3] * naturalHeight
        const gap = previousBottom === null ? Math.round(top) : Math.round(Math.max(1, top - previousBottom))
        previousBottom = bottom
        const heading = block.kind === 'heading'
        // Strictly the source's own size ratio: a floor here made the translated
        // page read 2.3x larger than the page it sits next to, which is exactly
        // the "format does not match" complaint. Readability is the explicit
        // `A+` control, not a silent scale change.
        const fontSize = Math.max(2, (block.fontSize || bodySize) * scale) * textScale
        rows.push({ block: block, left: left, width: width, gap: gap, fontSize: fontSize, bold: heading })
      }

      return h('div', {
        'data-trans-page': page,
        style: sx(S.sheet, {
          width: sheetWidth + 'px',
          minHeight: naturalHeight + 'px',
          height: 'auto',
          overflow: 'visible',
          padding: '0 0 18px',
          color: '#111',
          display: 'flex',
          flexDirection: 'column',
        }),
      },
        h('div', {
          style: sx(S.muted, { position: 'absolute', right: 8, top: 4, color: '#9aa', fontSize: 10 }),
        }, String(page)),
        rows.map((row) => {
          const text = translations[row.block.id]
          return h('div', {
            key: row.block.id,
            'data-trans-block': row.block.id,
            style: {
              marginLeft: row.left + 'px',
              marginTop: row.gap + 'px',
              width: row.width + 'px',
              fontSize: row.fontSize + 'px',
              lineHeight: 1.5,
              fontWeight: row.bold ? 600 : 400,
              color: text === undefined ? '#b9bec6' : '#111',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              cursor: 'pointer',
            },
            onClick: () => onJump(row.block.page, row.block.id),
            title: `p.${row.block.page}${row.block.section ? ' \u00b7 ' + row.block.section : ''}`,
          }, text === undefined ? '\u5f85\u7ffb\u8bd1\u2026' : text)
        }),
      )
    }

    /**
     * The translated column: the same page sheets as the reading column, filled
     * with the translated blocks at their original positions.
     */
    function TranslationColumn(props) {
      const pageSizes = props.pageSizes
      const sheetWidth = props.sheetWidth
      const blocksByPage = props.blocksByPage
      const translations = props.translations
      const onJump = props.onJump
      const scrollerRef = props.scrollerRef
      const onScroll = props.onScroll
      const textScale = props.textScale
      const bodySize = props.bodySize
      const firstSize = pageSizes[0] || [612, 792]
      const approxBodyPx = (bodySize || 10.5) * (sheetWidth / Math.max(1, firstSize[0])) * textScale

      return h('div', {
        ref: scrollerRef,
        style: sx(S.scroller, {
          flex: '1 1 0',
          borderLeft: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
          background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))',
        }),
        onScroll: onScroll,
      },
        approxBodyPx < 7.5
          ? h('div', {
            style: {
              position: 'sticky', top: 0, zIndex: 5, padding: '4px 8px', fontSize: 11, lineHeight: '16px',
              background: 'var(--dsw-alias-state-warn-primary, #8a6d00)', color: '#fff',
            },
          }, `\u5f53\u524d\u5bbd\u5ea6\u4e0b\u539f\u6587\u5b57\u53f7\u7ea6 ${approxBodyPx.toFixed(1)}px\uff1a\u7528 A+ \u653e\u5927\u8bd1\u6587\uff08\u4f1a\u504f\u79bb\u539f\u7248\u5f0f\uff09\uff0c\u6216\u5c06\u4fa7\u680f\u62d6\u5bbd / \u9762\u677f\u5168\u5c4f\u540e\u4e24\u680f\u540c\u6b65\u53d8\u5927\u3002`)
          : null,
        h('div', { style: { padding: `${COLUMN_INSET}px 0 24px` } },
          pageSizes.map((size, index) => h('div', {
            key: index,
            style: { marginBottom: PAGE_GAP + 'px' },
          }, h(TranslationPage, {
            page: index + 1,
            size: size,
            sheetWidth: sheetWidth,
            blocks: blocksByPage[index + 1] || [],
            translations: translations,
            textScale: textScale,
            bodySize: bodySize,
            onJump: onJump,
          }))),
        ),
      )
    }

    /** Floating actions for the current text selection. */
    function SelectionBar(props) {
      const selection = props.selection
      const result = props.result
      const onTranslate = props.onTranslate
      const onCopy = props.onCopy
      const onClose = props.onClose
      const [palette, setPalette] = React.useState(false)
      return h('div', {
        style: {
          position: 'absolute',
          left: Math.max(4, Math.min(props.left, props.maxLeft)) + 'px',
          top: Math.max(4, props.top) + 'px',
          zIndex: 30,
          width: 340,
          maxWidth: 'calc(100% - 16px)',
          maxHeight: '70vh',
          overflow: 'auto',
          background: 'var(--dsw-alias-bg-overlay, Canvas)',
          color: 'var(--dsw-alias-label-primary, CanvasText)',
          border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
          borderRadius: 8,
          boxShadow: '0 6px 24px rgba(0,0,0,.28)',
          fontSize: 12,
          lineHeight: '18px',
        },
        onMouseDown: (event) => event.preventDefault(),
      },
        h('div', { style: { display: 'flex', gap: 4, padding: '6px 8px', alignItems: 'center' } },
          h(Btn, { onClick: onTranslate, title: '\u91cd\u65b0\u7ffb\u8bd1\u9009\u4e2d\u6587\u672c' },
            result.status === 'ready' ? '\u91cd\u8bd1' : '\u7ffb\u8bd1'),
          h(Btn, { onClick: onCopy, title: '\u590d\u5236\u9009\u4e2d\u6587\u672c' }, '\u590d\u5236'),
          h(Btn, { onClick: () => setPalette(value => !value), active: palette, title: '\u9ad8\u4eae\u6807\u6ce8' }, '\u9ad8\u4eae'),
          h(Btn, { onClick: props.onExplain, title: '\u8ba9 AI \u89e3\u91ca\u8fd9\u6bb5\u6761\u6b3e\uff08\u4e49\u52a1\u5f3a\u5ea6 / \u4e3b\u4f53 / \u6761\u4ef6 / \u4ea4\u53c9\u5f15\u7528\uff09' }, '\u89e3\u91ca'),
          h('div', { style: S.spacer }),
          h(Btn, { onClick: onClose, title: '\u5173\u95ed' }, '\u2715'),
        ),
        palette
          ? h('div', {
            style: {
              display: 'flex', gap: 8, padding: '2px 8px 8px', alignItems: 'center',
              borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.16))',
            },
          },
            Object.keys(HIGHLIGHT_COLORS).map((color) => h('button', {
              key: color,
              type: 'button',
              title: color,
              onClick: () => { props.onHighlight(color); setPalette(false) },
              style: {
                width: 22, height: 22, borderRadius: 4, cursor: 'pointer',
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.4))',
                background: HIGHLIGHT_COLORS[color].fill,
              },
            })),
          )
          : null,
        result.status === 'loading'
          ? h('div', { style: { padding: '8px' } }, '\u7ffb\u8bd1\u4e2d\u2026')
          : null,
        result.status === 'ready'
          ? h('div', { style: { padding: '8px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap' } }, result.text)
          : null,
        result.status === 'error'
          ? h('div', { style: { padding: '8px', color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, result.message)
          : null,
      )
    }

    /** Highlight colours; the fill is translucent so the page stays readable. */
    const HIGHLIGHT_COLORS = {
      yellow: { fill: 'rgba(246,196,69,.38)', hover: 'rgba(246,196,69,.62)', line: 'rgba(214,160,20,.85)' },
      green: { fill: 'rgba(110,200,130,.32)', hover: 'rgba(110,200,130,.56)', line: 'rgba(40,150,80,.85)' },
      blue: { fill: 'rgba(90,150,230,.30)', hover: 'rgba(90,150,230,.54)', line: 'rgba(50,110,200,.85)' },
      pink: { fill: 'rgba(240,140,180,.32)', hover: 'rgba(240,140,180,.56)', line: 'rgba(200,80,130,.85)' },
      purple: { fill: 'rgba(170,140,230,.30)', hover: 'rgba(170,140,230,.54)', line: 'rgba(120,90,200,.85)' },
    }

    /** Load the document's annotations, with a reload handle for mutations. */
    function useAnnotations(address, source, enabled) {
      const [state, setState] = React.useState({ items: [], loaded: false })
      const [nonce, setNonce] = React.useState(0)
      const browser = source !== undefined && source.kind === 'browser'
      React.useEffect(() => {
        if (!enabled || !address) return undefined
        let cancelled = false
        void (async () => {
          try {
            // The browser renderer has no Host page model, so it reads the stored
            // selectors and verifies them itself.
            const reply = browser
              ? await api.get('/api/lite/annotations', { address: address })
              : await api.get('/api/annotations', { address: address })
            if (cancelled || !reply.ok) return
            setState({ items: reply.items || [], loaded: true })
          } catch (error) {
            report('annotations', error)
          }
        })()
        return () => { cancelled = true }
      }, [address, enabled, nonce, browser])
      return { items: state.items, loaded: state.loaded, reload: () => setNonce(value => value + 1) }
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

    /**
     * Rects of a word range, one per visual line, never overlapping.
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

    /** Structured protocol explanation: force, subject, conditions, refs, ambiguity. */
    function ExplainCard(props) {
      const state = props.state
      const onJump = props.onJump
      if (state.status === 'idle') {
        return h('div', { style: S.muted }, '\u9009\u4e2d\u4e00\u6bb5\u6761\u6b3e\uff0c\u70b9\u300c\u89e3\u91ca\u300d\u5373\u53ef\u3002')
      }
      if (state.status === 'loading') {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: S.muted }, state.streamText ? '\u6b63\u5728\u5206\u6790\u2026' : '\u6b63\u5728\u8bfb\u53d6\u6761\u6b3e\u2026'),
          state.streamText
            ? h('div', { style: { fontSize: 13, lineHeight: '20px', whiteSpace: 'pre-wrap' } }, state.streamText)
            : h('div', { style: S.bar }, h('div', { style: sx(S.barFill, { width: '45%' }) })),
        )
      }
      if (state.status === 'error') {
        return h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: 4, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, '\u89e3\u91ca\u5931\u8d25'),
          h('div', { style: S.muted }, state.message || ''),
        )
      }
      const data = state.data
      const chip = (label, value) => h('span', {
        style: sx(S.badge, { marginRight: 4, marginBottom: 4, display: 'inline-block' }),
      }, label + (value ? '\uff1a' + value : ''))
      const section = (title, children) => h('div', { style: { marginTop: 8 } },
        h('div', { style: sx(S.muted, { fontWeight: 600, marginBottom: 2 }) }, title),
        children,
      )
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12, lineHeight: '18px' } },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600 } }, data.section ? data.section : 'p.' + data.page),
          h('span', { style: S.muted }, 'p.' + data.page),
          h('div', { style: S.spacer }),
          h('button', {
            type: 'button',
            onClick: props.onRerun,
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11, opacity: 0.7 },
            title: '\u91cd\u65b0\u5206\u6790',
          }, '\u21bb'),
        ),
        h('div', { style: { fontSize: 13, lineHeight: '20px', marginTop: 2 } }, data.plain || ''),
        h('div', { style: { marginTop: 6 } },
          chip('\u6761\u6b3e\u7c7b\u578b', data.clauseType),
          data.obligation && data.obligation.verb ? chip('\u5f3a\u5ea6', data.obligation.verb) : null,
          data.obligation && data.obligation.strength ? chip(data.obligation.strength) : null,
          data.obligation && data.obligation.subject ? chip('\u4e3b\u4f53', data.obligation.subject) : null,
        ),
        (data.conditions || []).length > 0
          ? section('\u524d\u7f6e\u6761\u4ef6', h('ul', { style: { margin: 0, paddingLeft: 16 } },
            data.conditions.map((item, index) => h('li', { key: index }, item))))
          : null,
        (data.crossRefs || []).length > 0
          ? section('\u4ea4\u53c9\u5f15\u7528', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            data.crossRefs.map((ref, index) => h('div', { key: index, style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
              ref.page !== null && ref.page !== undefined
                ? h('button', {
                  type: 'button',
                  onClick: () => onJump(ref.page),
                  style: {
                    border: 'none', background: 'transparent', color: 'var(--dsw-alias-brand-primary, #4078c8)',
                    cursor: 'pointer', padding: 0, fontSize: 12, textDecoration: 'underline',
                  },
                  title: '\u8df3\u5230 p.' + ref.page,
                }, ref.ref)
                : h('span', { style: S.muted }, ref.ref + '\uff08\u672a\u627e\u5230\uff09'),
              ref.why ? h('span', { style: sx(S.muted, { flex: '1 1 auto' }) }, ref.why) : null,
            ))))
          : null,
        (data.terms || []).length > 0
          ? section('\u672f\u8bed', h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
            data.terms.map((term, index) => h('span', { key: index, style: S.badge }, `${term.en} = ${term.zh}`))))
          : null,
        (data.ambiguities || []).length > 0
          ? section('\u6b67\u4e49 / \u6613\u8bfb\u9519', h('ul', { style: { margin: 0, paddingLeft: 16 } },
            data.ambiguities.map((item, index) => h('li', { key: index }, item))))
          : null,
        (data.next || []).length > 0
          ? section('\u5efa\u8bae\u4e0b\u4e00\u6b65', h('ul', { style: { margin: 0, paddingLeft: 16 } },
            data.next.map((item, index) => h('li', { key: index }, item))))
          : null,
        h('div', { style: sx(S.muted, { marginTop: 8, fontSize: 10 }) }, data.model || ''),
      )
    }

    /** Sidebar navigation captured from the plugin context, for "open this document". */
    let SIDEBAR = null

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

    /**
     * Knowledge-base panel: the current document's KB, plus all KBs on this
     * machine so they can be opened or removed.
     */
    function KbPanel(props) {
      const address = props.address
      const onOpenPath = props.onOpenPath
      const [status, setStatus] = React.useState({ status: 'loading' })
      const [list, setList] = React.useState({ items: [], root: '' })
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      const reload = React.useCallback(async () => {
        try {
          const [nextStatus, nextList] = await Promise.all([
            address ? api.get('/api/kb/status', { address: address }) : Promise.resolve({ status: 'absent' }),
            api.get('/api/kb/list'),
          ])
          setStatus(nextStatus)
          setList({ items: nextList.items || [], root: nextList.root || '' })
        } catch (caught) {
          report('kb-panel', caught)
          setError(String(caught && caught.message ? caught.message : caught))
        }
      }, [address])

      React.useEffect(() => {
        let cancelled = false
        let timer
        const tick = async () => {
          if (cancelled) return
          await reload()
          if (cancelled) return
          setStatus((current) => {
            if (current.status === 'building') timer = setTimeout(tick, 1200)
            return current
          })
        }
        void tick()
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [reload])

      const build = async (force) => {
        if (!address) return
        setBusy(true)
        setError('')
        try {
          const reply = await api.postJson('/api/kb/build', { address: address, force: Boolean(force) })
          if (!reply.ok) setError(reply.message || reply.code || '\u5efa\u5e93\u5931\u8d25')
          setStatus({ status: 'building', progress: {} })
          await reload()
        } catch (caught) {
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setBusy(false)
        }
      }

      const remove = async (kbId) => {
        try {
          await api.postJson('/api/kb/remove', { kbId: kbId })
          await reload()
        } catch (caught) {
          report('kb-remove', caught)
        }
      }

      const chip = (label, value) => h('span', {
        style: sx(S.badge, { marginRight: 4, marginBottom: 4, display: 'inline-block' }),
      }, label + (value ? '\uff1a' + value : ''))

      const current = status.status
      let body = null
      if (current === 'loading') body = h('div', { style: S.muted }, '\u8bfb\u53d6\u77e5\u8bc6\u5e93\u72b6\u6001\u2026')
      else if (current === 'building') {
        const progress = status.progress || {}
        body = h('div', null,
          h('div', { style: S.muted }, `\u6b63\u5728\u5efa\u5e93\uff1a${progress.stage || 'building'}`),
          h('div', { style: S.bar }, h('div', { style: sx(S.barFill, { width: '60%' }) })),
        )
      } else if (current === 'ready') {
        const stats = status.stats || {}
        body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
            h('span', { style: { fontWeight: 600 } }, '\u5df2\u5efa\u5e93'),
            h('span', { style: S.muted }, status.kbId),
            status.fresh === false
              ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-state-warn-primary, #8a6d00)' } }, '\u6587\u6863\u5df2\u53d8\u5316\uff0c\u5efa\u8bae\u91cd\u5efa')
              : null,
          ),
          h('div', null,
            chip('\u7ae0\u8282', String(stats.sections || 0)),
            chip('\u6761\u6b3e\u6bb5\u843d', String(stats.clauses || 0)),
            chip('\u56fe', String(stats.figures || 0)),
            chip('\u8868', String(stats.tables || 0)),
            chip('\u672f\u8bed', String(stats.glossary || 0)),
          ),
          status.profile
            ? h('div', { style: { fontSize: 11, lineHeight: '17px' } },
              h('div', { style: S.muted }, '\u8bc6\u522b\u5230\u7684\u6587\u6863\u7ea6\u5b9a'),
              h('div', null, '\u6761\u6b3e\u53f7\uff1a' + ((status.profile.clauseIds || []).join(', ') || '\u672a\u8bc6\u522b')),
              h('div', null, '\u4e49\u52a1\u8bcd\uff1a' + ((status.profile.normativeWords || []).join(', ') || '\u672a\u8bc6\u522b')),
              h('div', null, '\u56fe\u6ce8\uff1a' + (status.profile.figureCaption || '\u672a\u8bc6\u522b') + ' \u00b7 \u8868\u6ce8\uff1a' + (status.profile.tableCaption || '\u672a\u8bc6\u522b')),
              h('div', null, '\u672f\u8bed\u7ae0\uff1a' + (status.profile.glossary || '\u672a\u8bc6\u522b')),
            )
            : null,
          h('div', { style: { display: 'flex', gap: 4 } },
            h(Btn, { onClick: () => { void build(true) }, disabled: busy }, '\u91cd\u5efa'),
          ),
        )
      } else {
        body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: S.muted },
            current === 'failed'
              ? '\u4e0a\u6b21\u5efa\u5e93\u5931\u8d25' + (status.error ? '\uff1a' + status.error : '')
              : '\u8fd9\u4e2a\u6587\u6863\u8fd8\u6ca1\u6709\u77e5\u8bc6\u5e93'),
          h('div', { style: { display: 'flex', gap: 4 } },
            h(Btn, { onClick: () => { void build(false) }, disabled: busy || !address }, busy ? '\u5efa\u5e93\u4e2d\u2026' : '\u4e3a\u5f53\u524d\u6587\u6863\u5efa\u5e93'),
          ),
          h('div', { style: S.muted }, '\u5efa\u5e93\u4f1a\u81ea\u52a8\u8bc6\u522b\u8fd9\u4efd\u6807\u51c6\u7684\u6761\u6b3e\u53f7\u3001\u56fe\u8868\u6807\u6ce8\u3001\u4e49\u52a1\u8bcd\u4e0e\u672f\u8bed\u7ae0\uff0c\u4e0d\u9650\u5b9a\u4e8e\u67d0\u4e00\u4e2a\u6807\u51c6\u3002'),
        )
      }

      const listRows = (list.items || []).map((item) => h('div', {
        key: item.kbId,
        style: {
          border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))',
          borderRadius: 6,
          padding: '4px 6px',
          marginBottom: 6,
        },
      },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
          h('span', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || item.kbId),
          h('div', { style: S.spacer }),
          h('button', {
            type: 'button',
            title: '\u5728\u9605\u8bfb\u5668\u4e2d\u6253\u5f00\u6e90\u6587\u6863',
            onClick: () => onOpenPath(item.sourcePath),
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 },
          }, '\u6253\u5f00'),
          h('button', {
            type: 'button',
            title: '\u5220\u9664\u77e5\u8bc6\u5e93',
            onClick: () => { void remove(item.kbId) },
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 },
          }, '\u2715'),
        ),
        h('div', { style: sx(S.muted, { fontSize: 11, wordBreak: 'break-all' }) }, item.sourcePath || ''),
        h('div', { style: sx(S.muted, { fontSize: 11 }) },
          `${item.pages || '?'} pages \u00b7 ${item.stats ? item.stats.clauses : '?'} clauses`
          + (item.available ? '' : ' \u00b7 \u76ee\u5f55\u7f3a\u5931')
          + (item.sourceExists ? '' : ' \u00b7 \u6e90\u6587\u4ef6\u4e0d\u5b58\u5728')),
      ))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', null,
          h('div', { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, '\u5f53\u524d\u6587\u6863'),
          body,
        ),
        error ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, error) : null,
        h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))', paddingTop: 6 } },
          h('div', { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, `\u5168\u90e8\u77e5\u8bc6\u5e93\uff08${(list.items || []).length}\uff09`),
          listRows.length > 0 ? listRows : h('div', { style: S.muted }, '\u8fd8\u6ca1\u6709\u4efb\u4f55\u77e5\u8bc6\u5e93\u3002'),
          list.root ? h('div', { style: sx(S.muted, { fontSize: 10, marginTop: 4, wordBreak: 'break-all' }) }, list.root) : null,
        ),
      )
    }

    /**
     * Terminology base panel: review and fix how this document's terms are
     * rendered in Chinese.
     *
     * Confirmed terms are enforced during translation, so one edit here makes
     * every page agree — that is the whole point of the panel. Rows seeded from
     * the knowledge base arrive as candidates with an empty translation.
     */
    function TermsPanel(props) {
      const address = props.address
      const onApplied = props.onApplied
      const [state, setState] = React.useState({ status: 'loading', entries: [], stats: undefined })
      const [query, setQuery] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState('')
      const [draft, setDraft] = React.useState({})
      const [onlyPending, setOnlyPending] = React.useState(true)
      const [importing, setImporting] = React.useState(false)
      const [importText, setImportText] = React.useState('')

      const apply = React.useCallback((reply) => {
        if (reply === undefined || reply.ok !== true) {
          setState({ status: 'error', entries: [], stats: undefined, message: reply && (reply.message || reply.code) })
          return
        }
        // Responses that do not carry a term list (export, or an error after a
        // successful request) must not wipe the rows already on screen.
        setState((previous) => ({
          status: 'ready',
          entries: Array.isArray(reply.entries) ? reply.entries : previous.entries,
          stats: reply.stats === undefined ? previous.stats : reply.stats,
        }))
        setDraft({})
      }, [])

      const reload = React.useCallback(async () => {
        try {
          const reply = await api.get('/api/terms', { address: address })
          apply(reply)
        } catch (error) {
          report('terms', error)
          setState({ status: 'error', entries: [], stats: undefined, message: String(error && error.message ? error.message : error) })
        }
      }, [address, apply])

      React.useEffect(() => {
        if (!address) {
          setState({ status: 'no-address', entries: [], stats: undefined })
          return
        }
        void reload()
      }, [address, reload])

      const post = async (body, busyLabel) => {
        setBusy(busyLabel)
        setMessage('')
        try {
          const reply = await api.postJson('/api/terms', Object.assign({ address: address }, body))
          apply(reply)
          if (reply && reply.ok === false) setMessage(reply.message || reply.code || '\u64cd\u4f5c\u5931\u8d25')
          else if (body.action === 'generate') setMessage(`\u751f\u6210 ${reply.proposed || 0} \u6761\u5019\u9009\u8bd1\u540d`)
          else if (body.action === 'import') setMessage(`\u5bfc\u5165 ${reply.imported || 0} \u6761`)
          return reply
        } catch (error) {
          report('terms-post', error)
          setMessage(String(error && error.message ? error.message : error))
          return undefined
        } finally {
          setBusy('')
        }
      }

      /** Persist one row, and tell the reader because translation keys changed. */
      const saveRow = async (entry, patch) => {
        const next = Object.assign({}, entry, patch)
        if (next.zh !== undefined) next.zh = String(next.zh).trim()
        const reply = await post({ action: 'merge', entries: [next] }, 'save')
        if (reply && reply.ok) onApplied()
      }

      /**
       * Generate Chinese for every pending term, not just one batch.
       *
       * A standards glossary runs to hundreds of entries, so making the user click
       * once per 60 was the wrong interface. This loops until nothing is pending,
       * showing progress, and stops on a stalled round so a failing model cannot
       * spin forever.
       */
      const generateAll = async () => {
        setBusy('generate')
        setMessage('')
        try {
          let previousPending
          for (let round = 0; round < 40; round += 1) {
            const reply = await api.postJson('/api/terms', { address: address, action: 'generate', limit: 60 })
            if (reply === undefined || reply.ok !== true) {
              setMessage((reply && (reply.message || reply.code)) || '\u751f\u6210\u5931\u8d25')
              return
            }
            apply(reply)
            const stats = reply.stats || {}
            const total = stats.total || 0
            const pending = stats.pending === undefined ? 0 : stats.pending
            setMessage(`\u5df2\u751f\u6210 ${total - pending} / ${total}`)
            if (pending === 0) {
              setMessage(`\u751f\u6210\u5b8c\u6210\uff1a${total} \u6761\u5168\u90e8\u6709\u4e2d\u6587\u5019\u9009`)
              return
            }
            // A round that produced nothing means the model is refusing or the
            // prompt is too large; stop rather than loop.
            if ((reply.proposed || 0) === 0 || pending === previousPending) {
              setMessage(`\u751f\u6210\u505c\u6b62\uff1a\u8fd8\u5269 ${pending} \u6761\u672a\u751f\u6210\uff0c\u53ef\u91cd\u8bd5\u6216\u624b\u52a8\u586b\u5199`)
              return
            }
            previousPending = pending
          }
        } catch (error) {
          report('terms-generate', error)
          setMessage(String(error && error.message ? error.message : error))
        } finally {
          setBusy('')
        }
      }

      const entries = state.entries || []
      const needle = query.trim().toLowerCase()
      let visible = entries
      if (needle !== '') {
        visible = visible.filter(entry => entry.en.toLowerCase().includes(needle) || String(entry.zh || '').toLowerCase().includes(needle))
      }
      if (onlyPending) visible = visible.filter(entry => entry.status !== 'confirmed' || String(entry.zh || '').trim() === '')
      const stats = state.stats

      const header = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
          h(Btn, {
            title: '\u4e3a\u6240\u6709\u8fd8\u6ca1\u6709\u4e2d\u6587\u7684\u672f\u8bed\u751f\u6210\u5019\u9009\uff08\u81ea\u52a8\u5206\u6279\u76f4\u5230\u5168\u90e8\u5b8c\u6210\uff09',
            onClick: () => { void generateAll() },
            disabled: busy !== '' || (stats !== undefined && stats.pending === 0),
          }, busy === 'generate'
            ? '\u751f\u6210\u4e2d\u2026'
            : stats !== undefined && stats.pending > 0
              ? `\u751f\u6210\u5019\u9009\uff08${stats.pending}\uff09`
              : '\u751f\u6210\u5019\u9009'),
          h(Btn, {
            title: '\u628a\u672f\u8bed\u8868\u5199\u6210 TSV\uff08\u5b58\u5728\u6587\u6863\u65c1\u8fb9\uff09',
            onClick: async () => {
              const reply = await post({ action: 'export' }, 'export')
              if (reply === undefined) return
              setMessage(reply.file && reply.file.path
                ? `\u5df2\u5199\u5165 ${reply.file.path}\uff08${reply.file.entries} \u6761\uff09`
                : '\u672a\u80fd\u5199\u5165\u6587\u4ef6\uff0c\u8bf7\u68c0\u67e5\u76ee\u5f55\u6743\u9650')
            },
          }, '\u5bfc\u51fa'),
          h(Btn, {
            title: '\u7c98\u8d34 TSV \u5185\u5bb9\u5bfc\u5165\uff08en<TAB>zh \u6bcf\u884c\u4e00\u6761\uff09',
            onClick: () => {
              setImporting(value => !value)
              setImportText('')
            },
          }, '\u5bfc\u5165'),
        ),
        importing
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('textarea', {
              style: sx(S.input, { height: 90, fontFamily: 'monospace', fontSize: 11, resize: 'vertical' }),
              placeholder: 'Queue Pair\t\u961f\u5217\u5bf9\nCompletion Queue\t\u5b8c\u6210\u961f\u5217',
              value: importText,
              onChange: event => setImportText(event.target.value),
            }),
            h('div', { style: { display: 'flex', gap: 4 } },
              h(Btn, {
                onClick: async () => {
                  if (importText.trim() === '') return
                  await post({ action: 'import', text: importText }, 'import')
                  onApplied()
                  setImporting(false)
                  setImportText('')
                },
                disabled: busy !== '',
              }, '\u786e\u8ba4\u5bfc\u5165'),
              h(Btn, { onClick: () => setImporting(false) }, '\u53d6\u6d88'),
            ),
          )
          : null,
        stats
          ? h('div', { style: sx(S.muted, { fontSize: 11 }) },
            `\u5df2\u786e\u8ba4 ${stats.confirmed} \u00b7 \u5f85\u786e\u8ba4 ${stats.candidates} \u00b7 \u751f\u6548 ${stats.active}`
            + (stats.seededFromKb ? ' \u00b7 \u6765\u81ea\u77e5\u8bc6\u5e93' : ''))
          : null,
        h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
          h('input', {
            style: sx(S.input, { flex: '1 1 auto' }),
            placeholder: '\u68c0\u7d22\u672f\u8bed\u2026',
            value: query,
            onChange: event => setQuery(event.target.value),
          }),
          h(Btn, { active: onlyPending, onClick: () => setOnlyPending(value => !value) }, onlyPending ? '\u5f85\u786e\u8ba4' : '\u5168\u90e8'),
        ),
        message !== '' ? h('div', { style: sx(S.muted, { fontSize: 11 }) }, message) : null,
      )

      if (state.status === 'loading') return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, header, h('div', { style: S.muted }, '\u8bfb\u53d6\u672f\u8bed\u8868\u2026'))
      if (state.status === 'error') return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, header, h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, state.message || '\u8bfb\u53d6\u5931\u8d25'))

      const rows = visible.slice(0, 300).map((entry) => {
        const key = entry.en
        const pendingRow = entry.status !== 'confirmed' || String(entry.zh || '').trim() === ''
        const value = draft[key] === undefined ? (entry.zh || '') : draft[key]
        return h('div', {
          key: key,
          style: {
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
            padding: '3px 0',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          },
        },
          h('div', { style: { display: 'flex', gap: 4, alignItems: 'baseline' } },
            h('span', { style: { fontSize: 11, fontWeight: 600, wordBreak: 'break-word' } }, entry.en),
            h('div', { style: S.spacer }),
            entry.page ? h('span', { style: sx(S.muted, { fontSize: 10 }) }, 'p.' + entry.page) : null,
            h('span', {
              style: {
                fontSize: 10,
                color: pendingRow ? 'var(--dsw-alias-state-warn-primary, #8a6d00)' : 'var(--dsw-alias-state-success-primary, #2e7d32)',
              },
            }, pendingRow ? '\u5f85\u786e\u8ba4' : '\u5df2\u751f\u6548'),
          ),
          h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
            h('input', {
              style: sx(S.input, { flex: '1 1 auto', fontSize: 11 }),
              placeholder: '\u4e2d\u6587\u8bd1\u540d',
              value: value,
              onChange: event => setDraft(previous => Object.assign({}, previous, { [key]: event.target.value })),
              onKeyDown: (event) => {
                if (event.key === 'Enter') void saveRow(entry, { zh: value, status: 'confirmed' })
              },
            }),
            h(Btn, {
              title: '\u4fdd\u5b58\u5e76\u751f\u6548\uff08\u4e4b\u540e\u7684\u7ffb\u8bd1\u90fd\u7528\u8fd9\u4e2a\u8bd1\u540d\uff09',
              onClick: () => { void saveRow(entry, { zh: value, status: 'confirmed' }) },
              disabled: busy !== '' || String(value).trim() === '',
            }, '\u2713'),
            h(Btn, {
              title: '\u5220\u9664\u8fd9\u6761\u672f\u8bed',
              onClick: async () => {
                await post({ action: 'remove', en: key }, 'remove')
                onApplied()
              },
              disabled: busy !== '',
            }, '\u2715'),
          ),
        )
      })

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        header,
        rows.length > 0
          ? h('div', null, rows)
          : h('div', { style: S.muted },
            entries.length === 0
              ? '\u8fd9\u4e2a\u6587\u6863\u8fd8\u6ca1\u6709\u672f\u8bed\u8868\u3002\u5148\u5efa\u77e5\u8bc6\u5e93\uff08\u4f1a\u81ea\u52a8\u5e26\u5165\u8be5\u6587\u6863\u7684\u672f\u8bed\uff09\uff0c\u6216\u76f4\u63a5\u5bfc\u5165 TSV\u3002'
              : '\u6ca1\u6709\u7b26\u5408\u6761\u4ef6\u7684\u672f\u8bed\u3002'),
      )
    }

    /** The reading surface. */
    function ReaderContent(props) {
      // The body receives the framework's tab reader through injected props. If a
      // future DSH changes that contract, degrade to a message instead of a
      // blank panel.
      reportShapeOnce(props)
      const resolvedTab = resolveTabAddress(props)
      const address = resolvedTab.address
      const parsed = parseFileAddress(address)
      // `auto` prefers the Host model and falls back to pdf.js when the Host
      // cannot model the document; the two explicit modes let the user force it.
      const [renderer, setRenderer] = React.useState('auto')
      const doc = useDoc(address, renderer)
      const source = doc.source
      const rendererKind = doc.renderer
      const [hostProbe, setHostProbe] = React.useState(undefined)
      React.useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const reply = await api.get('/api/probe')
            if (!cancelled) setHostProbe(reply)
          } catch (error) {
            if (!cancelled) setHostProbe({ python: false, detail: String(error && error.message ? error.message : error) })
          }
        })()
        return () => { cancelled = true }
      }, [])

      const scrollerRef = React.useRef(null)
      const paneRef = React.useRef(null)
      const [paneWidth, setPaneWidth] = React.useState(0)
      const [zoom, setZoom] = React.useState(1)
      const [fitWidth, setFitWidth] = React.useState(true)
      const [currentPage, setCurrentPage] = React.useState(1)
      const [sideView, setSideView] = React.useState('outline')
      const [sideOpen, setSideOpen] = React.useState(true)
      const [visible, setVisible] = React.useState(() => new Set([0, 1, 2]))
      const [bilingual, setBilingual] = React.useState(false)
      const [textScale, setTextScale] = React.useState(1)
      /** Bumped when the term base changes, so translations are re-fetched. */
      const [transRevision, setTransRevision] = React.useState(0)
      const [selection, setSelection] = React.useState(undefined)
      /** The live word range being dragged over; drawn as our own highlight bands. */
      const [highlight, setHighlight] = React.useState(undefined)
      const [selectionResult, setSelectionResult] = React.useState({ status: 'idle' })
      const [flash, setFlash] = React.useState(undefined)
      const rightRef = React.useRef(null)
      const syncing = React.useRef(false)
      const selectionAbort = React.useRef(null)

      // Track the reading column width. Measured on the NON-scrolling parent: a
      // scroller's own `clientWidth` changes when its scrollbar appears, which
      // changes the sheet width, which can add or remove the scrollbar again —
      // an oscillation that freezes the page. `scrollbar-gutter` plus measuring
      // the parent both break that loop.
      React.useEffect(() => {
        const node = paneRef.current
        if (node === null) return undefined
        if (typeof ResizeObserver === 'undefined') {
          setPaneWidth(node.clientWidth)
          return undefined
        }
        let frame = 0
        const apply = () => {
          frame = 0
          const width = node.clientWidth
          setPaneWidth(previous => (Math.abs(previous - width) < 2 ? previous : width))
        }
        const observer = new ResizeObserver(() => {
          if (frame !== 0) return
          frame = requestAnimationFrame(apply)
        })
        observer.observe(node)
        apply()
        return () => {
          if (frame !== 0) cancelAnimationFrame(frame)
          observer.disconnect()
        }
      }, [doc.status])

      const sheetWidth = React.useMemo(() => {
        const available = bilingual
          ? Math.max(160, Math.round(paneWidth * 0.49) - COLUMN_INSET * 2)
          : Math.max(120, paneWidth - COLUMN_INSET * 2)
        return Math.round(fitWidth ? available : available * zoom)
      }, [paneWidth, fitWidth, zoom, bilingual])

      const ready = doc.status === 'ready' && doc.pages > 0

      // Page geometry with a defensive fallback: a cache written by an older
      // build (or a truncated summary) must not crash the whole reader.
      const pageSizes = React.useMemo(() => {
        if (ready && Array.isArray(doc.pageSizes) && doc.pageSizes.length === doc.pages) return doc.pageSizes
        const count = ready ? doc.pages : 0
        const fallback = []
        for (let index = 0; index < count; index += 1) fallback.push([612, 792])
        return fallback
      }, [ready, doc.pageSizes, doc.pages])

      /** Height of one page under the current sheet width. */
      const pageHeight = React.useCallback((index) => {
        const size = pageSizes[index] || pageSizes[0] || [612, 792]
        return Math.round(sheetWidth * (size[1] / size[0])) + PAGE_GAP
      }, [pageSizes, sheetWidth])

      /** Scroll offset of one page number under the current sheet width. */
      const offsetOfPage = React.useCallback((page) => {
        let offset = 0
        for (let index = 0; index < Math.min(page - 1, pageSizes.length); index += 1) offset += pageHeight(index)
        return offset
      }, [pageSizes.length, pageHeight])

      const jumpToPage = React.useCallback((page) => {
        const node = scrollerRef.current
        if (node === null) return
        node.scrollTo({ top: offsetOfPage(page), behavior: 'smooth' })
        setCurrentPage(page)
      }, [offsetOfPage])

      /** Prefix offsets of every page in the left column, for anchor math. */
      const pageOffsets = React.useMemo(() => {
        const offsets = [0]
        for (let index = 0; index < pageSizes.length; index += 1) offsets.push(offsets[index] + pageHeight(index))
        return offsets
      }, [pageSizes.length, pageHeight])

      /** Which page, and how far into it, the reading column currently is. */
      const leftAnchor = React.useCallback((node) => {
        const top = node.scrollTop
        let low = 0
        let high = pageOffsets.length - 1
        let page = 0
        while (low <= high) {
          const mid = (low + high) >> 1
          if (pageOffsets[mid] <= top) { page = mid; low = mid + 1 } else high = mid - 1
        }
        const start = pageOffsets[page] || 0
        const end = pageOffsets[page + 1] || (start + 1)
        return { page: Math.min(page + 1, Math.max(1, pageSizes.length)), fraction: clamp((top - start) / Math.max(1, end - start), 0, 1) }
      }, [pageOffsets, pageSizes.length])

      /** Which page, and how far into it, the translation column currently is. */
      const rightAnchor = React.useCallback((node) => {
        const sections = node.querySelectorAll('[data-trans-page]')
        if (sections.length === 0) return undefined
        const top = node.scrollTop
        let low = 0
        let high = sections.length - 1
        let found = sections[0]
        while (low <= high) {
          const mid = (low + high) >> 1
          const element = sections[mid]
          if (element.offsetTop <= top + 8) { found = element; low = mid + 1 } else high = mid - 1
        }
        const height = Math.max(1, found.offsetHeight)
        return {
          page: Number(found.getAttribute('data-trans-page')),
          fraction: clamp((top - found.offsetTop) / height, 0, 1),
        }
      }, [])

      const transFrom = Math.max(1, currentPage - 1)
      const transTo = Math.min(doc.pages || 1, currentPage + 2)
      const blocksByPage = useBlocksByPage(source, transFrom, transTo, bilingual && ready)
      const translation = useTranslations(address, source, blocksByPage, 'zh', transFrom, transTo, bilingual && ready, transRevision)

      /** Keep the two columns anchored on the same page position. */
      const syncColumns = React.useCallback((source) => {
        if (!bilingual || syncing.current) return
        const left = scrollerRef.current
        const right = rightRef.current
        if (left === null || right === null) return
        syncing.current = true
        requestAnimationFrame(() => { syncing.current = false })
        if (source === 'left') {
          const anchor = leftAnchor(left)
          const sections = right.querySelectorAll('[data-trans-page]')
          const target = sections[anchor.page - 1]
          if (target !== undefined && target !== null) {
            right.scrollTop = target.offsetTop + anchor.fraction * target.offsetHeight
          }
        } else {
          const anchor = rightAnchor(right)
          if (anchor === undefined) return
          const start = pageOffsets[anchor.page - 1] || 0
          const end = pageOffsets[anchor.page] || start
          left.scrollTop = start + anchor.fraction * Math.max(1, end - start)
        }
      }, [bilingual, leftAnchor, rightAnchor, pageOffsets])

      /** Jump the reading column to one block and flash its rectangle. */
      const jumpToBlock = React.useCallback(async (page, blockId) => {
        jumpToPage(page)
        try {
          let model = MODEL_CACHE.get(`${source.kind}:${doc.docId}:${page}`)
          if (model === undefined) model = await loadPageModel(source, page)
          const block = (model.blocks || []).find(entry => entry.id === blockId)
          if (block !== undefined) {
            setFlash({ page: page, rect: block.rect, nonce: Date.now() })
            setTimeout(() => setFlash(undefined), 1800)
          }
        } catch {
          // A missing block still leaves the page jump in place.
        }
      }, [address, doc.docId, jumpToPage])

      /** Read the current selection into page-anchored text plus a screen anchor. */
      const requestTranslation = React.useCallback((text, force) => {
        if (!text) return
        if (!force) {
          const cached = SELECTION_CACHE.get(text)
          if (cached !== undefined) {
            setSelectionResult({ status: 'ready', text: cached, cached: true })
            return
          }
        }
        if (selectionAbort.current !== null) {
          try { selectionAbort.current.abort() } catch { /* already settled */ }
        }
        const controller = new AbortController()
        selectionAbort.current = controller
        setSelectionResult({ status: 'loading' })
        void (async () => {
          try {
            const reply = await api.postJson('/api/translate/text', { text: text, lang: 'zh', address: address }, controller.signal)
            if (controller.signal.aborted) return
            if (reply.ok) {
              SELECTION_CACHE.set(text, reply.text)
              setSelectionResult({ status: 'ready', text: reply.text, model: reply.model })
            } else {
              setSelectionResult({ status: 'error', message: reply.message || '\u7ffb\u8bd1\u5931\u8d25' })
            }
          } catch (error) {
            if (controller.signal.aborted) return
            setSelectionResult({ status: 'error', message: String(error && error.message ? error.message : error) })
          }
        })()
      }, [])

      /**
       * The word range the browser currently has selected.
       *
       * Kept separate from `captureSelection` because the highlight has to follow
       * the drag: the native selection decoration is suppressed (it would reveal
       * the invisible glyphs), so this is what keeps the drag visible at all.
       * @returns `{ page, fromWord, toWord }` or `undefined`.
       */
      const readSelectedRange = React.useCallback(() => {
        const node = scrollerRef.current
        if (node === null) return undefined
        if (typeof window === 'undefined') return undefined
        const sel = window.getSelection()
        if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) return undefined
        const range = sel.getRangeAt(0)
        const all = node.querySelectorAll('span[data-w]')
        let first
        let last
        for (let index = 0; index < all.length; index += 1) {
          const span = all[index]
          if (!range.intersectsNode(span)) continue
          if (first === undefined) first = span
          last = span
        }
        if (first === undefined || last === undefined) return undefined
        return {
          page: Number(first.getAttribute('data-page')),
          fromWord: Number(first.getAttribute('data-w')),
          toWord: Number(last.getAttribute('data-w')),
        }
      }, [])

      // Follow the drag with our own highlight (throttled to one frame).
      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        let frame
        const onChange = () => {
          if (frame !== undefined) return
          frame = requestAnimationFrame(() => {
            frame = undefined
            setHighlight(readSelectedRange())
          })
        }
        document.addEventListener('selectionchange', onChange)
        return () => {
          document.removeEventListener('selectionchange', onChange)
          if (frame !== undefined) cancelAnimationFrame(frame)
        }
      }, [readSelectedRange])

      const captureSelection = React.useCallback(() => {
        const node = scrollerRef.current
        const pane = paneRef.current
        if (node === null || pane === null) return
        const sel = window.getSelection()
        if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) {
          setSelection(undefined)
          setHighlight(undefined)
          return
        }
        const range = sel.getRangeAt(0)
        const spans = []
        const all = node.querySelectorAll('span[data-w]')
        for (let index = 0; index < all.length; index += 1) {
          const span = all[index]
          if (range.intersectsNode(span)) spans.push(span)
        }
        if (spans.length === 0) { setSelection(undefined); setHighlight(undefined); return }
        let text = ''
        let lastPage = ''
        for (const span of spans) {
          const page = span.getAttribute('data-page')
          if (lastPage !== '' && page !== lastPage) text += '\n'
          else if (text !== '') text += ' '
          text += span.textContent
          lastPage = page
        }
        text = text.trim()
        if (text === '') { setSelection(undefined); setHighlight(undefined); return }
        const rect = range.getBoundingClientRect()
        const paneRect = pane.getBoundingClientRect()
        const range0 = {
          page: Number(spans[0].getAttribute('data-page')),
          fromWord: Number(spans[0].getAttribute('data-w')),
          toWord: Number(spans[spans.length - 1].getAttribute('data-w')),
        }
        // The committed selection and the live highlight must agree: the popover
        // is positioned from one and the bands are drawn from the other.
        setHighlight(range0)
        setSelection({
          text: text,
          page: range0.page,
          fromWord: range0.fromWord,
          toWord: range0.toWord,
          left: rect.left - paneRect.left,
          top: rect.bottom - paneRect.top + 6,
          maxLeft: Math.max(8, paneRect.width - 352),
        })
        // Selection translates immediately: the popover opens with the answer
        // already on its way. Identical text is served from memory.
        requestTranslation(text, false)
      }, [requestTranslation])

      const translateSelection = React.useCallback(async () => {
        if (selection === undefined || !selection.text) return
        requestTranslation(selection.text, true)
      }, [selection, requestTranslation])

      const copySelection = React.useCallback(() => {
        if (selection === undefined) return
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) void navigator.clipboard.writeText(selection.text)
        } catch {
          // Clipboard permission failures are not worth a dialog.
        }
      }, [selection])

      // ---------------------------------------------------------- annotations
      const notes = useAnnotations(address, source, ready)
      // The browser renderer has no Host page model, so it uses the lite route.
      const annotationRoute = source !== undefined && source.kind === 'browser' ? '/api/lite/annotations' : '/api/annotations'
      const [editingNote, setEditingNote] = React.useState(undefined)

      /** Persist a highlight for the current selection. */
      const createHighlight = React.useCallback(async (color) => {
        if (selection === undefined) return
        const page = selection.page
        try {
          let model = MODEL_CACHE.get(`${source.kind}:${doc.docId}:${page}`)
          if (model === undefined) model = await loadPageModel(source, page)
          const words = model.words || []
          const from = clamp(Number(selection.fromWord) || 0, 0, Math.max(0, words.length - 1))
          const to = clamp(Number(selection.toWord) || from, from, Math.max(0, words.length - 1))
          const exact = words.slice(from, to + 1).map(word => word.t).join(' ')
          const prefix = words.slice(Math.max(0, from - 16), from).map(word => word.t).join(' ')
          const suffix = words.slice(to + 1, Math.min(words.length, to + 17)).map(word => word.t).join(' ')
          const reply = await api.postJson(annotationRoute, {
            address: address,
            action: 'create',
            docId: doc.docId,
            page: page,
            quote: { exact: exact, prefix: prefix, suffix: suffix },
            position: { startWord: from, endWord: to },
            rects: rangeRects(words, from, to),
            color: color,
            comment: '',
            author: 'user',
          })
          if (reply.ok) {
            notes.reload()
            setSelection(undefined)
            setSideView('notes')
            setSideOpen(true)
          }
        } catch (error) {
          report('highlight', error)
        }
      }, [selection, address, doc.docId, notes])

      /** Delete one annotation and refresh the list. */
      const deleteNote = React.useCallback(async (annotation) => {
        try {
          await api.postJson(annotationRoute, { address: address, action: 'delete', id: annotation.id })
          notes.reload()
        } catch (error) {
          report('annotation-delete', error)
        }
      }, [address, notes])

      /** Save an edited comment. */
      const saveNoteComment = React.useCallback(async (annotation, comment) => {
        try {
          await api.postJson(annotationRoute, { address: address, action: 'comment', id: annotation.id, comment: comment })
          notes.reload()
          setEditingNote(undefined)
        } catch (error) {
          report('annotation-comment', error)
        }
      }, [address, notes])

      /** Jump to an annotation's page and flash its first rectangle. */
      const focusAnnotation = React.useCallback((annotation) => {
        jumpToPage(annotation.page)
        const rect = (annotation.rects || [])[0]
        if (rect !== undefined) {
          setFlash({ page: annotation.page, rect: rect, nonce: Date.now() })
          setTimeout(() => setFlash(undefined), 1800)
        }
      }, [jumpToPage])

      // ------------------------------------------------------------ explanation
      const [explainState, setExplainState] = React.useState({ status: 'idle' })

      const runExplain = React.useCallback(async () => {
        if (selection === undefined || !selection.text) return
        setSideOpen(true)
        setSideView('explain')
        setExplainState({ status: 'loading', streamText: '' })
        try {
          let finished
          let failure
          const browserExplain = source !== undefined && source.kind === 'browser'
          if (browserExplain) {
            // The lite route answers in one JSON object: no Host page model means
            // there is no cheap progressive parse to stream.
            const reply = await api.postJson('/api/lite/explain', {
              address: address,
              page: selection.page,
              text: selection.text,
              document: doc.fileName,
            })
            if (reply.ok) setExplainState({ status: 'ready', data: reply.explanation })
            else setExplainState({ status: 'error', message: reply.message || reply.code || '\u89e3\u91ca\u5931\u8d25' })
            return
          }
          await api.postStream('/api/explain?stream=1', {
            address: address,
            page: selection.page,
            text: selection.text,
            document: doc.fileName,
          }, (event) => {
            if (event.type === 'delta' && typeof event.text === 'string') {
              setExplainState(previous => ({
                status: 'loading',
                streamText: (previous.streamText || '') + event.text,
              }))
            } else if (event.type === 'done') {
              finished = event.explanation
            } else if (event.type === 'error') {
              failure = event.message || '\u89e3\u91ca\u5931\u8d25'
            }
          })
          if (failure !== undefined) setExplainState({ status: 'error', message: failure })
          else if (finished !== undefined) setExplainState({ status: 'ready', data: finished })
          else setExplainState({ status: 'error', message: '\u89e3\u91ca\u6d41\u4e2d\u65ad' })
        } catch (error) {
          report('explain', error)
          setExplainState({ status: 'error', message: String(error && error.message ? error.message : error) })
        }
      }, [selection, address])

      // Remember the reading position per document.
      React.useEffect(() => {
        const node = scrollerRef.current
        if (node === null || doc.status !== 'ready') return undefined
        const key = doc.docId
        const saved = SCROLL_MEMORY.get(key)
        if (saved !== undefined && saved > 0) node.scrollTop = saved
        return () => { SCROLL_MEMORY.set(key, node.scrollTop) }
      }, [doc.status, doc.docId])

      // A snapshot per document open, so a cache regression is visible in
      // `/api/diag` instead of showing up as a slow memory climb.
      React.useEffect(() => {
        if (doc.status !== 'ready') return
        reportStats(`open:${doc.renderer || 'unknown'}`)
      }, [doc.status, doc.docId, doc.renderer])

      // Pin the models of pages on screen so cache eviction can never blank a
      // page the reader is looking at.
      React.useEffect(() => {
        if (doc.status !== 'ready' || doc.docId === undefined) return undefined
        const kind = doc.renderer === 'browser' ? 'browser' : 'host'
        const added = []
        for (const index of visible) {
          const key = `${kind}:${doc.docId}:${index + 1}`
          PINNED_MODELS.add(key)
          added.push(key)
        }
        return () => {
          for (const key of added) PINNED_MODELS.delete(key)
        }
      }, [visible, doc.status, doc.docId, doc.renderer])

      // One observer decides which sheets mount their image and word layer.
      React.useEffect(() => {
        const node = scrollerRef.current
        if (node === null || doc.status !== 'ready' || typeof IntersectionObserver === 'undefined') return undefined
        const observer = new IntersectionObserver((entries) => {
          setVisible((previous) => {
            const next = new Set(previous)
            let changed = false
            for (const entry of entries) {
              const index = Number(entry.target.getAttribute('data-page-index'))
              if (!Number.isFinite(index)) continue
              if (entry.isIntersecting) {
                for (let delta = -1; delta <= 1; delta += 1) {
                  if (!next.has(index + delta)) { next.add(index + delta); changed = true }
                }
              } else if (entry.intersectionRatio === 0 && next.has(index)) {
                next.delete(index)
                changed = true
              }
            }
            return changed ? next : previous
          })
        }, { root: node, rootMargin: '1200px 0px', threshold: [0, 0.01] })
        const targets = node.querySelectorAll('[data-page-index]')
        for (let index = 0; index < targets.length; index += 1) observer.observe(targets[index])
        return () => observer.disconnect()
      }, [doc.status, doc.docId, sheetWidth])

      // Current page readout from scroll position.
      const onScroll = React.useCallback(() => {
        const node = scrollerRef.current
        if (node === null || !ready) return
        const top = node.scrollTop
        let offset = 0
        let page = 1
        for (let index = 0; index < pageSizes.length; index += 1) {
          offset += pageHeight(index)
          page = index + 1
          if (top < offset) break
        }
        setCurrentPage(current => (current === page ? current : page))
        syncColumns('left')
      }, [ready, pageSizes.length, pageHeight, syncColumns])

      // Keyboard navigation when the reader has focus.
      const onKeyDown = React.useCallback((event) => {
        const tag = event.target && event.target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        if (event.key === 'PageDown' || event.key === 'j') {
          jumpToPage(clamp(currentPage + 1, 1, doc.pages || 1))
          event.preventDefault()
        } else if (event.key === 'PageUp' || event.key === 'k') {
          jumpToPage(clamp(currentPage - 1, 1, doc.pages || 1))
          event.preventDefault()
        } else if (event.key === 'Home') {
          jumpToPage(1)
          event.preventDefault()
        } else if (event.key === 'End') {
          jumpToPage(doc.pages || 1)
          event.preventDefault()
        }
      }, [currentPage, doc.pages, jumpToPage])

      const outlineTree = React.useMemo(
        () => (ready && Array.isArray(doc.outline) ? buildOutlineTree(doc.outline) : []),
        [ready, doc.outline],
      )

      const toolbar = h('div', { style: S.toolbar },
        h(Btn, {
          title: '\u76ee\u5f55 / \u641c\u7d22',
          active: sideOpen,
          onClick: () => setSideOpen(value => !value),
        }, sideOpen ? '\u25e7 \u9690\u85cf\u4fa7\u680f' : '\u25e8 \u4fa7\u680f'),
        ready
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
            h(Btn, { title: '\u4e0a\u4e00\u9875 (k)', onClick: () => jumpToPage(clamp(currentPage - 1, 1, doc.pages)) }, '\u2039'),
            h(PageBox, { page: currentPage, pages: doc.pages, onJump: jumpToPage }),
            h('span', { style: S.muted }, `/ ${doc.pages}`),
            h(Btn, { title: '\u4e0b\u4e00\u9875 (j)', onClick: () => jumpToPage(clamp(currentPage + 1, 1, doc.pages)) }, '\u203a'),
          )
          : null,
        h('div', { style: S.spacer }),
        ready
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
            h(Btn, {
              onClick: () => {
                const order = ['auto', 'host', 'browser']
                const next = order[(order.indexOf(renderer) + 1) % order.length]
                setRenderer(next)
              },
              title: renderer === 'auto'
                ? `\u6e32\u67d3\u5668\uff1a\u81ea\u52a8\uff08\u5f53\u524d ${rendererKind === 'browser' ? 'pdf.js' : 'Host'}\uff09\u2014\u70b9\u51fb\u5207\u6362\u5230 Host`
                : renderer === 'host'
                  ? '\u6e32\u67d3\u5668\uff1aHost / Python\u2014\u70b9\u51fb\u5207\u6362\u5230 pdf.js'
                  : '\u6e32\u67d3\u5668\uff1apdf.js / \u6d4f\u89c8\u5668\u2014\u70b9\u51fb\u5207\u6362\u5230\u81ea\u52a8',
            }, renderer === 'auto'
              ? (rendererKind === 'browser' ? '\u81ea\u52a8\u00b7pdf.js' : '\u81ea\u52a8\u00b7Host')
              : (renderer === 'host' ? 'Host' : 'pdf.js')),
            hostProbe !== undefined && hostProbe.python !== true
              ? h('span', { style: sx(S.muted, { fontSize: 10 }) }, 'Python \u4e0d\u53ef\u7528\uff0c\u5df2\u5207\u5230 pdf.js')
              : null,
            h(Btn, {
              title: '\u53cc\u8bed\u5bf9\u7167\uff08\u5de6\u539f\u6587 / \u53f3\u8bd1\u6587\uff09',
              active: bilingual,
              onClick: () => setBilingual(value => !value),
            }, bilingual ? '\u53cc\u8bed \u2713' : '\u53cc\u8bed'),
            bilingual && translation.status.state === 'running'
              ? h('span', { style: S.muted }, `${translation.status.done}/${translation.status.total}`)
              : null,
            bilingual && translation.status.state === 'partial'
              ? h('span', { style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, `\u5931\u8d25 ${translation.status.failed}`)
              : null,
            bilingual && translation.status.state !== 'running' && doc.pages > 0
              ? h(Btn, {
                title: '\u628a\u6574\u4efd\u6587\u6863\u9884\u5148\u7ffb\u8bd1\u4e00\u904d\uff08\u7ed3\u679c\u843d\u76d8\u7f13\u5b58\uff0c\u91cd\u5f00\u4e0d\u91cd\u590d\u4ed8\u8d39\uff09',
                onClick: async () => {
                  try {
                    // In browser mode the Host has no page model, so the full-book
                    // job is not available; the windowed path still works.
                    if (rendererKind === 'browser') return
                    await api.postJson('/api/translate/start', { address: address, from: 1, to: doc.pages, lang: 'zh' })
                  } catch (error) {
                    report('translate-full', error)
                  }
                },
                disabled: rendererKind === 'browser',
              }, '\u5168\u4e66\u7ffb\u8bd1')
              : null,
            bilingual
              ? h('span', { style: { display: 'flex', alignItems: 'center', gap: 2 } },
                h(Btn, {
                  title: '\u8bd1\u6587\u5b57\u53f7\u53d8\u5c0f',
                  onClick: () => setTextScale(value => clamp(Number((value - 0.15).toFixed(2)), 0.6, 4)),
                }, 'A\u2212'),
                h('span', { style: sx(S.muted, { minWidth: 30, textAlign: 'center' }) }, `${Math.round(textScale * 100)}%`),
                h(Btn, {
                  title: '\u8bd1\u6587\u5b57\u53f7\u53d8\u5927',
                  onClick: () => setTextScale(value => clamp(Number((value + 0.15).toFixed(2)), 0.6, 4)),
                }, 'A+'),
              )
              : null,
            h(Btn, {
              title: '\u7f29\u5c0f',
              onClick: () => { setFitWidth(false); setZoom(value => clamp(Number((value - 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX)) },
            }, '\u2212'),
            h('span', { style: sx(S.muted, { minWidth: 44, textAlign: 'center' }) },
              fitWidth ? '\u9002\u5e94\u5bbd\u5ea6' : `${Math.round(zoom * 100)}%`),
            h(Btn, {
              title: '\u653e\u5927',
              onClick: () => { setFitWidth(false); setZoom(value => clamp(Number((value + 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX)) },
            }, '+'),
            h(Btn, { title: '\u9002\u5e94\u5bbd\u5ea6', active: fitWidth, onClick: () => { setFitWidth(true); setZoom(1) } }, '\u2922'),
          )
          : null,
      )

      const sidePanel = sideOpen
        ? h('div', { style: S.side },
          h('div', { style: { display: 'flex', gap: 4, marginBottom: 6 } },
            h(Btn, { active: sideView === 'outline', onClick: () => setSideView('outline') }, '\u76ee\u5f55'),
            h(Btn, { active: sideView === 'search', onClick: () => setSideView('search') }, '\u641c\u7d22'),
            h(Btn, { active: sideView === 'notes', onClick: () => setSideView('notes') }, `\u6807\u6ce8 ${notes.items.length > 0 ? notes.items.length : ''}`.trim()),
            h(Btn, { active: sideView === 'explain', onClick: () => setSideView('explain') }, '\u89e3\u91ca'),
            h(Btn, { active: sideView === 'terms', onClick: () => setSideView('terms') }, '\u672f\u8bed'),
            h(Btn, { active: sideView === 'kb', onClick: () => setSideView('kb') }, '\u77e5\u8bc6\u5e93'),
            h(Btn, { active: sideView === 'info', onClick: () => setSideView('info') }, '\u4fe1\u606f'),
          ),
          sideView === 'terms'
            ? h(TermsPanel, {
              address: address,
              onApplied: () => {
                // Confirming terms changes the translation cache key, so visible
                // translations must be re-fetched instead of served stale.
                setTransRevision(value => value + 1)
              },
            })
            : null,
          sideView === 'kb'
            ? h(KbPanel, {
              address: address,
              onOpenPath: (path) => {
                if (SIDEBAR === null || typeof SIDEBAR.openResource !== 'function') return
                try {
                  SIDEBAR.openResource(addressOfPath(path))
                } catch (error) {
                  report('kb-open', error)
                }
              },
            })
            : null,
          sideView === 'explain'
            ? h(ExplainCard, {
              state: explainState,
              onJump: (page) => jumpToPage(page),
              onRerun: () => { void runExplain() },
            })
            : null,
          sideView === 'notes'
            ? (notes.items.length === 0
              ? h('div', { style: S.muted }, '\u8fd8\u6ca1\u6709\u6807\u6ce8\u3002\u9009\u4e2d\u6b63\u6587\u540e\u70b9\u300c\u9ad8\u4eae\u300d\u5373\u53ef\u3002')
              : notes.items.map((annotation) => {
                const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow
                const editing = editingNote !== undefined && editingNote.id === annotation.id
                return h('div', {
                  key: annotation.id,
                  style: {
                    borderLeft: '3px solid ' + palette.line,
                    background: palette.fill,
                    borderRadius: 4,
                    padding: '4px 6px',
                    marginBottom: 6,
                  },
                },
                  h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
                    h('button', {
                      type: 'button',
                      onClick: () => focusAnnotation(annotation),
                      style: { border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, color: 'inherit', fontWeight: 600, fontSize: 11 },
                      title: '\u8df3\u5230\u4f4d\u7f6e',
                    }, 'p.' + annotation.page),
                    annotation.status === 'shifted'
                      ? h('span', { style: sx(S.muted, { fontSize: 10 }) }, '\u4f4d\u7f6e\u5df2\u4fee\u6b63')
                      : null,
                    annotation.status === 'orphaned'
                      ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, '\u5df2\u5931\u6548')
                      : null,
                    h('div', { style: S.spacer }),
                    h('button', {
                      type: 'button',
                      onClick: () => setEditingNote(editing ? undefined : { id: annotation.id, draft: annotation.comment || '' }),
                      style: { border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, color: 'inherit', fontSize: 11 },
                      title: '\u7f16\u8f91\u8bc4\u8bba',
                    }, '\u270e'),
                    h('button', {
                      type: 'button',
                      onClick: () => { void deleteNote(annotation) },
                      style: { border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, color: 'inherit', fontSize: 11 },
                      title: '\u5220\u9664',
                    }, '\u2715'),
                  ),
                  h('div', { style: { fontSize: 11, lineHeight: '16px', opacity: 0.85, maxHeight: 40, overflow: 'hidden' } },
                    (annotation.quote && annotation.quote.exact) || ''),
                  editing
                    ? h('div', { style: { marginTop: 4 } },
                      h('textarea', {
                        value: editingNote.draft,
                        onChange: (event) => setEditingNote({ id: annotation.id, draft: event.target.value }),
                        rows: 3,
                        style: sx(S.input, { width: '100%', boxSizing: 'border-box', fontSize: 12, resize: 'vertical' }),
                        placeholder: '\u5199\u4e0b\u8fd9\u6bb5\u7684\u8bc4\u8bba\u2026',
                      }),
                      h('div', { style: { display: 'flex', gap: 4, marginTop: 4 } },
                        h(Btn, { onClick: () => { void saveNoteComment(annotation, editingNote.draft) } }, '\u4fdd\u5b58'),
                        h(Btn, { onClick: () => setEditingNote(undefined) }, '\u53d6\u6d88'),
                      ),
                    )
                    : (annotation.comment
                      ? h('div', { style: { fontSize: 11, marginTop: 3, whiteSpace: 'pre-wrap' } }, annotation.comment)
                      : null),
                )
              }))
            : null,
          sideView === 'outline'
            ? (outlineTree.length === 0
              ? h('div', { style: S.muted }, ready ? '\u8fd9\u4efd PDF \u6ca1\u6709\u4e66\u7b7e\u3002' : '\u6587\u6863\u5c31\u7eea\u540e\u663e\u793a\u76ee\u5f55\u3002')
              : outlineTree.map((node, index) => h(OutlineNode, { key: index, node: node, depth: 0, onJump: jumpToPage })))
            : null,
          sideView === 'search' ? h(SearchPanel, { source: source, onJump: jumpToPage }) : null,
          sideView === 'info'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: S.muted }, '\u6587\u4ef6'),
              h('div', { style: { wordBreak: 'break-all', fontSize: 12 } }, (parsed && parsed.path) || address),
              ready ? h('div', { style: sx(S.muted, { marginTop: 8 }) }, '\u7edf\u8ba1') : null,
              ready
                ? h('div', { style: { fontSize: 12, lineHeight: '19px' } },
                  `\u9875\u6570 ${doc.pages}`, h('br'),
                  `\u8bcd ${doc.stats && doc.stats.words ? doc.stats.words : '-'}`, h('br'),
                  `\u6bb5\u843d\u5757 ${doc.stats && doc.stats.blocks ? doc.stats.blocks : '-'}`, h('br'),
                  `\u4e66\u7b7e ${Array.isArray(doc.outline) ? doc.outline.length : 0}`, h('br'),
                  `\u6587\u672c\u5c42 ${doc.hasTextLayer ? '\u6709' : '\u65e0\uff08\u626b\u63cf\u4ef6\uff09'}`, h('br'),
                  `\u89e3\u6790\u8017\u65f6 ${doc.stats && doc.stats.buildMs ? Math.round(doc.stats.buildMs / 100) / 10 + 's' : '-'}`)
                : null,
              ready ? h('div', { style: sx(S.muted, { marginTop: 8 }) }, '\u7f13\u5b58') : null,
              ready ? h('div', { style: { fontSize: 11, wordBreak: 'break-all', opacity: 0.62 } }, doc.cache) : null,
            )
            : null,
        )
        : null

      let content
      if (!ready) {
        content = h('div', { style: { flex: '1 1 auto', overflow: 'auto' } }, h(StatusCard, { doc: doc }))
      } else {
        const leftScroller = h('div', {
          ref: scrollerRef,
          style: sx(S.scroller, bilingual ? { flex: '1 1 0' } : null),
          onScroll: onScroll,
          onKeyDown: onKeyDown,
          onMouseUp: captureSelection,
          tabIndex: 0,
        },
          h('div', { style: { padding: `${COLUMN_INSET}px 0 24px` } },
            pageSizes.map((size, index) => {
              const aspect = size && size[1] ? size[1] / size[0] : 792 / 612
              const height = Math.max(40, Math.round(sheetWidth * aspect))
              return h('div', {
                key: index,
                'data-page-index': index,
                style: { height: (height + PAGE_GAP) + 'px' },
              }, h(PageSheet, {
                source: source,
                doc: doc,
                index: index,
                width: sheetWidth,
                active: visible.has(index),
                selection: highlight,
                flash: flash !== undefined && flash.page === index + 1 ? flash : undefined,
                annotations: notes.items.filter(annotation => annotation.page === index + 1),
                // Comments are edited on the page itself; the side panel stays for
                // navigation across the whole document.
                onAnnotationComment: saveNoteComment,
                onAnnotationDelete: deleteNote,
                onAnnotationClick: (annotation) => {
                  setSideOpen(true)
                  setSideView('notes')
                  setEditingNote({ id: annotation.id, draft: annotation.comment || '' })
                },
              }))
            }),
          ),
        )
        const rightColumn = bilingual
          ? h(TranslationColumn, {
            pageSizes: pageSizes,
            sheetWidth: sheetWidth,
            blocksByPage: blocksByPage,
            translations: translation.translations,
            textScale: textScale,
            bodySize: doc.bodyFontSize || 10.5,
            onJump: jumpToBlock,
            scrollerRef: rightRef,
            onScroll: () => syncColumns('right'),
          })
          : null
        content = h('div', {
          style: { display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0 },
        }, leftScroller, rightColumn)
      }

      const selectionBar = selection !== undefined && selection.text
        ? h(SelectionBar, {
          selection: selection,
          result: selectionResult,
          left: selection.left,
          top: selection.top,
          maxLeft: selection.maxLeft,
          onTranslate: translateSelection,
          onCopy: copySelection,
          onHighlight: createHighlight,
          onExplain: () => { void runExplain() },
          onClose: () => { setSelection(undefined); setHighlight(undefined) },
        })
        : null

      return h('div', { style: S.root },
        toolbar,
        h('div', { style: sx(S.main, { flex: '1 1 auto' }) },
          sidePanel,
          h('div', {
            ref: paneRef,
            style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', position: 'relative' },
          }, content, selectionBar),
        ),
      )
    }

    /** Public body: a render failure shows a report card instead of a blank panel. */
    function ReaderBody(props) {
      return h(Boundary, null, h(ReaderContent, props))
    }

    /**
     * Inject the one stylesheet the reader needs.
     *
     * The text layer is invisible text positioned over the page image, and the
     * browser's default `::selection` paints selected text with the highlight
     * foreground colour — which turns the invisible glyphs visible at their
     * approximate positions (doubled, overlapping letters) and darkens wherever
     * two word boxes overlap. Suppressing it and drawing the highlight ourselves
     * is the only way to get a clean band per line.
     */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      const id = 'protocol-reader-styles'
      if (document.getElementById(id) !== null) return
      const tag = document.createElement('style')
      tag.id = id
      tag.textContent = [
        '.pr-text-layer span::selection { background: transparent; color: transparent; }',
        '.pr-text-layer span::-moz-selection { background: transparent; color: transparent; }',
        '.pr-text-layer::selection { background: transparent; }',
      ].join('\n')
      document.head.appendChild(tag)
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ensureStyles()
        // Captured for the knowledge-base panel's "open this document" action.
        SIDEBAR = ctx.sidebarRight === undefined ? null : ctx.sidebarRight
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: IMPL_ID,
          kind: KIND,
          patterns: ['dsh-resource://file/[\\s\\S]+'],
          priority: 'extension',
          canOpen: (address) => {
            const parts = parseFileAddress(address)
            return parts !== undefined && CLAIMED_EXT.test(parts.path)
          },
          title: titleOf,
        }), 'protocol-reader: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: IMPL_ID,
        }, ReaderBody)), 'protocol-reader: tab body')
      },
    }
  },
})
