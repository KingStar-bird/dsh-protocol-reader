/**
 * Plugin wiring: the tab type that claims document addresses, the slot body that
 * renders the reader, and the diagnostics view that rides on top.
 */
import { CLAIMED_EXT, IMPL_ID, KIND } from './constants.js'
import { ensureStyles } from './diagnostics.js'
import { setSidebar } from './state.js'
import { parseFileAddress, titleOf } from './utils.js'
import { ReaderBody } from './body.js'

/**
 * Build the Cordis plugin object.
 *
 * Called from the entry after React has been bound, so nothing here may run at
 * module evaluation time.
 * @returns `{ inject, apply }`.
 */
export function createPlugin() {
  return {
    inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
    apply(ctx) {
      ensureStyles()
      // Captured for the knowledge-base panel's "open this document" action.
      setSidebar(ctx.sidebarRight === undefined ? null : ctx.sidebarRight)
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: IMPL_ID,
        kind: KIND,
        patterns: ['dsh-resource://file/[\\s\\S]+'],
        priority: 'extension',
        canOpen: (address) => {
          const parts = parseFileAddress(address)
          return parts !== undefined && CLAIMED_EXT.test(parts.path)
        },
        title: titleOf,
      }), 'protocol-reader: tab type')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: IMPL_ID,
      }, ReaderBody)), 'protocol-reader: tab body')
    },
  }
}
