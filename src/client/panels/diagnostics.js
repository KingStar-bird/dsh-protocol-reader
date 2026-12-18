/**
 * Diagnostics: what the plugin is holding, what failed, and how fast it answered.
 *
 * Client failures are reported to the Host as they happen, but until now they were
 * only visible by curling `/api/diag`. A reader that silently degrades is worse
 * than one that shows a red dot, so both live here.
 */
import { React, h } from '../rt.js'
import { Btn } from '../components/common.js'
import { api } from '../api.js'
import { report, resourceStats } from '../diagnostics.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

/** Keys of the request log that are worth showing first. */
const SLOW_MS = 400

/** One labelled row. */
function Row(props) {
  return h('div', { style: { display: 'flex', gap: 6, fontSize: 11, lineHeight: '17px' } },
    h('span', { style: { color: 'var(--dsw-alias-label-secondary, #888)', minWidth: 74 } }, props.label),
    h('span', { style: { wordBreak: 'break-all' } }, props.children),
  )
}

/**
 * Diagnostics block for the info panel.
 * @param props - `{ open, onToggle }`.
 */
export function DiagnosticsPanel(props) {
  const [state, setState] = React.useState({ status: 'idle' })
  const [busy, setBusy] = React.useState(false)

  const load = React.useCallback(async () => {
    setBusy(true)
    try {
      const reply = await api.get('/api/diag')
      setState({
        status: 'ready',
        clientErrors: (reply && reply.clientErrors) || [],
        requests: (reply && reply.requests) || [],
        builds: (reply && reply.builds) || [],
      })
    } catch (error) {
      report('diag', error)
      setState({ status: 'error', message: String(error && error.message ? error.message : error) })
    } finally {
      setBusy(false)
    }
  }, [])

  React.useEffect(() => {
    if (props.open === true) void load()
  }, [props.open, load])

  const resources = resourceStats()
  const errors = (state.clientErrors || []).filter(entry => entry.kind !== 'stats')
  const stats = (state.clientErrors || []).filter(entry => entry.kind === 'stats')
  const slow = (state.requests || []).filter(entry => (entry.ms || 0) >= SLOW_MS).slice(-8)
  const snapshot = stats.length > 0 ? stats[stats.length - 1].extra : undefined

  return h('div', { style: { marginTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))', paddingTop: 8 } },
    h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
      h(Btn, { active: props.open === true, onClick: props.onToggle }, '\u8bca\u65ad'),
      errors.length > 0
        ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary, #e5534b)' } }, `\u26a0 ${errors.length}`)
        : null,
      h('div', { style: { flex: '1 1 auto' } }),
      props.open === true ? h(Btn, { onClick: () => { void load() }, disabled: busy }, busy ? '\u5237\u65b0\u4e2d\u2026' : '\u5237\u65b0') : null,
    ),
    props.open !== true
      ? null
      : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 } },
        h('div', null,
          h('div', { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, '\u8fd0\u884c\u65f6'),
          h(Row, { label: '\u6e32\u67d3\u6e90' }, `${resources.sources.length}/${resources.sourceLimit}` + (resources.sources.length > 0 ? `\uff08${resources.sources.map(entry => entry.kind).join(', ')}\uff09` : '')),
          h(Row, { label: '\u9875\u9762\u6a21\u578b' }, `${resources.models}/${resources.modelLimit}\uff08\u9489\u4f4f ${resources.pinned}\uff09`),
          h(Row, { label: 'pdf.js' }, resources.pdfjsLoaded ? '\u5df2\u52a0\u8f7d' : '\u672a\u52a0\u8f7d'),
          snapshot !== undefined ? h(Row, { label: '\u4e0a\u6b21\u5feb\u7167' }, String(snapshot).slice(0, 160)) : null,
        ),
        errors.length === 0
          ? h('div', { style: S.muted }, '\u65e0\u5ba2\u6237\u7aef\u9519\u8bef\u3002')
          : h('div', null,
            h('div', { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, `\u6700\u8fd1\u9519\u8bef\uff08${errors.length}\uff09`),
            errors.slice(-8).reverse().map((entry, index) => h('div', {
              key: index,
              style: { fontSize: 10.5, lineHeight: '15px', marginBottom: 3, wordBreak: 'break-word' },
            },
              h('span', { style: { color: 'var(--dsw-alias-state-error-primary, #e5534b)', fontWeight: 600 } }, `[${entry.kind}] `),
              h('span', { style: { opacity: 0.85 } }, String(entry.message || '').slice(0, 240)),
            )),
          ),
        state.status === 'error' ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, state.message) : null,
        slow.length > 0
          ? h('div', null,
            h('div', { style: sx(S.muted, { fontSize: 11, fontWeight: 600, marginBottom: 2 }) }, `\u6162\u8bf7\u6c42\uff08\u2265${SLOW_MS}ms\uff09`),
            slow.slice().reverse().map((entry, index) => h('div', {
              key: index,
              style: { fontSize: 10.5, lineHeight: '15px', opacity: 0.8 },
            }, `${entry.ms}ms  ${entry.route || entry.path || ''}`)),
          )
          : null,
        h('div', { style: { display: 'flex', gap: 4 } },
          h(Btn, {
            onClick: async () => {
              const text = JSON.stringify({
                resources: resources,
                errors: errors.slice(-8),
                slow: slow,
                builds: state.builds,
              }, null, 1)
              try {
                await navigator.clipboard.writeText(text)
              } catch {
                // Clipboard may be unavailable in the shell; the panel still shows it.
              }
            },
          }, '\u590d\u5236\u8bca\u65ad'),
        ),
      ),
  )
}
