/**
 * Inline style objects and the highlight palette.
 */
import { PAGE_GAP } from './constants.js'

    // ------------------------------------------------------------------ styles
    const S = {
      root: {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        font: 'inherit', color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-base, transparent)', position: 'relative',
      },
      toolbar: {
        display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto', flexWrap: 'wrap',
        padding: '6px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
        background: 'var(--dsw-alias-bg-base, transparent)',
      },
      spacer: { flex: '1 1 auto' },
      main: { display: 'flex', flex: '1 1 auto', minHeight: 0 },
      side: {
        flex: '0 0 260px', minWidth: 180, maxWidth: '60%', overflow: 'auto',
        borderRight: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
        padding: '8px 6px', display: 'flex', flexDirection: 'column', gap: 2,
      },
      scroller: {
        flex: '1 1 auto', minWidth: 0, overflow: 'auto', position: 'relative',
        scrollbarGutter: 'stable',
        background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))',
      },
      sheet: {
        position: 'relative', margin: `0 auto ${PAGE_GAP}px auto`, overflow: 'hidden',
        background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,.28)', borderRadius: 2,
      },
      image: { display: 'block', width: '100%', height: 'auto', userSelect: 'none' },
      textLayer: {
        position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden',
        lineHeight: 1, color: 'transparent', zIndex: 2,
      },
      word: {
        position: 'absolute', whiteSpace: 'pre', color: 'transparent',
        transformOrigin: '0 0', cursor: 'text',
      },
      placeholder: {
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))', fontSize: 12,
        background: 'var(--dsw-alias-bg-base, #fafafa)',
      },
      btn: {
        appearance: 'none', border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', borderRadius: 6, fontSize: 12,
        lineHeight: '20px', padding: '2px 8px', cursor: 'pointer', font: 'inherit',
      },
      btnActive: {
        background: 'var(--dsw-alias-bg-layer-2, rgba(64,120,200,.16))',
        borderColor: 'var(--dsw-alias-brand-primary, rgba(64,120,200,.6))',
      },
      input: {
        flex: '0 1 180px', minWidth: 80, fontSize: 12, padding: '3px 7px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-base, transparent)', color: 'inherit', font: 'inherit',
      },
      pageInput: {
        width: 52, textAlign: 'center', fontSize: 12, padding: '2px 4px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', font: 'inherit',
      },
      muted: { fontSize: 11, opacity: 0.62 },
      outlineRow: {
        display: 'block', width: '100%', textAlign: 'left', background: 'transparent',
        border: 'none', color: 'inherit', font: 'inherit', fontSize: 12, lineHeight: '18px',
        padding: '2px 6px', borderRadius: 4, cursor: 'pointer', overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      hit: {
        display: 'block', width: '100%', textAlign: 'left', background: 'transparent',
        border: 'none', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
        color: 'inherit', font: 'inherit', fontSize: 12, lineHeight: '17px', padding: '5px 6px',
        cursor: 'pointer',
      },
      card: {
        margin: '16px auto', maxWidth: 560, padding: '14px 16px', borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-base, transparent)', fontSize: 12, lineHeight: '19px',
      },
      bar: {
        height: 4, borderRadius: 2, background: 'var(--dsw-alias-bg-layer-2, rgba(64,120,200,.2))',
        overflow: 'hidden', marginTop: 8,
      },
      barFill: { height: '100%', background: 'var(--dsw-alias-brand-primary, #4078c8)', transition: 'width .25s linear' },
      badge: {
        display: 'inline-block', padding: '0 6px', borderRadius: 4, fontSize: 11, lineHeight: '18px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))',
      },
    }


    /** Highlight colours; the fill is translucent so the page stays readable. */
    /**
     * Highlight palette.
     *
     * `solid` is a fully opaque colour, and the annotation layer applies its
     * transparency **once, to the group**, via CSS `opacity` on a wrapper. That is
     * what keeps two overlapping highlights from doubling up into a darker patch:
     * translucent rects stack when each one carries its own alpha, but a group
     * opacity is composited after the children have been painted, so the overlap
     * looks exactly like the rest of the band.
     *
     * `fill` is the translucent version, still used by the colour picker swatches
     * where there is nothing to overlap.
     */
    const HIGHLIGHT_COLORS = {
      yellow: { fill: 'rgba(246,196,69,.38)', solid: '#f6c445', solidHover: '#efb02a', line: 'rgba(214,160,20,.85)' },
      green: { fill: 'rgba(110,200,130,.32)', solid: '#6ec882', solidHover: '#4fbc68', line: 'rgba(40,150,80,.85)' },
      blue: { fill: 'rgba(90,150,230,.30)', solid: '#5a96e6', solidHover: '#3d80dd', line: 'rgba(50,110,200,.85)' },
      pink: { fill: 'rgba(240,140,180,.32)', solid: '#f08cb4', solidHover: '#e86b9e', line: 'rgba(200,80,130,.85)' },
      purple: { fill: 'rgba(170,140,230,.30)', solid: '#aa8ce6', solidHover: '#9470dd', line: 'rgba(120,90,200,.85)' },
    }

    /** Group opacity for the annotation highlight layer (see `solid` above). */
    const HIGHLIGHT_GROUP_OPACITY = 0.34


export { S, HIGHLIGHT_COLORS, HIGHLIGHT_GROUP_OPACITY }
