/**
 * Smoke test for the built client bundle.
 *
 * The reader is a classic script that registers one factory with the DSH module
 * loader. Nothing in the API or geometry suites touches that contract, so a
 * broken bundle — a bad import, a React used before it was bound — would ship
 * unnoticed and show up as a blank panel for the user.
 *
 * This runs the real artifact in a sandbox with a stub loader and a stub React,
 * then calls the factory and `apply()` the way the host would.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { ROOT } from './harness.mjs'

/** A React stub with just what plugin wiring touches. */
function stubReact() {
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
  }
  return {
    createElement: (...args) => ({ type: args[0], props: args[1] === undefined ? {} : args[1] }),
    Component: Component,
    Fragment: 'Fragment',
    useState: () => [undefined, () => undefined],
    useEffect: () => undefined,
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
}

/** Minimal DOM, enough for `ensureStyles()`. */
function stubDocument() {
  const head = { children: [], appendChild(node) { this.children.push(node) } }
  return {
    head: head,
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', appendChild() {} }),
  }
}

export async function runBundle(suite) {
  suite.group('client bundle')
  const path = join(ROOT, 'client.js')
  let source
  try {
    source = readFileSync(path, 'utf8')
  } catch {
    suite.ok('bundle exists', false, 'run `npm run build` first')
    return
  }
  suite.ok('bundle exists', true, `${Math.round(source.length / 1024)} KB`)

  const registrations = []
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (definition) => registrations.push(definition) },
      addEventListener: () => undefined,
      location: { origin: 'https://localhost', href: 'https://localhost/' },
      devicePixelRatio: 1,
    },
    document: stubDocument(),
    navigator: { userAgent: 'node' },
    fetch: () => Promise.resolve({ ok: false, status: 0 }),
    requestAnimationFrame: (fn) => 0,
    cancelAnimationFrame: () => undefined,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    console: { error: () => undefined, warn: () => undefined, log: () => undefined },
  }
  sandbox.globalThis = sandbox

  try {
    runInNewContext(source, sandbox, { filename: 'client.js' })
  } catch (error) {
    suite.ok('bundle evaluates', false, String(error && error.message ? error.message : error))
    return
  }
  suite.ok('bundle evaluates', true)
  suite.ok('registers exactly one module', registrations.length === 1, `${registrations.length} registration(s)`)
  if (registrations.length !== 1) return

  const definition = registrations[0]
  suite.ok('registers the package id', definition.id === '@local/dsh-protocol-reader', String(definition.id))
  suite.ok('factory is a function', typeof definition.factory === 'function')

  let plugin
  try {
    plugin = definition.factory((name) => {
      if (name === 'react') return stubReact()
      throw new Error(`unexpected require: ${name}`)
    })
  } catch (error) {
    suite.ok('factory runs', false, String(error && error.message ? error.message : error))
    return
  }
  suite.ok('factory returns a plugin', plugin !== undefined && typeof plugin === 'object')
  suite.ok('declares inject list', Array.isArray(plugin.inject) && plugin.inject.includes('sidebarRightTabs'), (plugin.inject || []).join(','))
  suite.ok('exposes apply', typeof plugin.apply === 'function')

  // Apply the way Cordis would: effects register, cleanup is a no-op.
  const registered = { tabs: [], slots: [] }
  const ctx = {
    effect: (fn) => {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    sidebarRightTabs: {
      register: (tab) => { registered.tabs.push(tab); return () => undefined },
    },
    slots: {
      inject: (name, fn) => { registered.slots.push(name); const inner = fn(); return inner },
      register: (slot, body) => ({ slot: slot, body: body }),
    },
    sidebarRight: { openResource: () => undefined },
    logger: { warn: () => undefined },
  }

  try {
    plugin.apply(ctx)
  } catch (error) {
    suite.ok('apply runs', false, String(error && error.message ? error.message : error))
    return
  }
  suite.ok('apply runs', true)
  suite.ok('registers the tab type', registered.tabs.length === 1)
  if (registered.tabs.length === 1) {
    const tab = registered.tabs[0]
    suite.ok('tab claims pdf/docx', tab.canOpen('dsh-resource://file/absolute/C:/x/a.pdf') === true && tab.canOpen('dsh-resource://file/absolute/C:/x/a.txt') === false)
    suite.ok('tab has a title resolver', typeof tab.title === 'function')
  }
  suite.ok('registers the pane body', registered.slots.includes('sidebar.right.pane.tab'))

  // The bundle must be rebuilt after client source changes; these markers prove the
  // features shipped in the artifact, not only in the sources.
  suite.group('bundle carries the P0/P1 client features')
  suite.ok('notes export button is in the bundle', source.includes('/api/annotations/export-notes'))
  suite.ok('reference preview card is in the bundle', source.includes('data-pr-ref-preview'))
  suite.ok('term-miss retry is in the bundle', source.includes('/api/translate/retry') && source.includes('termMisses'))
  suite.ok('Smart Jump refs are wired in the bundle', source.includes('/api/refs') && source.includes('data-ref'))

  suite.group('bundle keeps the reading position across layout changes')
  // The reading column re-anchors by logical position ({ page, fraction }) when
  // the sheet width changes — side panel toggle, window resize, zoom, bilingual.
  // The old pixel-only pending anchor (which only covered the bilingual toggle)
  // is gone; a raw scrollTop jumps pages when the pane width changes.
  suite.ok('the logical anchor helpers are in the bundle', source.includes('scrollAnchor') && source.includes('anchorScrollTop'))
  suite.ok('the width-change re-anchor is in the bundle', source.includes('appliedWidthRef') && !source.includes('pendingAnchor'))
  suite.ok('the bilingual/reading-position toggle is in the bundle', source.includes('toggleBilingual'))
}
