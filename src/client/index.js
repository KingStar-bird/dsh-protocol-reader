/**
 * Client entry: binds React, then hands the plugin object to the DSH module
 * loader.
 *
 * This is the only file that talks to `window.__ModuleLoader__`. Everything it
 * needs is bundled into the single `client.js` artifact by `build.mjs`, so the
 * loader still sees one classic script that registers one factory — the split
 * exists for maintenance, not for the runtime.
 */
import { initRt } from './rt.js'
import { createPlugin } from './plugin.js'

window.__ModuleLoader__.load({
  id: '@local/dsh-protocol-reader',
  factory(require) {
    initRt(require('react'))
    return createPlugin()
  },
})
