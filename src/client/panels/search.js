/**
 * Browser-style search panel: highlight every match, step through them, and
 * switch on case sensitivity or a regular expression.
 */
import { React, h } from '../rt.js'
import { Btn } from '../components/common.js'
import { report } from '../diagnostics.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

/**
 * Search over the current document.
 *
 * The panel owns the query and the hit list; the reader owns the highlight, so
 * results are published upward (`onMatches`) as a page -> ranges map that the page
 * sheets can paint without knowing anything about searching.
 */
function SearchPanel(props) {
  const source = props.source
  const onJump = props.onJump
  const onMatches = props.onMatches
  const onActive = props.onActive

  const [query, setQuery] = React.useState('')
  const [caseSensitive, setCaseSensitive] = React.useState(false)
  const [regex, setRegex] = React.useState(false)
  const [wholeWord, setWholeWord] = React.useState(false)
  const [state, setState] = React.useState({ status: 'idle' })
  const [activeIndex, setActiveIndex] = React.useState(-1)
  const inputRef = React.useRef(null)
  /** Monotonic run id + in-flight request: only the newest search may publish/jump. */
  const runToken = React.useRef(0)
  const searchAbort = React.useRef(null)
  React.useEffect(() => () => {
    runToken.current += 1
    if (searchAbort.current !== null) {
      try { searchAbort.current.abort() } catch { /* already settled */ }
      searchAbort.current = null
    }
  }, [])

  const cancelSearch = () => {
    runToken.current += 1
    if (searchAbort.current !== null) {
      try { searchAbort.current.abort() } catch { /* already settled */ }
      searchAbort.current = null
    }
  }

  /** Publish the hit ranges for the page sheets, and which one is active. */
  const publish = (hits, index) => {
    setActiveIndex(index)
    if (onMatches !== undefined) {
      const byPage = new Map()
      for (const hit of hits) {
        if (!byPage.has(hit.page)) byPage.set(hit.page, [])
        byPage.get(hit.page).push({ start: hit.start, end: hit.end })
      }
      onMatches(byPage)
    }
    if (onActive !== undefined) onActive(index >= 0 && index < hits.length ? hits[index] : undefined)
  }

  /**
   * Run a search.
   *
   * The options are parameters rather than reads of the component's state: a
   * toggle handler calls `setCaseSensitive(next)` and then searches in the same
   * click, and at that moment the component has not re-rendered, so reading
   * `caseSensitive` here would use the *previous* value — the switch would appear
   * to do nothing until the next keystroke.
   * @param wanted - query text; defaults to the input's current value.
   * @param overrides - `{ caseSensitive, regex, wholeWord }` for a just-flipped flag.
   */
  const run = async (wanted, overrides = {}) => {
    const needle = wanted === undefined ? query : wanted
    const flags = {
      caseSensitive: overrides.caseSensitive === undefined ? caseSensitive : overrides.caseSensitive,
      regex: overrides.regex === undefined ? regex : overrides.regex,
      wholeWord: overrides.wholeWord === undefined ? wholeWord : overrides.wholeWord,
    }
    // A newer run (keystroke, toggle, clearing) supersedes the one in flight. Without
    // this, a slow earlier search could resolve last and overwrite the newer
    // results, or jump the reader to a hit after the input was cleared / the panel
    // was closed.
    cancelSearch()
    if (String(needle).trim() === '') {
      setState({ status: 'idle' })
      publish([], -1)
      return
    }
    if (source === undefined) {
      setState({ status: 'error', message: '\u6587\u6863\u5c1a\u672a\u5c31\u7eea' })
      return
    }
    const token = runToken.current
    const controller = new AbortController()
    searchAbort.current = controller
    const stale = () => controller.signal.aborted || runToken.current !== token
    setState({ status: 'loading' })
    try {
      const reply = await source.search(needle, 500, flags, controller.signal)
      if (stale()) return
      if (reply && reply.ok === false) {
        setState({ status: 'error', message: reply.message || reply.error || '\u641c\u7d22\u5931\u8d25' })
        return
      }
      if (reply && reply.error === 'bad-regex') {
        setState({ status: 'error', message: '\u6b63\u5219\u8868\u8fbe\u5f0f\u65e0\u6548\uff1a' + (reply.message || '') })
        return
      }
      const hits = (reply && reply.hits) || []
      setState({ status: 'ready', hits: hits, total: (reply && reply.total) || 0, truncated: reply && reply.truncated })
      publish(hits, hits.length > 0 ? 0 : -1)
      // Jump to the first hit, like a browser's find bar.
      if (hits.length > 0 && onJump !== undefined) onJump(hits[0].page)
    } catch (error) {
      if (stale()) return
      report('search', error)
      setState({ status: 'error', message: String(error && error.message ? error.message : error) })
    } finally {
      if (searchAbort.current === controller) searchAbort.current = null
    }
  }

  const hits = state.hits || []
  const position = activeIndex

  const step = (delta) => {
    if (hits.length === 0) return
    const next = ((position < 0 ? 0 : position) + delta + hits.length) % hits.length
    publish(hits, next)
    if (onJump !== undefined) onJump(hits[next].page)
  }

  const goTo = (index) => {
    if (index < 0 || index >= hits.length) return
    publish(hits, index)
    if (onJump !== undefined) onJump(hits[index].page)
  }

  React.useEffect(() => {
    if (inputRef.current !== null) inputRef.current.focus()
  }, [])

  const counter = state.status === 'ready'
    ? `${hits.length === 0 ? 0 : Math.max(0, position) + 1}/${hits.length}${state.truncated ? '+' : ''}`
    : ''

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
    h('div', { style: { display: 'flex', gap: 4 } },
      h('input', {
        ref: inputRef,
        style: sx(S.input, { flex: '1 1 auto' }),
        placeholder: regex ? '\u6b63\u5219\u8868\u8fbe\u5f0f\u2026' : '\u5728\u6b63\u6587\u4e2d\u641c\u7d22\u2026',
        value: query,
        onChange: (event) => {
          setQuery(event.target.value)
          // Search as you type, like a find bar; short queries still work.
          if (event.target.value.length >= 2) void run(event.target.value)
          else if (event.target.value === '') void run('')
        },
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (hits.length === 0) void run()
            else step(event.shiftKey ? -1 : 1)
          }
          if (event.key === 'Escape') {
            cancelSearch()
            setState({ status: 'idle' })
            publish([], -1)
          }
        },
      }),
      h(Btn, { title: '\u4e0a\u4e00\u4e2a\uff08Shift+Enter\uff09', onClick: () => step(-1), disabled: hits.length === 0 }, '\u2039'),
      h(Btn, { title: '\u4e0b\u4e00\u4e2a\uff08Enter\uff09', onClick: () => step(1), disabled: hits.length === 0 }, '\u203a'),
    ),
    h('div', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
      h(Btn, {
        title: '\u533a\u5206\u5927\u5c0f\u5199',
        active: caseSensitive,
        onClick: () => {
          const next = !caseSensitive
          setCaseSensitive(next)
          if (query.trim() !== '') void run(undefined, { caseSensitive: next })
        },
      }, 'Aa'),
      h(Btn, {
        title: '\u4f7f\u7528\u6b63\u5219\u8868\u8fbe\u5f0f',
        active: regex,
        onClick: () => {
          const next = !regex
          setRegex(next)
          if (query.trim() !== '') void run(undefined, { regex: next })
        },
      }, '.*'),
      h(Btn, {
        // Disabled in regex mode for the same reason editors do it: a pattern is
        // not a word, so wrapping it in boundary assertions would change its
        // meaning rather than narrow it.
        title: regex ? '\u6b63\u5219\u6a21\u5f0f\u4e0b\u4e0d\u9002\u7528\u5168\u5b57\u5339\u914d' : '\u5168\u5b57\u5339\u914d\uff08\u4e0d\u5339\u914d\u8bcd\u5185\u90e8\uff09',
        active: wholeWord && !regex,
        disabled: regex,
        onClick: () => {
          const next = !wholeWord
          setWholeWord(next)
          if (query.trim() !== '') void run(undefined, { wholeWord: next })
        },
      }, '\u5168\u5b57'),
      h('div', { style: S.spacer }),
      counter !== '' ? h('span', { style: sx(S.muted, { fontSize: 11 }) }, counter) : null,
    ),
    state.status === 'loading' ? h('div', { style: S.muted }, '\u641c\u7d22\u4e2d\u2026') : null,
    state.status === 'error'
      ? h('div', { style: sx(S.muted, { color: 'var(--dsw-alias-state-error-primary, #c62828)' }) }, state.message)
      : null,
    state.status === 'ready' && hits.length === 0
      ? h('div', { style: S.muted }, '\u6ca1\u6709\u547d\u4e2d')
      : null,
    // The list is a jump index, not the primary way to move: the page shows the
    // highlight, so the list stays compact and only marks the active row.
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, overflowY: 'auto' } },
      hits.slice(0, 300).map((hit, index) => h('button', {
        key: index,
        type: 'button',
        onClick: () => goTo(index),
        title: hit.text,
        style: sx(S.hit, {
          textAlign: 'left',
          background: index === position ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.18))' : 'transparent',
        }),
      },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline' } },
          h('span', { style: { fontWeight: 600, minWidth: 42 } }, 'p.' + hit.page),
          h('span', { style: sx(S.muted, { textAlign: 'left' }) }, hit.snippet),
        ),
      )),
    ),
  )
}

export { SearchPanel }
