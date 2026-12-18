/**
 * The bilingual column, laid out at the original page geometry.
 */
import { h } from '../rt.js'
import { COLUMN_INSET, PAGE_GAP } from '../constants.js'
import { LAYOUT_REPORTED, report } from '../diagnostics.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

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
      /** Blocks whose translation ignored a confirmed term, keyed by block id. */
      const termMisses = props.termMisses instanceof Map
        ? props.termMisses
        : new Map(Object.entries(props.termMisses || {}))
      const naturalHeight = Math.round(sheetWidth * (size[1] / size[0]))
      const scale = sheetWidth / Math.max(1, size[0])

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

      // Reported after `rows` exists: the diagnostic used to reference it from
      // above its declaration, so the ReferenceError was swallowed by the catch
      // and layout was never actually reported.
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
          const misses = termMisses.get(row.block.id) || []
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
              // A translation that ignored a confirmed term is marked, so the
              // warning in the toolbar has something to point at.
              boxShadow: misses.length > 0 ? 'inset 2px 0 0 var(--dsw-alias-state-warn-primary, #d9a400)' : undefined,
              paddingLeft: misses.length > 0 ? 4 : undefined,
            },
            onClick: () => onJump(row.block.page, row.block.id),
            title: `p.${row.block.page}${row.block.section ? ' \u00b7 ' + row.block.section : ''}`
              + (misses.length > 0 ? `\n\u672f\u8bed\u672a\u547d\u4e2d\uff1a${misses.map(m => `${m.en} \u2192 ${m.zh}`).join('\uff1b')}` : ''),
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
      // id -> [{en, zh}] for the blocks in this window that ignored a glossary term.
      const missesById = new Map()
      for (const miss of (props.termMisses || [])) {
        if (!missesById.has(miss.id)) missesById.set(miss.id, [])
        missesById.get(miss.id).push(miss)
      }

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
            termMisses: missesById,
            textScale: textScale,
            bodySize: bodySize,
            onJump: onJump,
          }))),
        ),
      )
    }


export { TranslationPage, TranslationColumn }
