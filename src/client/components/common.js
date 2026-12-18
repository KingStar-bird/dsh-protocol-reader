/**
 * Small shared components.
 */
import { React, h } from '../rt.js'
import { report } from '../diagnostics.js'
import { S } from '../styles.js'
import { clamp, sx } from '../utils.js'

    // ------------------------------------------------------------- components
    /** One toolbar button. */
    /**
     * One toolbar button.
     *
     * Visual state lives in CSS classes (`.pr-btn`, `.pr-btn--active`): hover and
     * `:focus-visible` cannot be expressed with inline styles, and giving every
     * button a permanent border made idle controls look selected.
     */
    function Btn(props) {
      return h('button', {
        type: 'button',
        className: props.active === true ? 'pr-btn pr-btn--active' : 'pr-btn',
        title: props.title,
        onClick: props.onClick,
        disabled: props.disabled,
        style: props.style,
      }, props.children)
    }


    /** A non-ready document state: building progress, unsupported, or failure. */
    function StatusCard(props) {
      const doc = props.doc
      if (doc.status === 'loading') {
        return h('div', { style: S.card }, h('div', { style: { fontWeight: 600 } }, '\u6b63\u5728\u8fde\u63a5\u6587\u6863\u670d\u52a1\u2026'))
      }
      if (doc.status === 'building') {
        const progress = doc.progress || {}
        const pages = progress.pages || 0
        const done = progress.page || 0
        const percent = pages > 0 ? Math.round((done / pages) * 100) : 0
        return h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '\u6b63\u5728\u89e3\u6790\u6587\u6863\u2026'),
          h('div', { style: S.muted }, pages > 0 ? `\u5df2\u5904\u7406 ${done} / ${pages} \u9875` : '\u6b63\u5728\u8bfb\u53d6 PDF \u76ee\u5f55\u4e0e\u5b57\u4f53\u2026'),
          h('div', { style: S.bar }, h('div', { style: sx(S.barFill, { width: percent + '%' }) })),
          h('div', { style: sx(S.muted, { marginTop: 8 }) },
            '\u9996\u6b21\u6253\u5f00\u9700\u8981\u5efa\u7acb\u9875/\u8bcd/\u5757\u6a21\u578b\uff081981 \u9875\u7ea6 45 \u79d2\uff09\uff0c\u4e4b\u540e\u6253\u5f00\u662f\u6beb\u79d2\u7ea7\u3002'),
        )
      }
      const reasons = {
        unresolved: '\u65e0\u6cd5\u89e3\u6790\u8fd9\u4e2a\u6587\u4ef6\u5730\u5740',
        'unsupported-format': '\u4e0d\u652f\u6301\u7684\u683c\u5f0f\uff08Host \u652f\u6301 PDF/DOCX/DOC\uff0cpdf.js \u53ea\u652f\u6301 PDF\uff09',
        'converter-unavailable': '\u672c profile \u672a\u6302\u8f7d Office \u8f6c\u6362\u5668\uff0cDOCX \u65e0\u6cd5\u8f6c\u4e3a PDF',
        'conversion-failed': 'DOCX \u8f6c PDF \u5931\u8d25',
        'missing-file': '\u6e90\u6587\u4ef6\u4e0d\u53ef\u8bfb\u6216\u5df2\u88ab\u79fb\u52a8',
        'not-a-file': '\u8fd9\u4e2a\u5730\u5740\u4e0d\u662f\u666e\u901a\u6587\u4ef6',
        'no-address': '\u6ca1\u6709\u62ff\u5230\u6587\u4ef6\u5730\u5740\uff08\u5df2\u81ea\u52a8\u4e0a\u62a5\u6807\u7b7e\u9875\u53c2\u6570\u5f62\u72b6\uff09',
        error: '\u8bfb\u53d6\u6587\u6863\u5931\u8d25',
        failed: '\u89e3\u6790\u6587\u6863\u5931\u8d25',
      }
      const reason = reasons[doc.status] || doc.status
      return h('div', { style: S.card },
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, reason),
        doc.resolved && doc.resolved.resolvedPath
          ? h('div', { style: sx(S.muted, { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', wordBreak: 'break-all' }) }, doc.resolved.resolvedPath)
          : null,
        doc.resolved && doc.resolved.reason
          ? h('div', { style: sx(S.muted, { marginTop: 4 }) }, '\u539f\u56e0\uff1a' + doc.resolved.reason)
          : null,
        doc.message ? h('div', { style: sx(S.muted, { marginTop: 4 }) }, doc.message) : null,
        doc.error
          ? h('div', { style: sx(S.muted, { marginTop: 4, color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, doc.error)
          : null,
      )
    }


    /** One page-number box: edits locally, commits on Enter or blur. */
    function PageBox(props) {
      const page = props.page
      const pages = props.pages
      const onJump = props.onJump
      const [draft, setDraft] = React.useState(String(page))
      React.useEffect(() => { setDraft(String(page)) }, [page])
      const commit = () => {
        const value = Number.parseInt(draft, 10)
        if (Number.isFinite(value)) onJump(clamp(value, 1, pages))
        else setDraft(String(page))
      }
      return h('input', {
        style: S.pageInput,
        value: draft,
        inputMode: 'numeric',
        title: '\u5f53\u524d\u9875 / \u603b\u9875\u6570',
        onChange: (event) => setDraft(event.target.value.replace(/[^0-9]/g, '')),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter') { commit(); event.currentTarget.blur() }
          else if (event.key === 'Escape') { setDraft(String(page)); event.currentTarget.blur() }
        },
      })
    }


    /** Report the body's prop shape once, so a contract mismatch is diagnosable. */
    const SHAPE_REPORTED = { done: false }

    function reportShapeOnce(props) {
      if (SHAPE_REPORTED.done) return
      SHAPE_REPORTED.done = true
      try {
        const shape = {
          keys: props ? Object.keys(props).slice(0, 40) : null,
          hooks: props && props.hooks ? Object.keys(props.hooks) : null,
          sessionId: typeof (props && props.sessionId),
          tabKeys: props && props.tab ? Object.keys(props.tab) : null,
        }
        report('props-shape', new Error(JSON.stringify(shape)))
      } catch (error) {
        report('props-shape', error)
      }
    }


    /**
     * Resolve the tab's content address across the shapes a body may receive.
     *
     * The documented path is `props.hooks.tabInfo().tab.navigation.address`; the
     * alternatives are cheap insurance against a different injection shape, and
     * the first one that yields a string wins (a stable choice per mount).
     */
    function resolveTabAddress(props) {
      const hooks = props && props.hooks
      const readers = [hooks && hooks.tabInfo, props && props.useTabInfo, props && props.tabInfo]
      for (let index = 0; index < readers.length; index += 1) {
        const reader = readers[index]
        if (typeof reader !== 'function') continue
        try {
          const info = reader()
          const tab = info && info.tab
          const address = tab && ((tab.navigation && tab.navigation.address) || tab.contentId || tab.address)
          if (typeof address === 'string' && address !== '') return { address, info }
        } catch (error) {
          report('tab-info', error, 'reader#' + index)
        }
      }
      const direct = props && ((props.tab && (props.tab.contentId || props.tab.address)) || props.contentId)
      if (typeof direct === 'string' && direct !== '') return { address: direct, info: undefined }
      return { address: '', info: undefined }
    }


/**
 * Inline two-button confirmation for a destructive action.
 *
 * Used instead of `window.confirm` because the native dialog is rendered by the
 * desktop shell and appears titled after the host application's package name — it
 * looks like a crash report, not part of the reader. An inline row keeps the
 * question next to the thing it is about, and lets the reader answer it without
 * leaving the page.
 * @param props - `{ message, confirmLabel, onConfirm, onCancel }`.
 */
function ConfirmInline(props) {
  return h('div', {
    style: {
      display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap',
      padding: '3px 5px', marginTop: 4, borderRadius: 5,
      background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
      fontSize: 11,
    },
  },
    h('span', null, props.message),
    h('div', { style: { flex: '1 1 auto' } }),
    h(Btn, { onClick: props.onConfirm }, props.confirmLabel || '\u5220\u9664'),
    h(Btn, { onClick: props.onCancel }, '\u53d6\u6d88'),
  )
}

export { Btn, ConfirmInline, StatusCard, PageBox, SHAPE_REPORTED, reportShapeOnce, resolveTabAddress }
