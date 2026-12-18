/**
 * The floating bar that appears over a selection.
 */
import { React, h } from '../rt.js'
import { Btn } from './common.js'
import { HIGHLIGHT_COLORS, S } from '../styles.js'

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


export { SelectionBar }
