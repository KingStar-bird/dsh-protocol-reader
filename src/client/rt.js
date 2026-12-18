/**
 * The React binding, injected once by the plugin entry.
 *
 * The DSH client bundle is a classic script whose only require-able modules are
 * the seed table; a bundled ES module graph cannot `import 'react'` because the
 * import would be evaluated before the loader hands React over. Binding it here
 * and exposing a live proxy lets every module keep writing `React.useState` while
 * the actual object arrives at runtime.
 *
 * The proxy is deliberate: `React` must resolve at call time, not at module
 * evaluation time, or `class extends React.Component` would capture `undefined`.
 */

const binding = { React: undefined, h: undefined }

/**
 * Bind the host's React instance.
 * @param React - the module the loader provides for `require('react')`.
 */
export function initRt(React) {
  if (React === undefined || React === null || typeof React.createElement !== 'function') {
    throw new Error('protocol-reader: require("react") did not return a React instance')
  }
  binding.React = React
  binding.h = React.createElement
}

/** Whether the binding is ready (used by the smoke test). */
export function rtReady() {
  return binding.React !== undefined
}

/** Live view of the host's React. */
export const React = new Proxy({}, {
  get(_target, key) {
    if (binding.React === undefined) {
      throw new Error('protocol-reader: React was used before initRt() ran')
    }
    return binding.React[key]
  },
  has(_target, key) {
    return binding.React !== undefined && key in binding.React
  },
})

/**
 * `React.createElement`, deferred so it resolves after the binding.
 * @returns the created element.
 */
export function h(...args) {
  if (binding.h === undefined) {
    throw new Error('protocol-reader: h() was used before initRt() ran')
  }
  return binding.h(...args)
}
