/**
 * Client-side failure reporting, the resource snapshot, and the one
 * stylesheet the reader injects.
 */
import { api } from './api.js'
import { PREFIX } from './constants.js'
import { MODEL_CACHE, MODEL_LIMIT, PDFJS, PINNED_MODELS, SELECTION_CACHE, SOURCES, SOURCE_LIMIT } from './sources.js'

    // -------------------------------------------------------------- diagnostics
    // A crash inside a slot entry blanks the panel with no visible reason, and a
    // ResizeObserver oscillation freezes the page. Both are invisible from the
    // Host, so the reader reports them to its own route and renders them inline.
    const REPORTED = new Set()


    /** Send one diagnostic record to the Host (best effort, never throws). */
    function report(kind, error, extra) {
      const message = error && error.message ? String(error.message) : String(error)
      const key = kind + '|' + message
      if (REPORTED.has(key) || REPORTED.size > 40) return
      REPORTED.add(key)
      const payload = {
        kind,
        message,
        stack: error && error.stack ? String(error.stack).slice(0, 4000) : undefined,
        extra: extra === undefined ? undefined : String(extra).slice(0, 2000),
        location: typeof window !== 'undefined' && window.location ? window.location.href : undefined,
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
        time: Date.now(),
      }
      try {
        console.error('[protocol-reader]', kind, payload)
      } catch {
        // Console may be missing in exotic contexts.
      }
      try {
        api.fetchAuthed(PREFIX + '/api/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(() => undefined)
      } catch {
        // Reporting is never allowed to break the reader.
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('error', (event) => report('window-error', event.error || event.message))
      window.addEventListener('unhandledrejection', (event) => report('unhandled-rejection', event.reason))
    }


    /**
     * Current client-side resource footprint.
     *
     * Caches are capped, but "capped" is only meaningful if it can be observed:
     * this is what the diagnostics panel shows and what makes a regression in
     * eviction visible instead of a slow memory climb nobody notices.
     */
    function resourceStats() {
      const sources = []
      for (const [key, source] of SOURCES) sources.push({ key: key.split('|').pop(), kind: source.kind, pages: source.pages })
      return {
        sources: sources,
        sourceLimit: SOURCE_LIMIT,
        models: MODEL_CACHE.size,
        modelLimit: MODEL_LIMIT,
        pinned: PINNED_MODELS.size,
        selectionCache: SELECTION_CACHE.size,
        pdfjsLoaded: PDFJS !== undefined,
      }
    }


    /** Send one statistics snapshot to the Host (not deduplicated like errors). */
    function reportStats(label) {
      let body
      try {
        body = JSON.stringify({
          kind: 'stats',
          message: label,
          extra: JSON.stringify(resourceStats()),
          time: Date.now(),
        })
      } catch {
        return
      }
      try {
        api.fetchAuthed(PREFIX + '/api/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body,
          keepalive: true,
        }).catch(() => undefined)
      } catch {
        // Diagnostics are never allowed to break the reader.
      }
    }


    /** One-shot layout diagnostics flag (see `report`). */
    const LAYOUT_REPORTED = { done: false }

    /**
     * Inject the one stylesheet the reader needs.
     *
     * The text layer is invisible text positioned over the page image, and the
     * browser's default `::selection` paints selected text with the highlight
     * foreground colour — which turns the invisible glyphs visible at their
     * approximate positions (doubled, overlapping letters) and darkens wherever
     * two word boxes overlap. Suppressing it and drawing the highlight ourselves
     * is the only way to get a clean band per line.
     */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      const id = 'protocol-reader-styles'
      const css = [
        '.pr-text-layer span::selection { background: transparent; color: transparent; }',
        '.pr-text-layer span::-moz-selection { background: transparent; color: transparent; }',
        '.pr-text-layer::selection { background: transparent; }',
        // Buttons carry their chrome in CSS rather than inline styles: hover and
        // focus cannot be expressed inline, and a per-button border made every
        // control look permanently "selected".
        '.pr-btn { appearance: none; border: 1px solid transparent; background: transparent; color: inherit;'
          + ' border-radius: 6px; font: inherit; font-size: 12px; line-height: 20px; padding: 2px 8px; cursor: pointer;'
          + ' transition: background-color .12s ease, border-color .12s ease; }',
        '.pr-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }',
        '.pr-btn:active:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.24)); }',
        // The mouse must not leave a ring behind; the keyboard must still show one.
        '.pr-btn:focus { outline: none; }',
        '.pr-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4c8bf5); outline-offset: 1px; }',
        '.pr-btn:disabled { opacity: .45; cursor: default; }',
        // An "on" toggle has to be unmistakable at a glance: tint plus an inset
        // ring plus weight, because a subtle tint alone disappears on some themes.
        '.pr-btn--active { background: var(--dsw-alias-bg-layer-2, rgba(64,120,200,.30));'
          + ' border-color: var(--dsw-alias-brand-primary, #4c8bf5);'
          + ' box-shadow: inset 0 0 0 1px var(--dsw-alias-brand-primary, rgba(76,139,245,.85));'
          + ' font-weight: 700; }',
        '.pr-btn--active:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(64,120,200,.40)); }',
        // Scoped to the reader so the rest of the shell keeps its own focus styling.
        '.pr-root button:focus { outline: none; }',
        '.pr-root button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4c8bf5); outline-offset: 1px; }',
      ].join('\n')

      // Replace rather than skip: on a plugin hot-reload the page keeps the old
      // <style> element, so a "create once" guard would leave the new rules
      // permanently unapplied — the buttons would silently keep the shell's
      // default look and give no feedback on click.
      const existing = document.getElementById(id)
      if (existing !== null) {
        if (existing.textContent !== css) existing.textContent = css
        return
      }
      const tag = document.createElement('style')
      tag.id = id
      tag.textContent = css
      document.head.appendChild(tag)
    }

export { REPORTED, report, resourceStats, reportStats, LAYOUT_REPORTED, ensureStyles }
