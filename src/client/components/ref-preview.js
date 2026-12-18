/**
 * Smart Jump hover preview (a one-card Portal).
 *
 * Sioyek shows the target of a reference in a second pane; the useful part of
 * that idea is seeing what "Figure 8" or "9.4.6" actually says before leaving the
 * sentence you are reading. This is the same idea reduced to one small card over
 * the reference: the target page miniature, the target block's text (caption,
 * clause or heading), and a button to jump there.
 */
import { React, h } from '../rt.js'
import { api } from '../api.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

/** Preview images and text are cached per target so re-hovering is instant. */
const PREVIEW_CACHE = new Map()

/**
 * Load one preview target: the page image (110 dpi) and the target block's text.
 * @param address - document address.
 * @param preview - `{ targetPage, targetBlockId, targetTitle }`.
 * @returns `{ image: blob | undefined, text: string }`.
 */
async function loadPreview(address, preview) {
  const page = preview.targetPage
  const key = `${address}|${page}|${preview.targetBlockId || ''}`
  const cached = PREVIEW_CACHE.get(key)
  if (cached !== undefined) return cached
  const [modelReply, imageBlob] = await Promise.all([
    api.get('/api/model', { address: address, pages: page }).catch(() => undefined),
    api.fetchAuthed(api.pageUrl(address, page, 110))
      .then(response => (response.ok ? response.blob() : undefined))
      .catch(() => undefined),
  ])
  const model = modelReply && modelReply.pages ? modelReply.pages[0] : undefined
  const blocks = (model && model.blocks) || []
  let target
  if (preview.targetBlockId) target = blocks.find(block => block.id === preview.targetBlockId)
  if (target === undefined) {
    // A section reference has no block id: the first heading on the page is the
    // best description of where the reference lands.
    target = blocks.find(block => block.kind === 'heading') || blocks.find(block => String(block.text || '').trim() !== '')
  }
  let text = target && target.text ? String(target.text).trim() : ''
  if (text === '' && preview.targetTitle) text = String(preview.targetTitle)
  const value = { image: imageBlob, text: text.slice(0, 420) }
  PREVIEW_CACHE.set(key, value)
  // Keep the cache bounded: a long reading session can touch many targets.
  if (PREVIEW_CACHE.size > 60) {
    const first = PREVIEW_CACHE.keys().next()
    if (!first.done) PREVIEW_CACHE.delete(first.value)
  }
  return value
}

/**
 * The preview card. Positioned `fixed` from the hovered word's viewport rect.
 */
function RefPreview(props) {
  const preview = props.preview
  const ref = preview.ref
  const [state, setState] = React.useState({ status: 'loading', text: '', url: undefined })
  React.useEffect(() => {
    let cancelled = false
    let objectUrl
    setState({ status: 'loading', text: '', url: undefined })
    void (async () => {
      try {
        const loaded = await loadPreview(props.address, ref)
        if (cancelled) return
        if (loaded.image !== undefined && typeof URL !== 'undefined' && URL.createObjectURL) {
          objectUrl = URL.createObjectURL(loaded.image)
        }
        if (cancelled) {
          if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
          return
        }
        setState({ status: 'ready', text: loaded.text, url: objectUrl })
      } catch {
        if (!cancelled) setState({ status: 'error', text: '', url: undefined })
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [props.address, ref.targetPage, ref.targetBlockId])

  const kindLabel = ref.kind === 'figure' ? '图' : ref.kind === 'table' ? '表' : ref.kind === 'clause' ? '条款' : '章节'
  return h('div', {
    'data-pr-ref-preview': '1',
    onMouseEnter: props.onEnter,
    onMouseLeave: props.onLeave,
    onMouseDown: (event) => event.stopPropagation(),
    onContextMenu: (event) => event.preventDefault(),
    style: {
      position: 'fixed',
      left: preview.x + 'px',
      top: preview.y + 'px',
      zIndex: 45,
      width: 300,
      maxWidth: 'calc(100vw - 16px)',
      padding: 8,
      background: 'var(--dsw-alias-bg-overlay, Canvas)',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))',
      borderRadius: 8,
      boxShadow: '0 8px 28px rgba(0,0,0,.3)',
      fontSize: 12,
      lineHeight: '17px',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
    },
  },
    h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
      h('span', { style: sx(S.badge) }, kindLabel),
      h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' } }, ref.label),
      h('span', { style: S.muted }, 'p.' + ref.targetPage),
      h('button', {
        type: 'button',
        onClick: props.onClose,
        title: '关闭预览',
        style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 12 },
      }, '\u2715'),
    ),
    state.url !== undefined
      ? h('img', {
        src: state.url,
        alt: '',
        draggable: false,
        style: {
          width: '100%',
          maxHeight: 250,
          objectFit: 'contain',
          objectPosition: 'top center',
          background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08))',
          borderRadius: 4,
          border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))',
        },
      })
      : null,
    state.status === 'loading'
      ? h('div', { style: S.muted }, '正在载入目标页\u2026')
      : null,
    state.status === 'error'
      ? h('div', { style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, '预览不可用')
      : null,
    state.text !== ''
      ? h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 110, overflow: 'hidden' } }, state.text)
      : null,
    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
      h('button', {
        type: 'button',
        onClick: props.onJump,
        style: { border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11, padding: '2px 8px', borderRadius: 5 },
      }, '\u8df3\u5230\u6b64\u9875'),
      state.text !== '' && ref.targetTitle
        ? h('span', { style: sx(S.muted, { fontSize: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }) }, ref.targetTitle)
        : null,
    ),
  )
}

export { RefPreview }
