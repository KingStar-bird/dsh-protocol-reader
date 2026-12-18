/**
 * One outline row, expandable.
 */
import { React, h } from '../rt.js'
import { S } from '../styles.js'
import { sx } from '../utils.js'

/**
 * Whether a row is open, given the global mode and the set of rows the user flipped.
 *
 * Expansion is **controlled** rather than held in each row. A row's own `useState`
 * looked simpler, but it is lost whenever the row remounts — and rows do remount:
 * switching side panels, toggling the sidebar, or the tree being rebuilt all
 * destroy them. With local state a remount silently reset the row to the global
 * mode, so after "collapse all" a row that had just been opened by hand would snap
 * shut again, which presented as "clicking no longer expands anything".
 *
 * Keeping the answer a pure function of `(mode, depth, toggled, path)` makes the
 * behaviour independent of mount history.
 * @param mode - `'default'` (top level open), `'all'`, or `'none'`.
 * @param depth - 0 for a top-level row.
 * @param toggled - paths the user flipped away from `mode`.
 * @param path - this row's stable path, e.g. `0.1.2`.
 * @returns whether the row's children are shown.
 */
function isNodeOpen(mode, depth, toggled, path) {
  const base = mode === 'all' ? true : mode === 'none' ? false : depth < 1
  const flipped = toggled !== undefined && toggled !== null && typeof toggled.has === 'function' && toggled.has(path)
  return flipped ? !base : base
}

/**
 * One outline row with collapsible children.
 * @param props - `{ node, depth, path, onJump, expansion, onToggle }`.
 */
function OutlineNode(props) {
  const node = props.node
  const depth = props.depth
  const path = props.path
  const onJump = props.onJump
  const onToggle = props.onToggle
  const expansion = props.expansion
  const mode = expansion === undefined ? 'default' : expansion.mode
  const toggled = expansion === undefined ? undefined : expansion.toggled
  const open = isNodeOpen(mode, depth, toggled, path)

  const hasChildren = node.children.length > 0
  return h('div', null,
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 2 } },
      hasChildren
        ? h('button', {
          type: 'button',
          onClick: () => { if (onToggle !== undefined) onToggle(path) },
          className: 'pr-btn',
          style: { padding: '0 3px', fontSize: 10, lineHeight: '16px' },
          title: open ? '\u6298\u53e0' : '\u5c55\u5f00',
        }, open ? '\u25be' : '\u25b8')
        : h('span', { style: { width: 14, display: 'inline-block' } }),
      h('button', {
        type: 'button',
        // The title travels with the page so the reader can scroll the heading
        // itself into view instead of stopping at the page's top edge.
        onClick: () => onJump(node.page, node.title),
        style: sx(S.outlineRow, { paddingLeft: 0 }),
        title: `${node.title}  (p.${node.page})`,
      }, node.title),
      h('span', { style: sx(S.muted, { marginLeft: 'auto', paddingLeft: 6 }) }, String(node.page)),
    ),
    hasChildren && open
      ? h('div', { style: { paddingLeft: 12 } }, node.children.map((child, childIndex) => h(OutlineNode, {
        key: childIndex,
        node: child,
        depth: depth + 1,
        path: `${path}.${childIndex}`,
        onJump: onJump,
        onToggle: onToggle,
        expansion: expansion,
      })))
      : null,
  )
}

export { OutlineNode, isNodeOpen }
