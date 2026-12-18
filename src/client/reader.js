/**
 * The reading surface: toolbar, page column, bilingual column and side panel.
 */
import { React, h } from './rt.js'
import { api } from './api.js'
import { Btn, PageBox, StatusCard, reportShapeOnce, resolveTabAddress } from './components/common.js'
import { ExplainCard } from './components/explain.js'
import { OutlineNode } from './components/outline.js'
import { RefPreview } from './components/ref-preview.js'
import { SelectionBar } from './components/selection.js'
import { PageSheet } from './components/sheet.js'
import { TranslationColumn } from './components/translation.js'
import { COLUMN_INSET, PAGE_GAP, ZOOM_MAX, ZOOM_MIN } from './constants.js'
import { report, reportStats } from './diagnostics.js'
import { useAnnotations, useBlocksByPage, useDoc, useTranslations } from './hooks.js'
import { KbPanel } from './panels/kb.js'
import { SearchPanel } from './panels/search.js'
import { TermsPanel } from './panels/terms.js'
import { DiagnosticsPanel } from './panels/diagnostics.js'
import { ThumbsPanel } from './panels/thumbs.js'
import { MODEL_CACHE, PINNED_MODELS, SCROLL_MEMORY, SELECTION_CACHE, loadPageModel } from './sources.js'
import { ACTIVE_READER, SIDEBAR } from './state.js'
import { HIGHLIGHT_COLORS, S } from './styles.js'
import { addressOfPath, adjacentSectionRow, anchorScrollTop, buildOutlineTree, clamp, headingOffset, isPressOutside, parseFileAddress, rangeRects, scrollAnchor, sx } from './utils.js'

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
      /** The reader root, used to scope keyboard shortcuts to this tab. */
      const rootRef = React.useRef(null)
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
      /** Busy flag while a glossary-miss re-translation is being requested. */
      const [termRetry, setTermRetry] = React.useState('')
      const [selection, setSelection] = React.useState(undefined)
      /** The live word range being dragged over; drawn as our own highlight bands. */
      const [highlight, setHighlight] = React.useState(undefined)
      /** page number -> match ranges (character offsets in the page's search text). */
      const [searchMatches, setSearchMatches] = React.useState(() => new Map())
      /** The hit the search panel is currently on, painted more strongly. */
      const [searchHit, setSearchHit] = React.useState(undefined)
      /** Whether the diagnostics block in the info panel is expanded. */
      const [diagOpen, setDiagOpen] = React.useState(false)
      /** Outline right-click menu position, relative to the reader root. */
      const [outlineMenu, setOutlineMenu] = React.useState(undefined)
      /**
       * Expand-all / collapse-all command for the outline tree.
       *
       * `revision` is what triggers it: bumping the number re-applies `mode` to
       * every mounted row, so pressing the same command twice still works.
       */
      /**
       * Outline expansion, controlled from here so it survives row remounts.
       *
       * `mode` is the global setting; `toggled` holds the paths the user flipped away
       * from it. Storing it centrally is what makes "collapse all, then open one row"
       * stick: a row's own `useState` was wiped whenever the tree remounted, so the
       * hand-opened row snapped shut again.
       */
      const [outlineExpansion, setOutlineExpansion] = React.useState({ mode: 'default', toggled: new Set() })
      const [selectionResult, setSelectionResult] = React.useState({ status: 'idle' })
      const [flash, setFlash] = React.useState(undefined)
      /** Hover preview of a Smart Jump reference, `{ ref, x, y }`. */
      const [refPreview, setRefPreview] = React.useState(undefined)
      /** Mirror of `refPreview` for the hover handlers (state is async). */
      const refPreviewRef = React.useRef(undefined)
      const refHoverTimer = React.useRef(0)
      const refLeaveTimer = React.useRef(0)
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

      /**
       * Jump to a heading, not merely to its page.
       *
       * Landing on the page's top edge shows the running header and the tail of the
       * previous section; the heading the reader asked for can sit far down the
       * page, or below the fold entirely. So: land on the page first (instant,
       * always correct), then once the page model arrives, scroll again so the
       * heading's own line sits in the viewport.
       *
       * The second scroll is deliberately allowed to fail silently — a heading that
       * cannot be located is a cosmetic miss, never a reason to strand the reader.
       * @param page - target page.
       * @param title - the heading text to reveal, when known.
       */
      const jumpToHeading = React.useCallback(async (page, title) => {
        const node = scrollerRef.current
        if (node === null) return
        const base = offsetOfPage(page)
        node.scrollTo({ top: base, behavior: 'smooth' })
        setCurrentPage(page)
        if (title === undefined || title === null || String(title).trim() === '') return
        if (source === undefined || source === null) return
        let model
        try {
          model = await loadPageModel(source, page)
        } catch {
          return
        }
        const words = model && Array.isArray(model.words) ? model.words : []
        const fraction = headingOffset(words, title)
        if (fraction === undefined) return
        const scroller = scrollerRef.current
        if (scroller === null) return
        // Content height excludes the inter-page gap, which is not part of the page.
        const content = Math.max(1, pageHeight(page - 1) - PAGE_GAP)
        // A third of the way down: the heading is unmistakably "where you landed"
        // while the section body stays visible underneath it.
        const top = base + fraction * content - scroller.clientHeight * 0.32
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        scroller.scrollTo({ top: clamp(top, 0, maxScroll), behavior: 'smooth' })
      }, [offsetOfPage, pageHeight, source])

      /** Prefix offsets of every page in the left column, for anchor math. */
      const pageOffsets = React.useMemo(() => {
        const offsets = [0]
        for (let index = 0; index < pageSizes.length; index += 1) offsets.push(offsets[index] + pageHeight(index))
        return offsets
      }, [pageSizes.length, pageHeight])

      /** Which page, and how far into it, the reading column currently is. */
      const leftAnchor = React.useCallback((node) => {
        return scrollAnchor(pageOffsets, node.scrollTop)
      }, [pageOffsets])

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

      /**
       * Which column the user is driving. The right column may be scrolled on its
       * own (its `onScroll` aligns the left one). Re-syncing after translations
       * arrive must not yank a right column the user has taken over; the next
       * left-column scroll hands ownership back. Programmatic scrolls made by
       * `syncColumns` are recognized by their timestamp so they do not steal
       * ownership from the column the user is actually scrolling.
       */
      const scrollOwnerRef = React.useRef('left')
      const leftProgrammaticAt = React.useRef(0)
      const rightProgrammaticAt = React.useRef(0)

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
            rightProgrammaticAt.current = Date.now()
            right.scrollTop = target.offsetTop + anchor.fraction * target.offsetHeight
          }
        } else {
          const anchor = rightAnchor(right)
          if (anchor === undefined) return
          const start = pageOffsets[anchor.page - 1] || 0
          const end = pageOffsets[anchor.page] || start
          leftProgrammaticAt.current = Date.now()
          left.scrollTop = start + anchor.fraction * Math.max(1, end - start)
        }
      }, [bilingual, leftAnchor, rightAnchor, pageOffsets])

      /**
       * Logical reading position and the layout width it was last shown at.
       *
       * Every page's rendered height is `sheetWidth * ratio`, so a layout width
       * change rescales the whole column: a raw `scrollTop` then points at a
       * different page. That happens whenever the side panel opens or closes (the
       * pane gets narrower/wider), when the window or the side panel is resized,
       * on zoom / fit-width, and when bilingual mode splits the pane in two.
       * `anchorRef` keeps `{ page, fraction }` on every scroll; when the width
       * changes the layout effect below recomputes `scrollTop` for the new
       * geometry, so the same spot stays on screen and the page readout does not
       * jump. (Pixel offsets also made the bilingual toggle land at the top of
       * the document, which is why "开启双语后右栏一直空白" for long documents.)
       */
      const anchorRef = React.useRef(undefined)
      const appliedWidthRef = React.useRef(undefined)
      const anchorDocRef = React.useRef(undefined)

      const toggleBilingual = React.useCallback(() => {
        setBilingual(value => !value)
      }, [])

      React.useLayoutEffect(() => {
        const left = scrollerRef.current
        if (!ready || left === null) return
        if (anchorDocRef.current !== doc.docId) {
          anchorDocRef.current = doc.docId
          anchorRef.current = undefined
          appliedWidthRef.current = undefined
          scrollOwnerRef.current = 'left'
          // A reused scroller keeps the previous document's pixel offset; the
          // restore effect below puts the saved logical anchor of this document
          // (or the top) in place.
          left.scrollTop = 0
        }
        const widthChanged = appliedWidthRef.current !== undefined && appliedWidthRef.current !== sheetWidth
        appliedWidthRef.current = sheetWidth
        if (anchorRef.current === undefined) {
          // First layout for this document: remember the restored position so the
          // next width change (first pane measurement, a sidebar toggle) keeps it.
          anchorRef.current = leftAnchor(left)
        } else if (widthChanged) {
          const anchor = anchorRef.current
          left.scrollTop = anchorScrollTop(pageOffsets, anchor)
          setCurrentPage(anchor.page)
        }
        // A width change or the bilingual toggle reflows the translated column;
        // align it to the reading column afterwards.
        if (bilingual) syncColumns('left')
      }, [bilingual, sheetWidth, ready, doc.docId, leftAnchor, pageOffsets, syncColumns])

      /**
       * Keep the translated column aligned when its content changes height.
       *
       * Page sheets in the translation column are laid out at natural height until
       * `blocksByPage` and their translations arrive, then grow to fit the text.
       * Syncing only on width changes and left-column scrolls meant the right
       * column stayed at the old offset after that growth and showed the tail of
       * the previous page's translation. Re-run the left-anchored sync whenever the
       * right column's inputs change (window load, translation poll, A+/A−).
       */
      React.useLayoutEffect(() => {
        if (!bilingual || !ready) {
          // Leaving bilingual mode hands the next activation back to the left
          // column (the right one is unmounted).
          scrollOwnerRef.current = 'left'
          return
        }
        // The user is reading the right column directly: its content growing is
        // allowed to move text under their eyes, but do not reset their scroll.
        if (scrollOwnerRef.current === 'right') return
        syncColumns('left')
      }, [bilingual, ready, blocksByPage, translation.translations, textScale, sheetWidth, syncColumns])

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
        // Supersede any in-flight translation first — including when this text is
        // served from the cache: otherwise the older response would resolve later
        // and overwrite the cached result shown for the new selection.
        if (selectionAbort.current !== null) {
          try { selectionAbort.current.abort() } catch { /* already settled */ }
          selectionAbort.current = null
        }
        if (!force) {
          const cached = SELECTION_CACHE.get(text)
          if (cached !== undefined) {
            setSelectionResult({ status: 'ready', text: cached, cached: true })
            return
          }
        }
        const controller = new AbortController()
        selectionAbort.current = controller
        setSelectionResult({ status: 'loading' })
        void (async () => {
          try {
            const reply = await api.postJson('/api/translate/text', { text: text, lang: 'zh', address: address }, controller.signal)
            if (controller.signal.aborted || selectionAbort.current !== controller) return
            if (reply.ok) {
              SELECTION_CACHE.set(text, reply.text)
              setSelectionResult({ status: 'ready', text: reply.text, model: reply.model })
            } else {
              setSelectionResult({ status: 'error', message: reply.message || '\u7ffb\u8bd1\u5931\u8d25' })
            }
          } catch (error) {
            if (controller.signal.aborted || selectionAbort.current !== controller) return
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
        let page
        let lastOnPage
        for (let index = 0; index < all.length; index += 1) {
          const span = all[index]
          if (!range.intersectsNode(span)) continue
          if (first === undefined) {
            first = span
            page = Number(span.getAttribute('data-page'))
          }
          // Highlight bands are drawn on one page only: a drag that crosses a page
          // break is clamped to the words of the page where it started.
          if (Number(span.getAttribute('data-page')) === page) lastOnPage = span
          last = span
        }
        if (first === undefined || last === undefined) return undefined
        return {
          page: page,
          fromWord: Number(first.getAttribute('data-w')),
          toWord: Number((lastOnPage || first).getAttribute('data-w')),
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
        const firstPage = Number(spans[0].getAttribute('data-page'))
        // A highlight belongs to one page. When the drag crosses a page break,
        // `toWord` must come from the last selected word on the FIRST page — not
        // from the last span overall (which is an index on another page and used
        // to clamp into a one-word or unrelated range on the first page).
        let lastOnFirstPage = spans[0]
        for (const span of spans) {
          if (Number(span.getAttribute('data-page')) === firstPage) lastOnFirstPage = span
        }
        const range0 = {
          page: firstPage,
          fromWord: Number(spans[0].getAttribute('data-w')),
          toWord: Number(lastOnFirstPage.getAttribute('data-w')),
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
      /** Status of "export annotations to PDF": idle | busy | done | error. */
      const [noteExport, setNoteExport] = React.useState({ state: 'idle', message: '' })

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
      /**
       * Delete one annotation, after asking.
       *
       * Annotations are the one thing in the reader a user creates by hand and
       * cannot regenerate, so a misclick must not be enough to lose one. The
       * confirmation names the page rather than the id.
       */
      /**
       * Delete one annotation immediately.
       *
       * No confirmation: a highlight is a two-second gesture to recreate, so a modal
       * for every removal costs more than the misclicks it prevents — and the native
       * dialog cannot even be styled, so it appears titled after the host
       * application. Destructive actions that *cannot* be redone cheaply (deleting a
       * knowledge base directory) still confirm.
       */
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
          const reply = await api.postJson(annotationRoute, { address: address, action: 'comment', id: annotation.id, comment: comment })
          if (reply === undefined || reply === null || reply.ok === false) {
            throw new Error((reply && (reply.message || reply.code)) || '批注保存失败')
          }
          notes.reload()
          setEditingNote(undefined)
        } catch (error) {
          // Rethrow so the in-page editor keeps the draft open for a retry: closing
          // it here used to silently discard the typed comment on a failed save.
          report('annotation-comment', error)
          throw error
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

      /**
       * Write all annotations into a copy of the source PDF.
       *
       * The original file is untouched: the Host writes `<name>-annotated.pdf`
       * beside it, so the result can be shared or opened in Acrobat without giving
       * up the reader's own annotation store.
       */
      const exportNotes = React.useCallback(async () => {
        setNoteExport({ state: 'busy', message: '' })
        try {
          const reply = await api.postJson('/api/annotations/export', { address: address })
          if (reply && reply.ok === true) {
            setNoteExport({
              state: 'done',
              message: `已写入 ${reply.path}（${reply.applied} 条${reply.skipped ? `，跳过 ${reply.skipped} 条` : ''}）`,
            })
          } else {
            setNoteExport({ state: 'error', message: (reply && (reply.message || reply.code)) || '导出失败' })
          }
        } catch (error) {
          report('annotations-export', error)
          setNoteExport({ state: 'error', message: String(error && error.message ? error.message : error) })
        }
      }, [address])

      /** Write the annotations as `<name>-notes.md` beside the source document. */
      const exportNotesMarkdown = React.useCallback(async () => {
        setNoteExport({ state: 'busy', message: '' })
        try {
          const reply = await api.postJson('/api/annotations/export-notes', { address: address, format: 'md' })
          if (reply && reply.ok === true) {
            setNoteExport({ state: 'done', message: `已写入 ${reply.path}（${reply.count} 条）` })
          } else {
            setNoteExport({ state: 'error', message: (reply && (reply.message || reply.code)) || '导出失败' })
          }
        } catch (error) {
          report('annotations-export-notes', error)
          setNoteExport({ state: 'error', message: String(error && error.message ? error.message : error) })
        }
      }, [address])

      // -------------------------------------------------------- reference preview
      /**
       * Smart Jump hover: preview the target page after a short dwell.
       *
       * Moving the pointer across the words of one label fires mouseleave +
       * mouseenter per word, so re-entering the same target must not schedule a
       * hide: that is what makes the card flicker.
       */
      const showRefPreview = React.useCallback((ref, rect) => {
        clearTimeout(refLeaveTimer.current)
        const current = refPreviewRef.current
        if (current !== undefined && current.ref.targetPage === ref.targetPage && current.ref.label === ref.label) {
          clearTimeout(refHoverTimer.current)
          return
        }
        clearTimeout(refHoverTimer.current)
        refHoverTimer.current = setTimeout(() => {
          const width = typeof window !== 'undefined' ? window.innerWidth : 1200
          const height = typeof window !== 'undefined' ? window.innerHeight : 800
          const x = Math.max(8, Math.min(rect.left, width - 316))
          const below = rect.bottom + 8
          const y = below + 330 > height ? Math.max(8, rect.top - 330) : below
          const next = { ref, x, y }
          refPreviewRef.current = next
          setRefPreview(next)
        }, 320)
      }, [])
      const hideRefPreview = React.useCallback(() => {
        clearTimeout(refHoverTimer.current)
        refLeaveTimer.current = setTimeout(() => {
          refPreviewRef.current = undefined
          setRefPreview(undefined)
        }, 160)
      }, [])
      /** The pointer moved onto the card itself: cancel the pending hide. */
      const holdRefPreview = React.useCallback(() => {
        clearTimeout(refLeaveTimer.current)
      }, [])
      const closeRefPreview = React.useCallback(() => {
        clearTimeout(refHoverTimer.current)
        clearTimeout(refLeaveTimer.current)
        refPreviewRef.current = undefined
        setRefPreview(undefined)
      }, [])

      // ------------------------------------------------------------ explanation
      const [explainState, setExplainState] = React.useState({ status: 'idle' })
      /** Monotonic run id + abort handle: a superseded explanation must not write. */
      const explainRun = React.useRef(0)
      const explainAbort = React.useRef(null)
      React.useEffect(() => () => {
        explainRun.current += 1
        if (explainAbort.current !== null) {
          try { explainAbort.current.abort() } catch { /* already settled */ }
          explainAbort.current = null
        }
      }, [])

      const runExplain = React.useCallback(async () => {
        if (selection === undefined || !selection.text) return
        if (explainAbort.current !== null) {
          try { explainAbort.current.abort() } catch { /* already settled */ }
        }
        const controller = new AbortController()
        explainAbort.current = controller
        explainRun.current += 1
        const runId = explainRun.current
        const stale = () => controller.signal.aborted || explainRun.current !== runId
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
            }, controller.signal)
            if (stale()) return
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
            if (stale()) return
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
          }, controller.signal)
          if (stale()) return
          if (failure !== undefined) setExplainState({ status: 'error', message: failure })
          else if (finished !== undefined) setExplainState({ status: 'ready', data: finished })
          else setExplainState({ status: 'error', message: '\u89e3\u91ca\u6d41\u4e2d\u65ad' })
        } catch (error) {
          if (stale()) return
          report('explain', error)
          setExplainState({ status: 'error', message: String(error && error.message ? error.message : error) })
        } finally {
          if (explainAbort.current === controller) explainAbort.current = null
        }
      }, [selection, address, doc.fileName, source])

      // Remember the reading position per document.
      //
      // What is stored is the logical anchor `{ page, fraction }`, not a pixel
      // scrollTop: the pixel offset depends on the current sheet width, which
      // changes with the side panel, the window size and bilingual mode. The
      // restore waits for the first real pane measurement (`paneWidth > 0`): on
      // the very first render the width is still 0, the sheets are laid out at
      // the 120px minimum, and a saved offset would be clamped to that tiny
      // column before the real width arrives.
      const restoreKeyRef = React.useRef(undefined)
      React.useEffect(() => {
        const node = scrollerRef.current
        if (node === null || doc.status !== 'ready' || paneWidth <= 0) return undefined
        const key = doc.docId
        if (restoreKeyRef.current !== key) {
          restoreKeyRef.current = key
          const saved = SCROLL_MEMORY.get(key)
          if (saved !== undefined && saved !== null) {
            // In-memory only, so `saved` is already an anchor; tolerate a number
            // (a legacy pixel offset) by reading it as a raw offset.
            const anchor = typeof saved === 'number' ? scrollAnchor(pageOffsets, saved) : saved
            node.scrollTop = anchorScrollTop(pageOffsets, anchor)
            anchorRef.current = { page: anchor.page, fraction: anchor.fraction }
            setCurrentPage(anchor.page)
          }
        }
        return () => {
          const anchor = anchorRef.current
          if (anchor !== undefined) SCROLL_MEMORY.set(key, { page: anchor.page, fraction: anchor.fraction })
        }
      }, [doc.status, doc.docId, paneWidth])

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

      // Current page readout from scroll position; also keeps the logical anchor
      // that survives a later width change (side panel toggle, resize, zoom).
      const onScroll = React.useCallback(() => {
        const node = scrollerRef.current
        if (node === null || !ready) return
        // A scroll caused by `syncColumns('right')` aligning the left column is
        // not the user taking over the left column.
        if (Date.now() - leftProgrammaticAt.current > 120) scrollOwnerRef.current = 'left'
        const anchor = scrollAnchor(pageOffsets, node.scrollTop)
        anchorRef.current = anchor
        setCurrentPage(current => (current === anchor.page ? current : anchor.page))
        syncColumns('left')
      }, [ready, pageOffsets, syncColumns])

      // Keyboard navigation when the reader has focus.
      /**
       * The page of the adjacent major section, delegated to `utils` so the rule
       * is unit-tested rather than buried in a key handler.
       *
       * Declared **before** `onKeyDown`: that hook lists this callback in its
       * dependency array, and a dependency array is evaluated at hook-call time,
       * so a `const` declared later would throw "Cannot access before
       * initialization" on the very first render.
       * @param fromPage - the page being read.
       * @param direction - `1` forward, `-1` backward.
       * @returns the target page, or `undefined`.
       */
      const adjacentSection = React.useCallback(
        (fromPage, direction) => adjacentSectionRow(doc.outline, fromPage, direction),
        [doc.outline],
      )

      /**
       * Keyboard shortcuts.
       *
       * Handled on the window rather than on the scroll box: `j`/`k` should work
       * after a click on a toolbar button too, which moves focus out of the
       * scroller. Everything is guarded by "focus must be inside this reader" so
       * two open tabs cannot both react, and by "not while typing" so the search
       * box keeps its own keys.
       */
      const onKeyDown = React.useCallback((event) => {
        const target = event.target
        const tag = target && target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (target && target.isContentEditable)) return
        const root = rootRef.current
        if (root === null) return
        // Keyboard shortcuts belong to exactly one reader. When focus sits on
        // `document.body` (just clicked a toolbar button, or nothing is focused yet)
        // only the reader that last received focus may act — otherwise every
        // mounted instance would move at once and two open tabs would fight.
        if (ACTIVE_READER.current !== root) {
          if (!root.contains(target)) return
          ACTIVE_READER.current = root
        }
        const pages = doc.pages || 1
        const key = event.key
        const meta = event.ctrlKey || event.metaKey

        if (meta && (key === 'f' || key === 'F')) {
          event.preventDefault()
          setSideOpen(true)
          setSideView('search')
          return
        }
        if (key === 'Escape') {
          setSelection(undefined)
          setHighlight(undefined)
          setSideView((current) => (current === 'search' ? 'outline' : current))
          return
        }
        if (meta && (key === '=' || key === '+')) {
          event.preventDefault()
          setFitWidth(false)
          setZoom(value => clamp(Number((value + 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX))
          return
        }
        if (meta && key === '-') {
          event.preventDefault()
          setFitWidth(false)
          setZoom(value => clamp(Number((value - 0.15).toFixed(2)), ZOOM_MIN, ZOOM_MAX))
          return
        }
        if (meta && key === '0') {
          event.preventDefault()
          setFitWidth(true)
          setZoom(1)
          return
        }
        if (meta || event.altKey) return

        if (key === 'PageDown' || key === 'j') {
          jumpToPage(clamp(currentPage + 1, 1, pages))
          event.preventDefault()
          return
        }
        if (key === 'PageUp' || key === 'k') {
          jumpToPage(clamp(currentPage - 1, 1, pages))
          event.preventDefault()
          return
        }
        if (key === 'Home') {
          jumpToPage(1)
          event.preventDefault()
          return
        }
        if (key === 'End') {
          jumpToPage(pages)
          event.preventDefault()
          return
        }
        if (key === 'n' || key === 'p') {
          const section = adjacentSection(currentPage, key === 'n' ? 1 : -1)
          if (section !== undefined) {
            void jumpToHeading(section.page, section.title)
            event.preventDefault()
          }
          return
        }
        if (key === 'b') {
          toggleBilingual()
          event.preventDefault()
          return
        }
        if (key === 't' || key === 'g') {
          setSideOpen(true)
          setSideView(key === 't' ? 'terms' : 'kb')
          event.preventDefault()
        }
      }, [currentPage, doc.pages, doc.outline, jumpToPage, jumpToHeading, adjacentSection, toggleBilingual])

      /**
       * Claim keyboard ownership when this reader mounts or is clicked into.
       *
       * Runs alongside the key handler: without it the first shortcut press after
       * opening a document would find no owner and do nothing, because focus is
       * still on `document.body`.
       */
      React.useEffect(() => {
        const root = rootRef.current
        if (root === null) return undefined
        const claim = () => { ACTIVE_READER.current = root }
        if (ACTIVE_READER.current === null) claim()
        root.addEventListener('focusin', claim)
        root.addEventListener('mousedown', claim)
        return () => {
          root.removeEventListener('focusin', claim)
          root.removeEventListener('mousedown', claim)
          if (ACTIVE_READER.current === root) ACTIVE_READER.current = null
        }
      }, [])

      /** Subscribe the shortcut handler for as long as this tab is mounted. */
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onKeyDown])

      const outlineTree = React.useMemo(
        () => (ready && Array.isArray(doc.outline) ? buildOutlineTree(doc.outline) : []),
        [ready, doc.outline],
      )

      /**
       * Open the outline context menu at the pointer.
       *
       * Coordinates are stored relative to the reader root, which is the nearest
       * `position: relative` ancestor; using viewport coordinates would place the
       * menu wrongly inside the DSH shell, which is itself offset.
       */
      const openOutlineMenu = React.useCallback((event) => {
        event.preventDefault()
        event.stopPropagation()
        const root = rootRef.current
        if (root === null) return
        const rect = root.getBoundingClientRect()
        const MENU_W = 132
        const MENU_H = 78
        setOutlineMenu({
          x: clamp(event.clientX - rect.left, 4, Math.max(4, rect.width - MENU_W - 4)),
          y: clamp(event.clientY - rect.top, 4, Math.max(4, rect.height - MENU_H - 4)),
        })
      }, [])

      // Dismiss the menu on any pointer press outside it, or on Escape.
      //
      // The listener runs in the capture phase so a press on the page behind still
      // reaches that page's own handler. That means it fires *before* anything on
      // the menu can stop it — so it must recognise the menu itself and bail out.
      // Without the `closest` guard the menu was torn down on `pointerdown`, the
      // subsequent `click` never landed on the button, and the command silently did
      // nothing.
      React.useEffect(() => {
        if (outlineMenu === undefined) return undefined
        const onPointerDown = (event) => {
          if (!isPressOutside(event.target, '[data-pr-outline-menu]')) return
          setOutlineMenu(undefined)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOutlineMenu(undefined) }
        document.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('keydown', onKey, true)
        }
      }, [outlineMenu])

      /**
       * Apply an expand-all / collapse-all command to the whole tree.
       *
       * Clearing `toggled` is the point: every row returns to the new global mode,
       * so a previous hand-toggle cannot survive and contradict the command.
       */
      const applyExpansion = React.useCallback((mode) => {
        setOutlineExpansion({ mode: mode, toggled: new Set() })
        setOutlineMenu(undefined)
      }, [])

      /** Flip one row away from the current global mode. */
      const toggleOutlineNode = React.useCallback((path) => {
        setOutlineExpansion((current) => {
          const toggled = new Set(current.toggled)
          if (toggled.has(path)) toggled.delete(path)
          else toggled.add(path)
          return { mode: current.mode, toggled: toggled }
        })
      }, [])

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
              onClick: toggleBilingual,
            }, bilingual ? '\u53cc\u8bed \u2713' : '\u53cc\u8bed'),
            bilingual && translation.status.state === 'running'
              ? h('span', { style: S.muted }, `${translation.status.done}/${translation.status.total}`)
              : null,
            bilingual && translation.status.state === 'partial'
              ? h('span', { style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, `\u5931\u8d25 ${translation.status.failed}`)
              : null,
            bilingual && translation.status.state === 'failed'
              ? h('span', {
                style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
                title: (translation.status.errors || []).map(item => item.error).join('\n') || '\u7ffb\u8bd1\u5931\u8d25',
              }, '\u7ffb\u8bd1\u5931\u8d25\uff1a' + String(((translation.status.errors || [])[0] || {}).error || '\u672a\u77e5\u9519\u8bef').slice(0, 48))
              : null,
            bilingual && translation.status.state !== 'running' && (translation.status.reused || 0) > 0
              ? h('span', {
                style: S.muted,
                title: `\u672c\u6b21\u8bd1\u6587\u91cc\u6709 ${translation.status.reused} \u5757\u76f4\u63a5\u590d\u7528\u4e86\u8de8\u6587\u6863\u8bd1\u6587\u8bb0\u5fc6`
                  + `${(translation.status.fuzzy || 0) > 0 ? `\uff08\u5176\u4e2d ${translation.status.fuzzy} \u5757\u4e3a\u8fd1\u4f3c\u547d\u4e2d\uff1a\u4ec5\u51a0\u8bcd/\u5173\u7cfb\u4ee3\u8bcd\u5dee\u5f02\uff0c\u4e14\u5df2\u901a\u8fc7\u672f\u8bed\u8868\u6821\u9a8c\uff09` : ''}`
                  + '\uff0c\u672a\u91cd\u590d\u8c03\u7528\u6a21\u578b\u3002',
              }, `\u8bb0\u5fc6\u590d\u7528 ${translation.status.reused}${(translation.status.fuzzy || 0) > 0 ? `\uff08\u8fd1\u4f3c ${translation.status.fuzzy}\uff09` : ''}`)
              : null,
            bilingual && translation.status.state !== 'running' && doc.pages > 0
              ? h(Btn, {
                title: '\u628a\u6574\u4efd\u6587\u6863\u9884\u5148\u7ffb\u8bd1\u4e00\u904d\uff08\u7ed3\u679c\u843d\u76d8\u7f13\u5b58\uff0c\u91cd\u5f00\u4e0d\u91cd\u590d\u4ed8\u8d39\uff09',
                onClick: async () => {
                  try {
                    // In browser mode the Host has no page model, so the full-book
                    // job is not available; the windowed path still works.
                    if (rendererKind === 'browser') return
                    await api.postJson('/api/translate/start', { address: address, from: 1, to: doc.pages, lang: 'zh', mode: 'full' })
                  } catch (error) {
                    report('translate-full', error)
                  }
                },
                disabled: rendererKind === 'browser',
              }, '\u5168\u4e66\u7ffb\u8bd1')
              : null,
            bilingual && (translation.termMisses || []).length > 0
              ? h(Btn, {
                // The model was told to use the glossary and did not. Say so, and
                // offer to redo just those blocks instead of silently serving an
                // inconsistent name.
                title: '\u4ee5\u4e0b\u672f\u8bed\u5728\u8fd9\u4e9b\u6bb5\u843d\u7684\u8bd1\u6587\u4e2d\u672a\u4f7f\u7528\u65e2\u5b9a\u8bd1\u540d\uff0c\u70b9\u51fb\u91cd\u8bd1\uff1a\n'
                  + [...new Map((translation.termMisses || []).map(m => [m.id + '|' + m.en, m])).values()]
                    .slice(0, 10).map(m => `${m.en} \u2192 ${m.zh}`).join('\n'),
                onClick: async () => {
                  const blockIds = [...new Set((translation.termMisses || []).map(m => m.id))]
                  if (blockIds.length === 0) return
                  setTermRetry('retrying')
                  try {
                    await api.postJson('/api/translate/retry', { address: address, lang: 'zh', blockIds: blockIds })
                    setTransRevision(value => value + 1)
                  } catch (error) {
                    report('translate-retry', error)
                  } finally {
                    setTermRetry('')
                  }
                },
                disabled: termRetry !== '' || rendererKind === 'browser',
              }, termRetry === 'retrying'
                ? '\u91cd\u8bd1\u4e2d\u2026'
                : `\u672f\u8bed\u672a\u547d\u4e2d ${[...new Set((translation.termMisses || []).map(m => m.id))].length}`)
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
            h(Btn, { active: sideView === 'thumbs', onClick: () => setSideView('thumbs') }, '\u7f29\u7565\u56fe'),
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
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              notes.items.length > 0
                ? h('div', { style: { display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' } },
                  h(Btn, {
                    title: '\u628a\u6807\u6ce8\u5199\u56de PDF\uff08\u53e6\u5b58\u4e3a <\u540d\u79f0>-annotated.pdf\uff0c\u4e0d\u6539\u539f\u6587\u4ef6\uff09',
                    onClick: () => { void exportNotes() },
                    disabled: noteExport.state === 'busy',
                  }, noteExport.state === 'busy' ? '\u5bfc\u51fa\u4e2d\u2026' : '\u5bfc\u51fa\u5230 PDF'),
                  h(Btn, {
                    title: '\u628a\u6807\u6ce8\u4e0e\u8bc4\u8bba\u5bfc\u51fa\u4e3a Markdown\uff08<\u540d\u79f0>-notes.md\uff0c\u4e0e\u6e90\u6587\u6863\u540c\u76ee\u5f55\uff09',
                    onClick: () => { void exportNotesMarkdown() },
                    disabled: noteExport.state === 'busy',
                  }, '\u5bfc\u51fa\u7b14\u8bb0'),
                  noteExport.message !== ''
                    ? h('span', {
                      style: sx(S.muted, {
                        fontSize: 10,
                        wordBreak: 'break-all',
                        color: noteExport.state === 'error' ? 'var(--dsw-alias-state-error-primary, #c62828)' : undefined,
                      }),
                    }, noteExport.message)
                    : null,
                )
                : null,
              notes.items.length === 0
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
                        h(Btn, { onClick: () => { void saveNoteComment(annotation, editingNote.draft).catch(() => undefined) } }, '\u4fdd\u5b58'),
                        h(Btn, { onClick: () => setEditingNote(undefined) }, '\u53d6\u6d88'),
                      ),
                    )
                    : (annotation.comment
                      ? h('div', { style: { fontSize: 11, marginTop: 3, whiteSpace: 'pre-wrap' } }, annotation.comment)
                      : null),
                )
                }),
            )
            : null,
          sideView === 'thumbs'
            ? h(ThumbsPanel, {
              source: source,
              doc: doc,
              currentPage: currentPage,
              onJump: jumpToPage,
            })
            : null,
          sideView === 'outline'
            ? (outlineTree.length === 0
              ? h('div', { style: S.muted }, ready ? '\u8fd9\u4efd PDF \u6ca1\u6709\u4e66\u7b7e\u3002' : '\u6587\u6863\u5c31\u7eea\u540e\u663e\u793a\u76ee\u5f55\u3002')
              // The wrapper exists to own the context menu: right-clicking anywhere in
              // the tree offers expand-all / collapse-all, which is the only practical
              // way to navigate a 2,000-entry outline.
              : h('div', {
                onContextMenu: openOutlineMenu,
                title: '\u53f3\u952e\uff1a\u5168\u5c55\u5f00 / \u5168\u6536\u8d77',
                style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minHeight: 0 },
              }, outlineTree.map((node, index) => h(OutlineNode, {
                key: index,
                node: node,
                depth: 0,
                // The path is the node's address in the tree, used as the key for
                // per-row expansion overrides.
                path: String(index),
                expansion: outlineExpansion,
                onToggle: toggleOutlineNode,
                onJump: (page, title) => { void jumpToHeading(page, title) },
              }))))
            : null,
          sideView === 'search'
            ? h(SearchPanel, {
              source: source,
              onJump: jumpToPage,
              onMatches: setSearchMatches,
              onActive: setSearchHit,
            })
            : null,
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
              ready ? h('div', { style: sx(S.muted, { marginTop: 10 }) }, '\u5feb\u6377\u952e') : null,
              h('div', { style: { fontSize: 11, lineHeight: '17px', opacity: 0.8 } },
                'Ctrl+F \u641c\u7d22 \u00b7 Enter/Shift+Enter \u4e0b/\u4e0a\u4e00\u4e2a \u00b7 Esc \u5173\u95ed', h('br'),
                'j/k \u4e0b/\u4e0a\u4e00\u9875 \u00b7 n/p \u4e0b/\u4e0a\u4e00\u8282 \u00b7 Home/End \u9996/\u672b\u9875', h('br'),
                'b \u53cc\u8bed\u5bf9\u7167 \u00b7 t \u672f\u8bed \u00b7 g \u77e5\u8bc6\u5e93 \u00b7 Ctrl+=/-/0 \u653e\u5927/\u7f29\u5c0f/\u9002\u5bbd'),
              h(DiagnosticsPanel, {
                open: diagOpen,
                onToggle: () => setDiagOpen(value => !value),
              }),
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
                address: address,
                onRefJump: jumpToPage,
                onRefHover: showRefPreview,
                onRefLeave: hideRefPreview,
                active: visible.has(index),
                selection: highlight,
                searchMatches: (searchMatches.get(index + 1) || []).map((match) => ({
                  start: match.start,
                  end: match.end,
                  active: searchHit !== undefined && searchHit.page === index + 1 && searchHit.start === match.start,
                })),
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
            termMisses: translation.termMisses || [],
            textScale: textScale,
            bodySize: doc.bodyFontSize || 10.5,
            onJump: jumpToBlock,
            scrollerRef: rightRef,
            onScroll: () => {
              // A scroll caused by `syncColumns('left')` aligning the right column
              // does not make the right column the one the user is driving.
              if (Date.now() - rightProgrammaticAt.current > 120) scrollOwnerRef.current = 'right'
              syncColumns('right')
            },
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

      /**
       * Smart Jump hover preview (a one-card Portal).
       *
       * Positioned `fixed` inside the reader root so the page sheet's overflow
       * cannot clip it; the target page is fetched lazily when the card opens.
       */
      const refPreviewCard = refPreview === undefined
        ? null
        : h(RefPreview, {
          preview: refPreview,
          address: address,
          onEnter: holdRefPreview,
          onLeave: hideRefPreview,
          onClose: closeRefPreview,
          onJump: () => {
            const target = refPreview.ref.targetPage
            closeRefPreview()
            jumpToPage(target)
          },
        })

      /**
       * Outline right-click menu.
       *
       * Its own element rather than a nested popup so it is not clipped by the side
       * panel's `overflow: auto`; pointer events on it are stopped in the capture
       * phase so the outside-click dismissal above does not close it before a button
       * can act.
       */
      const outlineContextMenu = outlineMenu === undefined
        ? null
        : h('div', {
          'data-pr-outline-menu': '1',
          onPointerDown: (event) => event.stopPropagation(),
          onContextMenu: (event) => event.preventDefault(),
          style: {
            position: 'absolute',
            left: outlineMenu.x + 'px',
            top: outlineMenu.y + 'px',
            zIndex: 30,
            minWidth: 126,
            padding: 4,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            background: 'var(--dsw-alias-bg-overlay, Canvas)',
            color: 'var(--dsw-alias-label-primary, CanvasText)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))',
            borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,.26)',
          },
        },
          h('button', {
            type: 'button',
            onClick: () => applyExpansion('all'),
            style: { textAlign: 'left', padding: '4px 8px', fontSize: 12, borderRadius: 5 },
            className: 'pr-btn',
          }, '\u5168\u5c55\u5f00'),
          h('button', {
            type: 'button',
            onClick: () => applyExpansion('none'),
            style: { textAlign: 'left', padding: '4px 8px', fontSize: 12, borderRadius: 5 },
            className: 'pr-btn',
          }, '\u5168\u6536\u8d77'),
        )

      return h('div', { ref: rootRef, className: 'pr-root', style: S.root },
        toolbar,
        h('div', { style: sx(S.main, { flex: '1 1 auto' }) },
          sidePanel,
          h('div', {
            ref: paneRef,
            style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', position: 'relative' },
          }, content, selectionBar),
        ),
        outlineContextMenu,
        refPreviewCard,
      )
    }


export { ReaderContent }
