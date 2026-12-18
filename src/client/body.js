/**
 * The slot body: the reading surface inside the error boundary.
 */
import { h } from './rt.js'
import { Boundary } from './boundary.js'
import { ReaderContent } from './reader.js'

    /** Public body: a render failure shows a report card instead of a blank panel. */
    function ReaderBody(props) {
      return h(Boundary, null, h(ReaderContent, props))
    }


export { ReaderBody }
