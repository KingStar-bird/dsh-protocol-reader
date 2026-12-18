/**
 * Page thumbnails: a virtualized strip of every page, with section boundaries
 * marked, so a 2000-page standard can be navigated by sight instead of by typing
 * a page number.
 */
import { React, h } from '../rt.js'
import { usePageImage } from '../hooks.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

/** Thumbnail width in CSS pixels; ~8 KB at 40 dpi. */
const THUMB_WIDTH = 104
/** Vertical space a row adds for its page label. */
const LABEL_HEIGHT = 16
/** Extra rows rendered above and below the viewport. */
const OVERSCAN = 4

/** One thumbnail image, fetched as a blob (an <img src> to the shell origin never fires). */
function ThumbImage(props) {
  const image = usePageImage(props.source, props.page, 26, true, 0)
  if (image.status === 'ready' && image.url !== undefined) {
    return h('img', {
      src: image.url,
      alt: '',
      draggable: false,
      decoding: 'async',
      style: { width: '100%', display: 'block', borderRadius: 2 },
    })
  }
  return h('div', {
    style: {
      width: '100%',
      height: props.height,
      borderRadius: 2,
      background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.18))',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: 10,
      color: 'var(--dsw-alias-label-secondary, rgba(160,160,160,.9))',
    },
  }, image.status === 'error' ? '\u2715' : String(props.page))
}

/**
 * The strip.
 *
 * Row heights come from each page's aspect ratio, so the scrollbar is honest even
 * with mixed page sizes. Only the visible rows are mounted, which is what keeps a
 * 2000-page document from creating 2000 images at once.
 */
function ThumbsPanel(props) {
  const source = props.source
  const doc = props.doc
  const currentPage = props.currentPage
  const onJump = props.onJump
  const scrollerRef = React.useRef(null)
  const [viewport, setViewport] = React.useState({ top: 0, height: 480 })

  const pages = doc.pages || 0
  const sizes = doc.pageSizes || []

  // Cumulative offsets: `starts[i]` is where page i+1 (0-based i) begins.
  const geometry = React.useMemo(() => {
    const starts = new Array(pages)
    const heights = new Array(pages)
    let offset = 0
    for (let index = 0; index < pages; index += 1) {
      const size = sizes[index] || sizes[0] || [612, 792]
      const aspect = size[1] > 0 && size[0] > 0 ? size[1] / size[0] : 792 / 612
      const height = Math.round(THUMB_WIDTH * aspect) + LABEL_HEIGHT
      starts[index] = offset
      heights[index] = height
      offset += height + 6
    }
    return { starts: starts, heights: heights, total: offset }
  }, [pages, sizes])

  // page -> the title of the section that starts there, so chapter breaks are
  // visible in the strip without consulting the outline panel.
  const sectionAt = React.useMemo(() => {
    const map = new Map()
    for (const row of doc.outline || []) {
      if (row.level === undefined || row.level > 2) continue
      if (!map.has(row.page)) map.set(row.page, String(row.title || '').slice(0, 48))
    }
    return map
  }, [doc.outline])

  React.useEffect(() => {
    const node = scrollerRef.current
    if (node === null) return undefined
    const measure = () => setViewport({ top: node.scrollTop, height: node.clientHeight || 480 })
    measure()
    node.addEventListener('scroll', measure, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    if (observer !== undefined) observer.observe(node)
    return () => {
      node.removeEventListener('scroll', measure)
      if (observer !== undefined) observer.disconnect()
    }
  }, [])

  // Keep the current page visible while the document is being read.
  React.useEffect(() => {
    const node = scrollerRef.current
    if (node === null || pages === 0) return
    const index = Math.min(pages - 1, Math.max(0, currentPage - 1))
    const top = geometry.starts[index]
    const height = geometry.heights[index]
    if (top < node.scrollTop || top + height > node.scrollTop + node.clientHeight) {
      node.scrollTop = Math.max(0, top - node.clientHeight / 3)
    }
  }, [currentPage, pages, geometry])

  if (pages === 0) return h('div', { style: S.muted }, '\u6587\u6863\u5c31\u7eea\u540e\u663e\u793a\u9875\u9762\u7f29\u7565\u56fe\u3002')

  // Find the visible window by scanning the offsets (cheap: a few thousand adds).
  const first = Math.max(0, lowerBound(geometry.starts, viewport.top) - OVERSCAN)
  let last = first
  const limit = viewport.top + viewport.height
  while (last < pages && geometry.starts[last] < limit) last += 1
  last = Math.min(pages - 1, last + OVERSCAN)

  const rows = []
  for (let index = first; index <= last; index += 1) {
    const page = index + 1
    const active = page === currentPage
    const title = sectionAt.get(page)
    rows.push(h('div', {
      key: page,
      style: {
        position: 'absolute',
        top: geometry.starts[index] + 'px',
        left: 0,
        right: 0,
        height: geometry.heights[index] + 'px',
      },
    },
      title !== undefined
        ? h('div', {
          style: {
            fontSize: 10, fontWeight: 600, marginBottom: 2, whiteSpace: 'nowrap',
            overflow: 'hidden', textOverflow: 'ellipsis',
            color: 'var(--dsw-alias-label-secondary, rgba(160,160,160,.95))',
          },
        }, title)
        : null,
      h('button', {
        type: 'button',
        onClick: () => { if (onJump !== undefined) onJump(page) },
        title: `\u7b2c ${page} \u9875`,
        style: {
          appearance: 'none',
          display: 'block',
          width: THUMB_WIDTH + 'px',
          padding: 0,
          border: '1px solid ' + (active ? 'var(--dsw-alias-brand-primary, #4c8bf5)' : 'var(--dsw-alias-border-l1, rgba(127,127,127,.3))'),
          borderRadius: 3,
          background: 'transparent',
          cursor: 'pointer',
          outline: active ? '2px solid var(--dsw-alias-brand-primary, rgba(76,139,245,.55))' : 'none',
          outlineOffset: '1px',
        },
      }, h(ThumbImage, {
        source: source,
        page: page,
        height: geometry.heights[index] - LABEL_HEIGHT,
      })),
      h('div', {
        style: {
          fontSize: 10, textAlign: 'center', marginTop: 1,
          color: active ? 'var(--dsw-alias-brand-primary, #4c8bf5)' : 'var(--dsw-alias-label-secondary, rgba(160,160,160,.9))',
          fontWeight: active ? 700 : 400,
        },
      }, String(page)),
    ))
  }

  return h('div', {
    ref: scrollerRef,
    style: {
      position: 'relative',
      flex: '1 1 auto',
      minHeight: 0,
      overflowY: 'auto',
      // Slight inset so the active outline is never clipped by the scroll box.
      padding: '2px 2px 8px 2px',
      scrollbarGutter: 'stable',
    },
  }, h('div', { style: { position: 'relative', height: geometry.total + 'px' } }, rows))
}

/** First index whose offset is >= value (binary search over prefix offsets). */
function lowerBound(starts, value) {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (starts[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

export { ThumbsPanel }
