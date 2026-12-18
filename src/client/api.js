/**
 * HTTP client for the Host routes.
 */
import { PREFIX } from './constants.js'

    // --------------------------------------------------------------------- api
    const api = (() => {
      const token = (typeof window !== 'undefined' && window.__PROTOCOL_READER__ && window.__PROTOCOL_READER__.token) || ''
      const headers = token ? { 'x-pr-token': token } : {}
      /** GET a JSON endpoint under the plugin prefix. */
      async function get(path, params, signal) {
        const url = new URL(PREFIX + path, window.location.origin)
        for (const entry of Object.entries(params || {})) {
          const key = entry[0]
          const value = entry[1]
          if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
        }
        const res = await fetch(url.toString(), { headers, signal })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      }
      /**
       * `fetch` with the plugin's auth header attached.
       *
       * Anything that talks to the Host must go through this (or through `get` /
       * `postJson` / `postStream`): several call sites built their own request and
       * silently omitted the token, which only breaks when `authMode` is `strict`.
       */
      async function fetchAuthed(url, options) {
        const merged = Object.assign({}, options)
        merged.headers = { ...headers, ...((options && options.headers) || {}) }
        return await fetch(url, merged)
      }
      /** URL of one rendered page image. */
      function pageUrl(address, page, dpi) {
        const url = new URL(PREFIX + '/api/page', window.location.origin)
        url.searchParams.set('address', address)
        url.searchParams.set('p', String(page))
        url.searchParams.set('dpi', String(Math.round(dpi)))
        return url.toString()
      }
      /** URL of a document's raw bytes (used by the browser fallback renderer). */
      function rawUrl(address) {
        const url = new URL(PREFIX + '/api/raw', window.location.origin)
        url.searchParams.set('address', address)
        return url.toString()
      }
      /** POST a JSON body to one endpoint under the plugin prefix. */
      async function postJson(path, body, signal) {
        const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body === undefined ? {} : body),
          signal,
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      }
      /**
       * POST and consume a server-sent-event reply. `onEvent` receives each
       * decoded JSON event; the promise settles when the stream closes.
       */
      async function postStream(path, body, onEvent, signal) {
        const res = await fetch(new URL(PREFIX + path, window.location.origin).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
          body: JSON.stringify(body === undefined ? {} : body),
          signal,
        })
        if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`)
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const step = await reader.read()
          if (step.done) break
          buffer += decoder.decode(step.value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue
              const payload = line.slice(5).trim()
              if (payload === '') continue
              try {
                onEvent(JSON.parse(payload))
              } catch {
                // A truncated event is dropped; the next one is complete.
              }
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      }
      return { get, postJson, postStream, pageUrl, rawUrl, fetchAuthed, token }
    })()


export { api }
