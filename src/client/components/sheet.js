/**
 * One page sheet: page image, the invisible word layer that makes text
 * selectable, our own selection bands, and annotation highlights with their
 * comment card.
 */
import { React, h } from '../rt.js'
import { Btn } from './common.js'
import { usePageImage, usePageModel, usePageRefs } from '../hooks.js'
import { HIGHLIGHT_COLORS, HIGHLIGHT_GROUP_OPACITY, S } from '../styles.js'
import { clamp, mergeRectRows, rangeRects, sx, wordRangeForOffsets, buildRefLookup } from '../utils.js'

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

      /**
       * Dismiss the hover card when the click lands anywhere else.
       *
       * Without this the card stayed until the pointer went back over the highlight
       * — clicking the page, another highlight, or empty space did nothing. An open
       * editor is deliberately *not* dismissed, so a click outside cannot throw away
       * a half-written comment; Esc and 取消 close it.
       */
      React.useEffect(() => {
        if (hovered === undefined) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (target !== null && typeof target.closest === 'function') {
            // The card and the highlight rects handle their own clicks.
            if (target.closest('[data-pr-card]') !== null) return
            if (target.closest('[data-pr-ann]') !== null) return
          }
          if (editing !== undefined) return
          setHovered(undefined)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [hovered, editing])

      if (annotations.length === 0) return null

      const beginEdit = (annotation) => {
        setEditing(annotation.id)
        setDraft(annotation.comment || '')
        setHovered(annotation.id)
      }

      const commit = async (annotation) => {
        if (props.onComment) {
          try {
            await props.onComment(annotation, draft)
          } catch {
            // The save failed (already reported): keep the editor open with the
            // draft so the reviewer can retry instead of losing what they typed.
            return
          }
        }
        setEditing(undefined)
      }

      return h('div', {
        style: { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none', zIndex: 4 },
      },
      // Highlights live in one wrapper whose transparency is applied to the whole
      // group. Each band inside is a fully opaque colour, so two annotations that
      // overlap paint the same shade as one — per-band alpha used to multiply and
      // leave a visibly darker patch wherever they crossed.
      h('div', {
        style: {
          position: 'absolute', left: 0, top: 0, right: 0, bottom: 0,
          opacity: HIGHLIGHT_GROUP_OPACITY,
          // Hit testing must not go through the group: the bands below re-enable it
          // individually so only actual highlights are clickable.
          pointerEvents: 'none',
          zIndex: 0,
        },
      }, annotations.map((annotation) => {
        const palette = HIGHLIGHT_COLORS[annotation.color] || HIGHLIGHT_COLORS.yellow
        const rects = mergeRectRows(annotation.rects || [])
        if (rects.length === 0) return null
        const isActive = hovered === annotation.id || editing === annotation.id
        return rects.map((rect, rectIndex) => h('div', {
          key: annotation.id + '-r' + rectIndex,
          'data-pr-ann': annotation.id,
          onMouseEnter: () => setHovered(annotation.id),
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
            // A saturated solid, not a more opaque one: the group opacity is fixed,
            // so hovering changes hue intensity instead of stacking alpha.
            background: isActive ? palette.solidHover : palette.solid,
            borderRadius: 1,
            pointerEvents: 'auto',
            cursor: 'pointer',
          },
        }))
      })),
      annotations.map((annotation) => {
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

        return h('div', { key: annotation.id },
          // The note marker used to sit on top of the text it annotates. It is now
          // invisible until the highlight is hovered, which keeps the page legible
          // while still advertising that a comment exists.
          h('button', {
            key: 'marker',
            type: 'button',
            'data-pr-ann': annotation.id,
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
              background: annotation.comment ? palette.solid : 'rgba(255,255,255,.92)',
              color: annotation.comment ? '#fff' : palette.line,
              fontSize: 9, lineHeight: '13px', textAlign: 'center',
              cursor: 'pointer',
              // Hidden and inert until the highlight is hovered: it must never hide
              // the text underneath, nor swallow a click meant for the page.
              opacity: isHovered || isEditing ? 1 : 0,
              pointerEvents: isHovered || isEditing ? 'auto' : 'none',
              transition: 'opacity .1s ease',
              zIndex: 6,
            },
          }, '\u25ad'),
          cardVisible
            ? h('div', {
              key: 'card',
              'data-pr-card': '1',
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
                  h(Btn, { onClick: () => { void commit(annotation) } }, '\u4fdd\u5b58'),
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
      // Smart Jump: references on this page that resolve to a real target.
      const refs = usePageRefs(props.address, page, active && props.refJumpEnabled !== false && source !== undefined && source.kind === 'host')
      /** Word index -> reference covering it. A word belongs to at most one. */
      const refForWord = buildRefLookup(refs)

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
              // A word that is part of a resolvable reference becomes clickable.
              // Only a plain click jumps: a drag ends with a non-collapsed
              // selection, so selecting a sentence that ends on "Table 10" does
              // not navigate away.
              const ref = refForWord.get(wordIndex)
              return h('span', {
                key: wordIndex + ':' + retry,
                'data-w': word.i,
                'data-page': page,
                'data-ref': ref === undefined ? undefined : ref.kind,
                title: ref === undefined
                  ? undefined
                  : `${ref.label} \u2192 p.${ref.targetPage}${ref.targetTitle ? ' \u00b7 ' + ref.targetTitle : ''}`,
                onClick: ref === undefined
                  ? undefined
                  : (event) => {
                    const selection = window.getSelection()
                    if (selection !== null && selection !== undefined && !selection.isCollapsed) return
                    event.stopPropagation()
                    if (props.onRefJump !== undefined) props.onRefJump(ref.targetPage, ref.label)
                  },
                // Hover shows a small preview card (target page + text). The reader
                // debounces show/hide so moving across the words of one label does
                // not flicker.
                onMouseEnter: ref === undefined || props.onRefHover === undefined
                  ? undefined
                  : (event) => props.onRefHover(ref, event.currentTarget.getBoundingClientRect()),
                onMouseLeave: ref === undefined || props.onRefLeave === undefined ? undefined : () => props.onRefLeave(),
                style: sx(S.word, {
                  left: (b[0] * width).toFixed(2) + 'px',
                  top: (b[1] * cssHeight).toFixed(2) + 'px',
                  width: wordWidth.toFixed(2) + 'px',
                  height: wordHeight.toFixed(2) + 'px',
                  fontSize: Math.round(wordHeight) + 'px',
                  lineHeight: Math.round(wordHeight) + 'px',
                  cursor: ref === undefined ? undefined : 'pointer',
                  textDecoration: ref === undefined ? undefined : 'underline',
                  textDecorationColor: ref === undefined ? undefined : 'rgba(64,128,255,.75)',
                  textUnderlineOffset: ref === undefined ? undefined : '2px',
                }),
              }, word.t)
            }),
          )
          : null,
        // Search matches, drawn under the selection so a selection stays readable.
        // All hits on the page are painted, the active one more strongly, which is
        // what makes "next / previous" legible at a glance.
        words !== undefined && Array.isArray(props.searchMatches) && props.searchMatches.length > 0
          ? h('div', { style: { position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 1 } },
            props.searchMatches.map((match, matchIndex) => {
              const range = wordRangeForOffsets(words, match.start, match.end)
              return rangeRects(words, range.fromWord, range.toWord).map((rect, rectIndex) => h('div', {
                key: 'm' + matchIndex + '-' + rectIndex,
                style: {
                  position: 'absolute',
                  left: (rect[0] * width).toFixed(2) + 'px',
                  top: (rect[1] * cssHeight).toFixed(2) + 'px',
                  width: Math.max(2, (rect[2] - rect[0]) * width).toFixed(2) + 'px',
                  height: Math.max(2, (rect[3] - rect[1]) * cssHeight).toFixed(2) + 'px',
                  background: match.active ? 'rgba(255,150,0,.55)' : 'rgba(255,214,0,.42)',
                  boxShadow: match.active ? '0 0 0 1px rgba(214,120,0,.9)' : 'none',
                  borderRadius: 2,
                },
              }))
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


export { AnnotationLayer, PageSheet }
