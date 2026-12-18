/**
 * React hooks over the page sources.
 */
import { React } from './rt.js'
import { api } from './api.js'
import { report } from './diagnostics.js'
import { MODEL_CACHE, loadPageModel, openSource, touchModel } from './sources.js'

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
              // `docId` and `kind` are part of the document identity: reading-position
              // memory, model pinning, the page-model cache keys and annotations all
              // key on them. They were dropped here once, which silently disabled the
              // per-document scroll restore and pinned no models at all.
              docId: source.docId,
              kind: source.kind,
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
      const [state, setState] = React.useState({ translations: {}, missing: [], termMisses: [], status: { state: 'idle' } })
      const rangeKey = `${from}-${to}`
      const browser = source !== undefined && source.kind === 'browser'
      React.useEffect(() => {
        if (!enabled || !address) return undefined
        let cancelled = false
        let timer
        let started = false
        let failures = 0
        const fail = (error) => {
          const message = String(error && error.message ? error.message : error || '翻译请求失败')
          // Keep already-fetched translations visible; only the status flips.
          setState(previous => ({ ...previous, status: { state: 'failed', errors: [{ id: '', error: message }] } }))
        }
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
              failures = 0
              setState({
                translations: reply.translations || {},
                missing: reply.missing || [],
                termMisses: reply.termMisses || [],
                status: reply.status || { state: 'idle' },
              })
              const status = reply.status || { state: 'idle' }
              const hasMissing = (reply.missing || []).length > 0
              // Ask for the visible window even while some job is running: the Host
              // serves windows first (it parks a whole-book job, or replaces an older
              // window job). Waiting for `status !== 'running'` here made every window
              // request a no-op while a whole-book job was translating pages 1..N in
              // order, so a reader at page 900 of a long standard never saw a
              // translation. One start attempt per range; a failing model must not
              // turn into a start/retry loop.
              if (hasMissing && !started) {
                started = true
                let accepted
                try {
                  accepted = await api.postJson('/api/translate/start', { address: address, from: from, to: to, lang: lang })
                } catch (error) {
                  if (!cancelled) fail(error)
                  return
                }
                if (cancelled) return
                if (accepted === undefined || accepted === null || accepted.ok !== true) {
                  // The Host refused to start (no model configured, no translatable
                  // blocks, document not ready) or the request itself failed: say so
                  // instead of showing "待翻译…" forever with no explanation.
                  fail(accepted && (accepted.message || accepted.code) || '翻译无法启动')
                  return
                }
                timer = setTimeout(load, 600)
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
            failures = 0
            const missing = []
            for (const block of blocks) if (reply.translations[block.id] === undefined) missing.push(block.id)
            setState({
              translations: reply.translations || {},
              missing: missing,
              termMisses: reply.termMisses || [],
              status: missing.length === 0 ? { state: 'done' } : { state: 'partial', failed: missing.length },
            })
          } catch (error) {
            if (cancelled) return
            report('translate', error, rangeKey)
            // A transient poll failure must not freeze the window at its last
            // "running" snapshot: retry a few times with backoff, then show error.
            failures += 1
            if (failures <= 3) {
              timer = setTimeout(load, 800 * failures)
              return
            }
            fail(error)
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


    /**
     * Resolvable references on one page (Smart Jump targets).
     *
     * Fetched per page rather than for the whole document: a page has a handful of
     * references, and the Host builds its target index once per document. The
     * hook is lazy — `enabled` is false until the reader has a page model.
     */
    function usePageRefs(address, page, enabled) {
      const [refs, setRefs] = React.useState([])
      React.useEffect(() => {
        if (!enabled || !address) return undefined
        let cancelled = false
        void (async () => {
          try {
            const reply = await api.get('/api/refs', { address: address, page: page })
            if (!cancelled && reply && reply.ok) setRefs(Array.isArray(reply.refs) ? reply.refs : [])
          } catch {
            // A missing reference index must never break reading.
          }
        })()
        return () => { cancelled = true }
      }, [address, page, enabled])
      return refs
    }


export { useDoc, usePageModel, usePageImage, EMPTY_BLOCKS, useBlocksByPage, useTranslations, useAnnotations, usePageRefs }
