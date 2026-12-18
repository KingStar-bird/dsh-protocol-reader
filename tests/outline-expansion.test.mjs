/**
 * Regression tests for the outline's expansion model.
 *
 * Expansion used to live in each row's own `useState`. That looked simpler but was
 * lost whenever a row remounted — switching side panels, toggling the sidebar, or
 * rebuilding the tree all destroy rows — and a remount silently reset the row to the
 * global mode. The visible symptom was "after collapse all, clicking a row no longer
 * expands it".
 *
 * The fix makes the answer a pure function of `(mode, depth, toggled, path)`, so it
 * cannot depend on mount history. That is what these tests pin down.
 */
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

const outlineModule = () => import(pathToFileURL(`${ROOT}/src/client/components/outline.js`).href)

export async function runOutlineExpansion(suite) {
  const { isNodeOpen } = await outlineModule()
  const none = new Set()

  suite.group('outline expansion (controlled)')

  // Default: only the top level is open.
  suite.ok('default opens the top level', isNodeOpen('default', 0, none, '0') === true)
  suite.ok('default closes deeper rows', isNodeOpen('default', 1, none, '0.1') === false)

  // Collapse all closes everything, at every depth.
  suite.ok('collapse-all closes the top level', isNodeOpen('none', 0, none, '0') === false)
  suite.ok('collapse-all closes deep rows', isNodeOpen('none', 4, none, '0.1.2.3') === false)

  // Expand all opens everything, including rows that are not mounted yet — this is
  // the whole reason the mode travels down as a prop.
  suite.ok('expand-all opens the top level', isNodeOpen('all', 0, none, '0') === true)
  suite.ok('expand-all opens deep rows', isNodeOpen('all', 4, none, '0.1.2.3') === true)

  // The reported bug: after collapse-all, one row opened by hand must stay open no
  // matter how many times it is re-evaluated.
  const afterCollapseThenToggle = new Set(['0.1'])
  suite.ok('a hand-opened row stays open after collapse-all', isNodeOpen('none', 2, afterCollapseThenToggle, '0.1') === true)
  for (let pass = 0; pass < 5; pass += 1) {
    if (isNodeOpen('none', 2, afterCollapseThenToggle, '0.1') !== true) {
      suite.ok(`a hand-opened row stays open (pass ${pass})`, false)
      break
    }
    if (pass === 4) suite.ok('a hand-opened row stays open across repeated evaluation', true)
  }
  suite.ok('untouched rows stay closed after collapse-all', isNodeOpen('none', 2, afterCollapseThenToggle, '0.2') === false)

  // The mirror case: after expand-all, one row closed by hand must stay closed.
  const afterExpandThenToggle = new Set(['0.1'])
  suite.ok('a hand-closed row stays closed after expand-all', isNodeOpen('all', 2, afterExpandThenToggle, '0.1') === false)
  suite.ok('other rows remain open after expand-all', isNodeOpen('all', 2, afterExpandThenToggle, '0.2') === true)

  // Toggling is its own inverse.
  const toggledTwice = new Set()
  toggledTwice.add('0.3')
  toggledTwice.delete('0.3')
  suite.ok('toggling twice returns to the mode default', isNodeOpen('none', 1, toggledTwice, '0.3') === false)

  // Paths are per-row: one override must not affect a sibling with a similar prefix.
  const sibling = new Set(['0.1'])
  suite.ok('an override on 0.1 does not affect 0.10', isNodeOpen('none', 2, sibling, '0.10') === false)
  suite.ok('an override on 0.1 does not affect 0.1.1', isNodeOpen('none', 2, sibling, '0.1.1') === false)

  // Robustness: a missing or malformed override set must fall back to the mode.
  suite.ok('a missing override set falls back to the mode', isNodeOpen('all', 3, undefined, '0.1') === true)
  suite.ok('a malformed override set falls back to the mode', isNodeOpen('none', 3, {}, '0.1') === false)
}
