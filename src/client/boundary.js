/**
 * Render-error boundary: shows the failure instead of blanking the panel.
 *
 * The class is created on first render rather than at module load: extending
 * `React.Component` at module scope would run before the entry has bound React,
 * because ES module evaluation happens before the loader's `factory` body.
 */
import { h, React } from './rt.js'
import { report } from './diagnostics.js'
import { S } from './styles.js'
import { sx } from './utils.js'

/** Created once, after React is bound. */
let BoundaryClass

/**
 * Wrap children so a render failure becomes a readable card.
 * @param props - `{ children }`.
 * @returns the boundary element.
 */
export function Boundary(props) {
  if (BoundaryClass === undefined) {
    BoundaryClass = class extends React.Component {
      constructor(innerProps) {
        super(innerProps)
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
  }
  return h(BoundaryClass, props)
}
