/**
 * Terminology panel: review the document's Chinese renderings.
 */
import { React, h } from '../rt.js'
import { api } from '../api.js'
import { Btn, ConfirmInline } from '../components/common.js'
import { report } from '../diagnostics.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

    /**
     * Terminology base panel: review and fix how this document's terms are
     * rendered in Chinese.
     *
     * Confirmed terms are enforced during translation, so one edit here makes
     * every page agree — that is the whole point of the panel. Rows seeded from
     * the knowledge base arrive as candidates with an empty translation.
     */
    function TermsPanel(props) {
      const address = props.address
      const onApplied = props.onApplied
      const [state, setState] = React.useState({ status: 'loading', entries: [], stats: undefined })
      const [query, setQuery] = React.useState('')
      const [busy, setBusy] = React.useState('')
      /** English term awaiting an inline delete confirmation. */
      const [pendingDelete, setPendingDelete] = React.useState(undefined)
      const [message, setMessage] = React.useState('')
      const [draft, setDraft] = React.useState({})
      const [onlyPending, setOnlyPending] = React.useState(true)
      const [importing, setImporting] = React.useState(false)
      const [importText, setImportText] = React.useState('')

      const apply = React.useCallback((reply) => {
        if (reply === undefined || reply.ok !== true) {
          setState({ status: 'error', entries: [], stats: undefined, message: reply && (reply.message || reply.code) })
          return
        }
        // Responses that do not carry a term list (export, or an error after a
        // successful request) must not wipe the rows already on screen.
        setState((previous) => ({
          status: 'ready',
          entries: Array.isArray(reply.entries) ? reply.entries : previous.entries,
          stats: reply.stats === undefined ? previous.stats : reply.stats,
        }))
        setDraft({})
      }, [])

      const reload = React.useCallback(async () => {
        try {
          const reply = await api.get('/api/terms', { address: address })
          apply(reply)
        } catch (error) {
          report('terms', error)
          setState({ status: 'error', entries: [], stats: undefined, message: String(error && error.message ? error.message : error) })
        }
      }, [address, apply])

      React.useEffect(() => {
        if (!address) {
          setState({ status: 'no-address', entries: [], stats: undefined })
          return
        }
        void reload()
      }, [address, reload])

      const post = async (body, busyLabel) => {
        setBusy(busyLabel)
        setMessage('')
        try {
          const reply = await api.postJson('/api/terms', Object.assign({ address: address }, body))
          apply(reply)
          if (reply && reply.ok === false) setMessage(reply.message || reply.code || '\u64cd\u4f5c\u5931\u8d25')
          else if (body.action === 'generate') setMessage(`\u751f\u6210 ${reply.proposed || 0} \u6761\u5019\u9009\u8bd1\u540d`)
          else if (body.action === 'import') setMessage(`\u5bfc\u5165 ${reply.imported || 0} \u6761`)
          return reply
        } catch (error) {
          report('terms-post', error)
          setMessage(String(error && error.message ? error.message : error))
          return undefined
        } finally {
          setBusy('')
        }
      }

      /** Persist one row, and tell the reader because translation keys changed. */
      const saveRow = async (entry, patch) => {
        const next = Object.assign({}, entry, patch)
        if (next.zh !== undefined) next.zh = String(next.zh).trim()
        const reply = await post({ action: 'merge', entries: [next] }, 'save')
        if (reply && reply.ok) onApplied()
      }

      /**
       * Confirm every term that already has a Chinese name.
       *
       * Reviewing a 260-row glossary one row at a time is not review, it is typing.
       * The intended flow is: the model proposes, the reader skims, bulk-accepts,
       * then fixes the handful that are wrong.
       */
      const confirmAll = async () => {
        setBusy('confirm')
        setMessage('')
        try {
          const reply = await api.postJson('/api/terms', { address: address, action: 'confirm' })
          if (reply === undefined || reply.ok !== true) {
            setMessage((reply && (reply.message || reply.code)) || '\u786e\u8ba4\u5931\u8d25')
            return
          }
          apply(reply)
          setMessage(`\u5df2\u786e\u8ba4 ${reply.confirmed || 0} \u6761`)
          onApplied()
        } catch (error) {
          report('terms-confirm', error)
          setMessage(String(error && error.message ? error.message : error))
        } finally {
          setBusy('')
        }
      }

      /**
       * Generate Chinese for every pending term, not just one batch.
       *
       * A standards glossary runs to hundreds of entries, so making the user click
       * once per 60 was the wrong interface. This loops until nothing is pending,
       * showing progress, and stops on a stalled round so a failing model cannot
       * spin forever.
       */
      const generateAll = async () => {
        setBusy('generate')
        setMessage('')
        try {
          let previousPending
          for (let round = 0; round < 40; round += 1) {
            const reply = await api.postJson('/api/terms', { address: address, action: 'generate', limit: 60 })
            if (reply === undefined || reply.ok !== true) {
              setMessage((reply && (reply.message || reply.code)) || '\u751f\u6210\u5931\u8d25')
              return
            }
            apply(reply)
            const stats = reply.stats || {}
            const total = stats.total || 0
            const pending = stats.pending === undefined ? 0 : stats.pending
            setMessage(`\u5df2\u751f\u6210 ${total - pending} / ${total}`)
            if (pending === 0) {
              setMessage(`\u751f\u6210\u5b8c\u6210\uff1a${total} \u6761\u5168\u90e8\u6709\u4e2d\u6587\u5019\u9009`)
              return
            }
            // A round that produced nothing means the model is refusing or the
            // prompt is too large; stop rather than loop.
            if ((reply.proposed || 0) === 0 || pending === previousPending) {
              setMessage(`\u751f\u6210\u505c\u6b62\uff1a\u8fd8\u5269 ${pending} \u6761\u672a\u751f\u6210\uff0c\u53ef\u91cd\u8bd5\u6216\u624b\u52a8\u586b\u5199`)
              return
            }
            previousPending = pending
          }
        } catch (error) {
          report('terms-generate', error)
          setMessage(String(error && error.message ? error.message : error))
        } finally {
          setBusy('')
        }
      }

      const entries = state.entries || []
      const needle = query.trim().toLowerCase()
      let visible = entries
      if (needle !== '') {
        visible = visible.filter(entry => entry.en.toLowerCase().includes(needle) || String(entry.zh || '').toLowerCase().includes(needle))
      }
      if (onlyPending) visible = visible.filter(entry => entry.status !== 'confirmed' || String(entry.zh || '').trim() === '')
      const stats = state.stats

      const header = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
          h(Btn, {
            title: '\u4e3a\u6240\u6709\u8fd8\u6ca1\u6709\u4e2d\u6587\u7684\u672f\u8bed\u751f\u6210\u5019\u9009\uff08\u81ea\u52a8\u5206\u6279\u76f4\u5230\u5168\u90e8\u5b8c\u6210\uff09',
            onClick: () => { void generateAll() },
            disabled: busy !== '' || (stats !== undefined && stats.pending === 0),
          }, busy === 'generate'
            ? '\u751f\u6210\u4e2d\u2026'
            : stats !== undefined && stats.pending > 0
              ? `\u751f\u6210\u5019\u9009\uff08${stats.pending}\uff09`
              : '\u751f\u6210\u5019\u9009'),
          h(Btn, {
            // Bulk accept is the point: hundreds of proposed terms are not meant to
            // be confirmed one click at a time.
            title: '\u5c06\u6240\u6709\u5df2\u6709\u4e2d\u6587\u7684\u672f\u8bed\u4e00\u6b21\u786e\u8ba4\u751f\u6548',
            onClick: () => { void confirmAll() },
            disabled: busy !== '' || stats === undefined || (stats.candidates !== undefined && stats.candidates === 0),
          }, busy === 'confirm'
            ? '\u786e\u8ba4\u4e2d\u2026'
            : stats !== undefined && stats.candidates > 0
              ? `\u5168\u90e8\u786e\u8ba4\uff08${stats.candidates}\uff09`
              : '\u5168\u90e8\u786e\u8ba4'),
          h(Btn, {
            title: '\u628a\u77e5\u8bc6\u5e93\u4ece\u6b63\u6587\u62bd\u51fa\u7684\u672f\u8bed\u5019\u9009\uff08\u5b9a\u4e49\u53e5\u5f0f / \u7f29\u5199\u8bcd\uff09\u5408\u5e76\u8fdb\u6765',
            onClick: async () => {
              const reply = await post({ action: 'seed-auto' }, 'seed-auto')
              if (reply === undefined) return
              if (reply.ok === false) return
              setMessage(`\u4ece\u77e5\u8bc6\u5e93\u8865\u5145\u4e86 ${reply.added || 0} \u6761\u5019\u9009`)
            },
            disabled: busy !== '',
          }, busy === 'seed-auto' ? '\u8865\u5145\u4e2d\u2026' : '\u8865\u5145\u5019\u9009'),
          h(Btn, {
            title: '\u628a\u672f\u8bed\u8868\u5199\u6210 TSV\uff08\u5b58\u5728\u6587\u6863\u65c1\u8fb9\uff09',
            onClick: async () => {
              const reply = await post({ action: 'export' }, 'export')
              if (reply === undefined) return
              setMessage(reply.file && reply.file.path
                ? `\u5df2\u5199\u5165 ${reply.file.path}\uff08${reply.file.entries} \u6761\uff09`
                : '\u672a\u80fd\u5199\u5165\u6587\u4ef6\uff0c\u8bf7\u68c0\u67e5\u76ee\u5f55\u6743\u9650')
            },
          }, '\u5bfc\u51fa'),
          h(Btn, {
            title: '\u7c98\u8d34 TSV \u5185\u5bb9\u5bfc\u5165\uff08en<TAB>zh \u6bcf\u884c\u4e00\u6761\uff09',
            onClick: () => {
              setImporting(value => !value)
              setImportText('')
            },
          }, '\u5bfc\u5165'),
        ),
        importing
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('textarea', {
              style: sx(S.input, { height: 90, fontFamily: 'monospace', fontSize: 11, resize: 'vertical' }),
              placeholder: 'Queue Pair\t\u961f\u5217\u5bf9\nCompletion Queue\t\u5b8c\u6210\u961f\u5217',
              value: importText,
              onChange: event => setImportText(event.target.value),
            }),
            h('div', { style: { display: 'flex', gap: 4 } },
              h(Btn, {
                onClick: async () => {
                  if (importText.trim() === '') return
                  await post({ action: 'import', text: importText }, 'import')
                  onApplied()
                  setImporting(false)
                  setImportText('')
                },
                disabled: busy !== '',
              }, '\u786e\u8ba4\u5bfc\u5165'),
              h(Btn, { onClick: () => setImporting(false) }, '\u53d6\u6d88'),
            ),
          )
          : null,
        stats
          ? h('div', { style: sx(S.muted, { fontSize: 11 }) },
            `\u5df2\u786e\u8ba4 ${stats.confirmed} \u00b7 \u5f85\u786e\u8ba4 ${stats.candidates} \u00b7 \u751f\u6548 ${stats.active}`
            + (stats.seededFromKb ? ' \u00b7 \u6765\u81ea\u77e5\u8bc6\u5e93' : ''))
          : null,
        h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
          h('input', {
            style: sx(S.input, { flex: '1 1 auto' }),
            placeholder: '\u68c0\u7d22\u672f\u8bed\u2026',
            value: query,
            onChange: event => setQuery(event.target.value),
          }),
          h(Btn, { active: onlyPending, onClick: () => setOnlyPending(value => !value) }, onlyPending ? '\u5f85\u786e\u8ba4' : '\u5168\u90e8'),
        ),
        message !== '' ? h('div', { style: sx(S.muted, { fontSize: 11 }) }, message) : null,
      )

      if (state.status === 'loading') return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, header, h('div', { style: S.muted }, '\u8bfb\u53d6\u672f\u8bed\u8868\u2026'))
      if (state.status === 'error') return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, header, h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #c62828)' } }, state.message || '\u8bfb\u53d6\u5931\u8d25'))

      const rows = visible.slice(0, 300).map((entry) => {
        const key = entry.en
        const pendingRow = entry.status !== 'confirmed' || String(entry.zh || '').trim() === ''
        const value = draft[key] === undefined ? (entry.zh || '') : draft[key]
        return h('div', {
          key: key,
          style: {
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
            padding: '3px 0',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          },
        },
          h('div', { style: { display: 'flex', gap: 4, alignItems: 'baseline' } },
            h('span', { style: { fontSize: 11, fontWeight: 600, wordBreak: 'break-word' } }, entry.en),
            h('div', { style: S.spacer }),
            entry.page ? h('span', { style: sx(S.muted, { fontSize: 10 }) }, 'p.' + entry.page) : null,
            h('span', {
              style: {
                fontSize: 10,
                color: pendingRow ? 'var(--dsw-alias-state-warn-primary, #8a6d00)' : 'var(--dsw-alias-state-success-primary, #2e7d32)',
              },
            }, pendingRow ? '\u5f85\u786e\u8ba4' : '\u5df2\u751f\u6548'),
          ),
          h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
            h('input', {
              style: sx(S.input, { flex: '1 1 auto', fontSize: 11 }),
              placeholder: '\u4e2d\u6587\u8bd1\u540d',
              value: value,
              onChange: event => setDraft(previous => Object.assign({}, previous, { [key]: event.target.value })),
              onKeyDown: (event) => {
                if (event.key === 'Enter') void saveRow(entry, { zh: value, status: 'confirmed' })
              },
            }),
            h(Btn, {
              title: '\u4fdd\u5b58\u5e76\u751f\u6548\uff08\u4e4b\u540e\u7684\u7ffb\u8bd1\u90fd\u7528\u8fd9\u4e2a\u8bd1\u540d\uff09',
              onClick: () => { void saveRow(entry, { zh: value, status: 'confirmed' }) },
              disabled: busy !== '' || String(value).trim() === '',
            }, '\u2713'),
            h(Btn, {
              title: '\u5220\u9664\u8fd9\u6761\u672f\u8bed',
              // A confirmed term silently changes every translation of the document,
              // so removal still asks — inline, next to the row, rather than through
              // the desktop shell's native dialog.
              onClick: () => setPendingDelete(pendingDelete === key ? undefined : key),
              disabled: busy !== '',
            }, '\u2715'),
          ),
          pendingDelete === key
            ? h(ConfirmInline, {
              message: '\u5220\u9664\u540e\u7ffb\u8bd1\u4e0d\u518d\u4f7f\u7528\u8fd9\u4e2a\u8bd1\u540d',
              confirmLabel: '\u5220\u9664',
              onConfirm: async () => {
                setPendingDelete(undefined)
                await post({ action: 'remove', en: key }, 'remove')
                onApplied()
              },
              onCancel: () => setPendingDelete(undefined),
            })
            : null,
        )
      })

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        header,
        rows.length > 0
          ? h('div', null, rows)
          : h('div', { style: S.muted },
            entries.length === 0
              ? '\u8fd9\u4e2a\u6587\u6863\u8fd8\u6ca1\u6709\u672f\u8bed\u8868\u3002\u5148\u5efa\u77e5\u8bc6\u5e93\uff08\u4f1a\u81ea\u52a8\u5e26\u5165\u8be5\u6587\u6863\u7684\u672f\u8bed\uff09\uff0c\u6216\u76f4\u63a5\u5bfc\u5165 TSV\u3002'
              : '\u6ca1\u6709\u7b26\u5408\u6761\u4ef6\u7684\u672f\u8bed\u3002'),
      )
    }


export { TermsPanel }
