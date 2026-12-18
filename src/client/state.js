/**
 * Mutable state shared between the plugin wiring and the panels.
 *
 * The sidebar service is only available in `apply()`, while the knowledge-base
 * panel needs it to open another document. A live `let` binding is enough: the
 * panel re-reads it on click, so there is no stale snapshot to invalidate.
 */

/** The sidebar service, once `apply()` has run. */
export let SIDEBAR = null

/**
 * Remember the sidebar service.
 * @param value - `ctx.sidebarRight`, or `null` when unavailable.
 */
export function setSidebar(value) {
  SIDEBAR = value
}

/**
 * The reader root element that last received focus.
 *
 * Every mounted reader installs a window `keydown` listener, so without a single
 * owner a key press would drive all of them at once. Focus moves off the scroller
 * whenever a toolbar button is clicked, which is exactly when shortcuts have to
 * keep working, so this is tracked rather than requiring `document.activeElement`.
 *
 * A one-field object because importers need a mutable reference, not a snapshot.
 */
export const ACTIVE_READER = { current: null }
