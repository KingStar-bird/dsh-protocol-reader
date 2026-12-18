/**
 * Fixed identifiers and limits shared by every module.
 */

    /** This implementation's identity in the tab system (also the body slot key). */
    const IMPL_ID = '@local/dsh-protocol-reader'

    /** Tab kind this implementation owns. */
    const KIND = 'protocol-reader'

    /** Host route prefix. */
    const PREFIX = '/protocol-reader'

    /** Extensions this reader claims in this phase. */
    const CLAIMED_EXT = /\.(pdf|docx|doc)$/i

    const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

    /** Gap between page sheets, in CSS pixels. */
    const PAGE_GAP = 12

    /** Inset around the sheet column. */
    const COLUMN_INSET = 16

    const ZOOM_MIN = 0.35

    const ZOOM_MAX = 4


export { IMPL_ID, KIND, PREFIX, CLAIMED_EXT, FILE_ADDRESS_PREFIX, PAGE_GAP, COLUMN_INSET, ZOOM_MIN, ZOOM_MAX }
