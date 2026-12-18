/**
 * Structured explanation card.
 */
import { h } from '../rt.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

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


export { ExplainCard }
