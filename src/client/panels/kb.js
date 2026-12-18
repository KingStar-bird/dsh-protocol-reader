/**
 * Knowledge-base panel: build and manage bases.
 */
import { React, h } from '../rt.js'
import { api } from '../api.js'
import { Btn, ConfirmInline } from '../components/common.js'
import { report } from '../diagnostics.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

    /**
     * Knowledge-base panel: the current document's KB, plus all KBs on this
     * machine so they can be opened or removed.
     */
    function KbPanel(props) {
      const address = props.address
      const onOpenPath = props.onOpenPath
      const [status, setStatus] = React.useState({ status: 'loading' })
      const [list, setList] = React.useState({ items: [], root: '' })
      const [busy, setBusy] = React.useState(false)
      /** kbId awaiting an inline delete confirmation. */
      const [pendingDelete, setPendingDelete] = React.useState(undefined)
      const [error, setError] = React.useState('')
      /** Optional semantic (vector) index state for the current KB. */
      const [semantic, setSemantic] = React.useState(undefined)
      const [semanticBusy, setSemanticBusy] = React.useState(false)

      const reload = React.useCallback(async () => {
        try {
          const [nextStatus, nextList] = await Promise.all([
            address ? api.get('/api/kb/status', { address: address }) : Promise.resolve({ status: 'absent' }),
            api.get('/api/kb/list'),
          ])
          setStatus(nextStatus)
          setList({ items: nextList.items || [], root: nextList.root || '' })
          if (nextStatus && nextStatus.status === 'ready' && nextStatus.kbId) {
            try {
              const nextSemantic = await api.get('/api/kb/semantic', { kbId: nextStatus.kbId })
              setSemantic(nextSemantic && nextSemantic.ok ? nextSemantic : { available: false })
            } catch {
              setSemantic({ available: false })
            }
          } else {
            setSemantic(undefined)
          }
        } catch (caught) {
          report('kb-panel', caught)
          setError(String(caught && caught.message ? caught.message : caught))
        }
      }, [address])

      /**
       * Build the optional semantic index for the current KB. CPU-bound and
       * synchronous on the Host (a 2000-page standard takes minutes), so the
       * button stays busy until it returns; keyword search keeps working meanwhile.
       */
      const embedSemantic = async () => {
        const kbId = status && status.kbId
        if (!kbId) return
        setSemanticBusy(true)
        setError('')
        try {
          const reply = await api.postJson('/api/kb/embed', { kbId: kbId })
          if (!reply.ok) {
            setError(reply.code === 'model-missing'
              ? '\u672a\u68c0\u6d4b\u5230\u672c\u5730\u5d4c\u5165\u6a21\u578b\uff08multilingual-e5-small\uff09\uff0c\u8bf7\u5148\u5b89\u88c5\u6a21\u578b\u6587\u4ef6'
              : (reply.message || '\u8bed\u4e49\u7d22\u5f15\u6784\u5efa\u5931\u8d25'))
          }
          await reload()
        } catch (caught) {
          report('kb-semantic', caught)
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setSemanticBusy(false)
        }
      }

      React.useEffect(() => {
        let cancelled = false
        const tick = async () => {
          if (cancelled) return
          await reload()
        }
        void tick()
        return () => { cancelled = true }
      }, [reload])

      // Poll while a KB build is running — including one started by the 重建 button
      // in this already-open panel. The old loop only rescheduled itself when the
      // status it had just read was `building`; a panel opened on a ready KB had
      // stopped polling, so clicking 重建 left it showing "building" forever and
      // the finished stats / kbId never refreshed.
      React.useEffect(() => {
        if (status === undefined || status === null || status.status !== 'building') return undefined
        const timer = setTimeout(() => { void reload() }, 1200)
        return () => clearTimeout(timer)
      }, [status, reload])

      const build = async (force) => {
        if (!address) return
        setBusy(true)
        setError('')
        try {
          const reply = await api.postJson('/api/kb/build', { address: address, force: Boolean(force) })
          if (!reply.ok) setError(reply.message || reply.code || '\u5efa\u5e93\u5931\u8d25')
          setStatus({ status: 'building', progress: {} })
          await reload()
        } catch (caught) {
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setBusy(false)
        }
      }

      /**
       * Delete one knowledge base.
       *
       * This removes a directory, so it asks first and says what will be lost. The
       * previous version fired on a single click with no confirmation and no undo.
       * `path` is sent so that, when two copies of one document share a KB, only
       * this copy's registration goes and the shared directory survives.
       */
      /**
       * Delete one knowledge base, once the caller has confirmed inline.
       *
       * This removes a directory, so it still asks — but the question is rendered in
       * the panel (`ConfirmInline`) rather than through `window.confirm`, whose
       * native dialog is drawn by the desktop shell with the host application's
       * package name as its title.
       * `path` is sent so that, when two copies of one document share a KB, only
       * this copy's registration goes and the shared directory survives.
       */
      const remove = async (item) => {
        setPendingDelete(undefined)
        setBusy(true)
        setError('')
        try {
          const reply = await api.postJson('/api/kb/remove', { kbId: item.kbId, path: item.sourcePath })
          if (reply.ok === false) setError(reply.reason || reply.code || '删除失败')
          await reload()
        } catch (caught) {
          report('kb-remove', caught)
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setBusy(false)
        }
      }

      const chip = (label, value) => h('span', {
        style: sx(S.badge, { marginRight: 4, marginBottom: 4, display: 'inline-block' }),
      }, label + (value ? '\uff1a' + value : ''))

      const current = status.status
      let body = null
      if (current === 'loading') body = h('div', { style: S.muted }, '\u8bfb\u53d6\u77e5\u8bc6\u5e93\u72b6\u6001\u2026')
      else if (current === 'building') {
        const progress = status.progress || {}
        body = h('div', null,
          h('div', { style: S.muted }, `\u6b63\u5728\u5efa\u5e93\uff1a${progress.stage || 'building'}`),
          h('div', { style: S.bar }, h('div', { style: sx(S.barFill, { width: '60%' }) })),
        )
      } else if (current === 'ready') {
        const stats = status.stats || {}
        body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
            h('span', { style: { fontWeight: 600 } }, '\u5df2\u5efa\u5e93'),
            h('span', { style: S.muted }, status.kbId),
            status.fresh === false
              ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-state-warn-primary, #8a6d00)' } }, '\u6587\u6863\u5df2\u53d8\u5316\uff0c\u5efa\u8bae\u91cd\u5efa')
              : null,
          ),
          h('div', null,
            chip('\u7ae0\u8282', String(stats.sections || 0)),
            chip('\u6761\u6b3e\u6bb5\u843d', String(stats.clauses || 0)),
            chip('\u56fe', String(stats.figures || 0)),
            chip('\u8868', String(stats.tables || 0)),
            chip('\u672f\u8bed', String(stats.glossary || 0)),
          ),
          status.profile
            ? h('div', { style: { fontSize: 11, lineHeight: '17px' } },
              h('div', { style: S.muted }, '\u8bc6\u522b\u5230\u7684\u6587\u6863\u7ea6\u5b9a'),
              h('div', null, '\u6761\u6b3e\u53f7\uff1a' + ((status.profile.clauseIds || []).join(', ') || '\u672a\u8bc6\u522b')),
              h('div', null, '\u4e49\u52a1\u8bcd\uff1a' + ((status.profile.normativeWords || []).join(', ') || '\u672a\u8bc6\u522b')),
              h('div', null, '\u56fe\u6ce8\uff1a' + (status.profile.figureCaption || '\u672a\u8bc6\u522b') + ' \u00b7 \u8868\u6ce8\uff1a' + (status.profile.tableCaption || '\u672a\u8bc6\u522b')),
              h('div', null, '\u672f\u8bed\u7ae0\uff1a' + (status.profile.glossary || '\u672a\u8bc6\u522b')),
            )
            : null,
          h('div', { style: { display: 'flex', gap: 4 } },
            h(Btn, { onClick: () => { void build(true) }, disabled: busy || semanticBusy }, '\u91cd\u5efa'),
          ),
          h('div', { style: { fontSize: 11, lineHeight: '17px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))', paddingTop: 6 } },
            h('div', { style: S.muted }, '\u8bed\u4e49\u7d22\u5f15\uff08\u53ef\u9009\uff1a\u7528\u4e8e\u540c\u4e49\u6539\u5199\u4e0e\u8de8\u8bed\u8a00\u53ec\u56de\uff0c\u4e0e\u5173\u952e\u8bcd\u68c0\u7d22 RRF \u878d\u5408\uff09'),
            semantic === undefined
              ? h('div', { style: S.muted }, '\u8bfb\u53d6\u4e2d\u2026')
              : semantic.available === true && semantic.stale !== true
                ? h('div', null, `\u5df2\u5c31\u7eea \u00b7 ${semantic.clauses} \u6761 \u00b7 ${semantic.dim} \u7ef4 \u00b7 ${semantic.model || 'embedding'}`)
                : h('div', { style: S.muted },
                  semantic.stale === true
                    ? '\u5df2\u8fc7\u671f\uff08\u77e5\u8bc6\u5e93\u91cd\u5efa\u8fc7\uff09\uff0c\u9700\u8981\u91cd\u5efa'
                    : semantic.modelPresent === false
                      ? '\u672a\u6784\u5efa \u00b7 \u672a\u68c0\u6d4b\u5230\u672c\u5730\u5d4c\u5165\u6a21\u578b\uff0c\u53ea\u80fd\u5173\u952e\u8bcd\u68c0\u7d22'
                      : '\u672a\u6784\u5efa\uff08\u4e0d\u5f71\u54cd\u5173\u952e\u8bcd\u68c0\u7d22\uff09'),
            h('div', { style: { display: 'flex', gap: 4, marginTop: 4, alignItems: 'center' } },
              h(Btn, {
                onClick: () => { void embedSemantic() },
                disabled: busy || semanticBusy || (semantic !== undefined && semantic.modelPresent === false),
                title: '\u628a\u5f53\u524d\u77e5\u8bc6\u5e93\u7684\u6761\u6b3e\u9010\u6761\u5411\u91cf\u5316\uff08\u672c\u5730 CPU \u8ba1\u7b97\uff0c\u5343\u9875\u6587\u6863\u7ea6 5\u5206\u949f\uff09\uff1b\u5b8c\u6210\u540e protocol_kb \u7684 hybrid \u67e5\u8be2\u5373\u53ef\u7528',
              }, semanticBusy ? '\u8bed\u4e49\u7d22\u5f15\u6784\u5efa\u4e2d\u2026\uff08\u5927\u6587\u6863\u7ea6 5 \u5206\u949f\uff09' : (semantic !== undefined && semantic.available === true && semantic.stale !== true ? '\u91cd\u5efa\u8bed\u4e49\u7d22\u5f15' : '\u6784\u5efa\u8bed\u4e49\u7d22\u5f15')),
            ),
          ),
        )
      } else {
        body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: S.muted },
            current === 'failed'
              ? '\u4e0a\u6b21\u5efa\u5e93\u5931\u8d25' + (status.error ? '\uff1a' + status.error : '')
              : '\u8fd9\u4e2a\u6587\u6863\u8fd8\u6ca1\u6709\u77e5\u8bc6\u5e93'),
          h('div', { style: { display: 'flex', gap: 4 } },
            h(Btn, { onClick: () => { void build(false) }, disabled: busy || semanticBusy || !address }, busy ? '\u5efa\u5e93\u4e2d\u2026' : '\u4e3a\u5f53\u524d\u6587\u6863\u5efa\u5e93'),
          ),
          h('div', { style: S.muted }, '\u5efa\u5e93\u4f1a\u81ea\u52a8\u8bc6\u522b\u8fd9\u4efd\u6807\u51c6\u7684\u6761\u6b3e\u53f7\u3001\u56fe\u8868\u6807\u6ce8\u3001\u4e49\u52a1\u8bcd\u4e0e\u672f\u8bed\u7ae0\uff0c\u4e0d\u9650\u5b9a\u4e8e\u67d0\u4e00\u4e2a\u6807\u51c6\u3002'),
        )
      }

      const listRows = (list.items || []).map((item) => h('div', {
        key: item.kbId,
        style: {
          border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))',
          borderRadius: 6,
          padding: '4px 6px',
          marginBottom: 6,
        },
      },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
          h('span', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || item.kbId),
          h('div', { style: S.spacer }),
          h('button', {
            type: 'button',
            title: '\u5728\u9605\u8bfb\u5668\u4e2d\u6253\u5f00\u6e90\u6587\u6863',
            onClick: () => onOpenPath(item.sourcePath),
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 },
          }, '\u6253\u5f00'),
          h('button', {
            type: 'button',
            title: '\u5220\u9664\u77e5\u8bc6\u5e93',
            disabled: busy || semanticBusy,
            onClick: () => setPendingDelete(pendingDelete === item.kbId ? undefined : item.kbId),
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 },
          }, '\u2715'),
        ),
        pendingDelete === item.kbId
          ? h(ConfirmInline, {
            message: item.sharedWith > 0
              ? '\u53e6\u4e00\u4efd\u540c\u5185\u5bb9\u6587\u6863\u4ecd\u5728\u7528\uff0c\u53ea\u5220\u8fd9\u6761\u6ce8\u518c\uff0c\u76ee\u5f55\u4fdd\u7559\u3002'
              : `\u5220\u9664\u76ee\u5f55\uff1a${item.kbDir || item.kbId}`,
            confirmLabel: '\u5220\u9664',
            onConfirm: () => { void remove(item) },
            onCancel: () => setPendingDelete(undefined),
          })
          : null,
        h('div', { style: sx(S.muted, { fontSize: 11, wordBreak: 'break-all' }) }, item.sourcePath || ''),
        h('div', { style: sx(S.muted, { fontSize: 11 }) },
          `${item.pages || '?'} pages \u00b7 ${item.stats ? item.stats.clauses : '?'} clauses`
          + (item.sharedWith > 0 ? ` \u00b7 \u4e0e\u53e6\u5916 ${item.sharedWith} \u4efd\u540c\u5185\u5bb9\u6587\u6863\u5171\u7528` : '')
          + (item.available ? '' : ' \u00b7 \u76ee\u5f55\u7f3a\u5931')
          + (item.sourceExists ? '' : ' \u00b7 \u6e90\u6587\u4ef6\u4e0d\u5b58\u5728')),
      ))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', null,
          h('div', { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, '\u5f53\u524d\u6587\u6863'),
          body,
        ),
        error ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, error) : null,
        h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))', paddingTop: 6 } },
          h('div', { style: sx(S.muted, { fontWeight: 600, marginBottom: 4 }) }, `\u5168\u90e8\u77e5\u8bc6\u5e93\uff08${(list.items || []).length}\uff09`),
          listRows.length > 0 ? listRows : h('div', { style: S.muted }, '\u8fd8\u6ca1\u6709\u4efb\u4f55\u77e5\u8bc6\u5e93\u3002'),
          list.root ? h('div', { style: sx(S.muted, { fontSize: 10, marginTop: 4, wordBreak: 'break-all' }) }, list.root) : null,
        ),
      )
    }


export { KbPanel }
