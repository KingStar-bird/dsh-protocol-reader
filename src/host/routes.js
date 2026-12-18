/**
 * HTTP routes for the protocol reader.
 *
 * Everything the Client half needs runs over one same-origin prefix. Handlers
 * own the raw node request/response so page images can stream as bytes and
 * errors keep a stable JSON shape.
 */
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directory holding the pdf.js runtime assets the browser fallback fetches. */
const ASSET_ROOT = fileURLToPath(new URL('../../assets/pdfjs/', import.meta.url))
/** The bundled browser renderer. */
const CHUNK_PATH = fileURLToPath(new URL('../../client.pdfjs.js', import.meta.url))
/** Content types for the asset files pdf.js asks for. */
const ASSET_TYPES = {
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
}

/**
 * Formats `/api/raw` may stream, and the content type each one is served as.
 *
 * An allowlist rather than a blocklist: the route hands out file bytes, and the
 * browser renderer only ever needs these. Anything else gets 415 instead of being
 * read and mislabelled as a PDF.
 */
const RAW_MEDIA_TYPES = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
}

/** JSON response helper. */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/** Parse a comma-separated integer list, bounded to `max` entries. */
function intList(raw, max = 32) {
  return String(raw || '')
    .split(',')
    .map(part => Number.parseInt(part.trim(), 10))
    .filter(value => Number.isFinite(value) && value > 0)
    .slice(0, max)
}

/**
 * Read a small JSON request body.
 * @param req - node request.
 * @param limit - maximum accepted bytes.
 * @returns the parsed JSON, or `undefined` when absent/invalid/oversized.
 */
function readJsonBody(req, limit) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        resolve(undefined)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolve(undefined); return }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(undefined)
      }
    })
    req.on('error', () => resolve(undefined))
  })
}

/**
 * Resolve an address to a file path without opening the document model.
 *
 * The fallback renderer needs the raw bytes even when the Python tooling cannot
 * run, so this must not depend on `service.open()`.
 * @param service - the document service (its context resolves Session addresses).
 * @param address - a file address.
 * @returns `{ ok: true, path }` or `{ ok: false, reason }`.
 */
async function resolveAddressForRaw(service, address) {
  try {
    const { resolveAddress } = await import('./address.js')
    const resolved = await resolveAddress(service.ctx, address)
    if (!resolved.ok) return { ok: false, reason: resolved.reason }
    return { ok: true, path: resolved.resolvedPath }
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) }
  }
}

/**
 * Serve one file from the pdf.js asset directory.
 *
 * pdf.js fetches cMaps, standard fonts and the JPX decoder on demand. Path
 * traversal is rejected by resolving inside the asset root and checking the
 * result still starts with it.
 * @param relative - request path after `/api/static/`.
 * @param res - node response.
 */
function serveAsset(relative, res) {
  let decoded
  try {
    decoded = decodeURIComponent(relative)
  } catch {
    decoded = relative
  }
  const safe = resolve(join(ASSET_ROOT, normalize(decoded)))
  const root = resolve(ASSET_ROOT)
  if (safe !== root && !safe.startsWith(root + sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('forbidden')
    return
  }
  serveFile(safe, ASSET_TYPES[extname(safe).toLowerCase()] || 'application/octet-stream', res, 'public, max-age=31536000, immutable')
}

/**
 * Serve one file with a fixed content type.
 * @param path - absolute file path.
 * @param type - content type.
 * @param res - node response.
 * @param cache - cache-control value.
 */
function serveFile(path, type, res, cache = 'no-cache') {
  void readFile(path)
    .then((bytes) => {
      res.writeHead(200, {
        'content-type': type,
        'content-length': bytes.length,
        'cache-control': cache,
        'access-control-allow-origin': '*',
      })
      res.end(bytes)
    })
    .catch(() => {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
    })
}

/**
 * Build the request handler for the whole prefix.
 * @param service - the document service.
 * @param options - version, token, config.
 * @returns a node request handler.
 */
export function createRouter(service, options) {
  const { version, token, config = {} } = options
  const strict = config.authMode === 'strict'

  return async function handler(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, code: 'bad-url' })
      return
    }

    // Cross-origin browser callers send an Origin header; a same-origin page
    // does not, and neither does a local process. Reject foreign origins so a
    // random web page cannot drive this loopback API.
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin !== '' && origin !== url.origin) {
      const host = req.headers.host
      let allowed = false
      try {
        allowed = new URL(origin).host === host
      } catch {
        allowed = false
      }
      if (!allowed) {
        sendJson(res, 403, { ok: false, code: 'cross-origin', version })
        return
      }
    }
    const provided = req.headers['x-pr-token']
    if (strict && provided !== token) {
      sendJson(res, 401, { ok: false, code: 'unauthorized', version })
      return
    }

    const path = url.pathname.replace(/^\/protocol-reader/, '') || '/'
    const address = url.searchParams.get('address') ?? ''
    const started = Date.now()

    try {
      if (req.method === 'POST' && path === '/api/log') {
        const body = await readJsonBody(req, 128 * 1024)
        service.recordClientLog(body)
        sendJson(res, 200, { ok: true })
        return
      }

      if (path === '/api/diag') {
        sendJson(res, 200, { ok: true, version, ...service.diagnostics() })
        return
      }

      if (path === '/' || path === '/api/ping') {
        sendJson(res, 200, {
          ok: true,
          version,
          token: provided === token,
          authMode: strict ? 'strict' : 'permissive',
          python: service.python,
          time: Date.now(),
        })
        return
      }

      if (path === '/api/doc') {
        const opened = await service.open(address)
        sendJson(res, 200, { ok: true, version, ...opened })
        return
      }

      if (path === '/api/model') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status, progress: opened.progress, error: opened.error })
          return
        }
        const from = Number(url.searchParams.get('from') || 1)
        const pages = intList(url.searchParams.get('pages'), 8)
        const wanted = pages.length > 0 ? pages : Array.from({ length: 3 }, (_, i) => from + i)
        const models = await service.pageModels(opened.doc.cache, wanted)
        sendJson(res, 200, { ok: true, version, docId: opened.doc.docId, pages: models })
        return
      }

      if (path === '/api/page') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status, progress: opened.progress })
          return
        }
        const page = Number(url.searchParams.get('p') || 1)
        if (!Number.isFinite(page) || page < 1 || page > opened.doc.pages) {
          sendJson(res, 400, { ok: false, code: 'page-out-of-range', pages: opened.doc.pages })
          return
        }
        const image = await service.pageImage(opened.doc.cache, page, Number(url.searchParams.get('dpi') || 144))
        const etag = `"${opened.doc.docId}-${page}-${image.dpi}-${image.bytes}"`
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': image.bytes,
          'cache-control': 'public, max-age=31536000, immutable',
          etag,
        })
        createReadStream(image.path).pipe(res)
        return
      }

      if (path === '/api/search') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const result = await service.search(opened.doc.cache, url.searchParams.get('q') ?? '', {
          limit: Number(url.searchParams.get('limit') || 500),
          caseSensitive: url.searchParams.get('case') === '1',
          regex: url.searchParams.get('regex') === '1',
          wholeWord: url.searchParams.get('word') === '1',
        })
        sendJson(res, 200, { ok: true, version, ...result })
        return
      }

      // ----------------------------------------------------------- translation
      if (path === '/api/translate/blocks') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const lang = url.searchParams.get('lang') || 'zh'
        const from = Number(url.searchParams.get('from') || 1)
        const to = Number(url.searchParams.get('to') || from)
        const pages = []
        for (let page = Math.max(1, from); page <= Math.min(opened.doc.pages, to); page += 1) pages.push(page)
        const result = await service.translationsOfPages(opened.doc.cache, lang, pages)
        sendJson(res, 200, {
          ok: true,
          version,
          translations: result.translations,
          missing: result.missing,
          termMisses: result.termMisses || [],
          status: service.translate.statusOf(opened.doc.cache, lang),
        })
        return
      }

      // Re-translate blocks whose cached translation ignored a confirmed term.
      // Forget the cache rows first, then run the normal background job over just
      // those blocks so the reader sees the new wording on the next poll.
      if (path === '/api/translate/retry' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const lang = (body && body.lang) || 'zh'
        const ids = new Set(Array.isArray(body && body.blockIds) ? body.blockIds.filter(id => typeof id === 'string') : [])
        if (ids.size === 0) {
          sendJson(res, 200, { ok: false, version, code: 'no-blocks', message: '没有需要重译的段落' })
          return
        }
        const pages = new Set()
        for (const id of ids) {
          const found = /^p(\d{4})b/.exec(id)
          if (found !== null) pages.add(Number(found[1]))
        }
        const all = await service.blocksOfPages(opened.doc.cache, [...pages].sort((a, b) => a - b))
        const selected = all.filter(block => ids.has(block.id))
        if (selected.length === 0) {
          sendJson(res, 200, { ok: false, version, code: 'no-blocks', message: '这些段落已不存在' })
          return
        }
        const removed = await service.translate.invalidate(opened.doc.cache, lang, selected)
        await service.translate.startJob({
          cacheDir: opened.doc.cache,
          lang,
          blocks: selected,
          address: target,
          // Never join a job that is already running: it has passed these blocks.
          retry: true,
        })
        sendJson(res, 200, {
          ok: true,
          version,
          blocks: selected.length,
          removed: removed,
          status: service.translate.statusOf(opened.doc.cache, lang),
        })
        return
      }

      if (path === '/api/translate/start' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const lang = (body && body.lang) || 'zh'
        const from = Math.max(1, Number((body && body.from) || 1))
        const to = Math.min(opened.doc.pages, Number((body && body.to) || opened.doc.pages))
        const pages = []
        for (let page = from; page <= to; page += 1) pages.push(page)
        const blocks = await service.blocksOfPages(opened.doc.cache, pages)
        if (blocks.length === 0) {
          sendJson(res, 200, { ok: false, version, code: 'no-blocks', message: '该页范围内没有可翻译的段落' })
          return
        }
        await service.translate.startJob({
          cacheDir: opened.doc.cache,
          lang,
          blocks,
          address: target,
          // `full` marks "translate the whole book": a background job that yields
          // to the visible window. Omitting it keeps the short window job default.
          mode: body && body.mode === 'full' ? 'full' : 'window',
        })
        sendJson(res, 200, { ok: true, version, blocks: blocks.length, status: service.translate.statusOf(opened.doc.cache, lang) })
        return
      }

      if (path === '/api/translate/status') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const lang = url.searchParams.get('lang') || 'zh'
        sendJson(res, 200, { ok: true, version, status: service.translate.statusOf(opened.doc.cache, lang) })
        return
      }

      if (path === '/api/translate/stop' && req.method === 'POST') {
        const body = await readJsonBody(req, 8192)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const stopped = service.translate.stop(opened.doc.cache, (body && body.lang) || 'zh')
        sendJson(res, 200, { ok: true, version, stopped })
        return
      }

      if (path === '/api/translate/text' && req.method === 'POST') {
        const body = await readJsonBody(req, 256 * 1024)
        const text = body && typeof body.text === 'string' ? body.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { ok: false, version, code: 'empty-text' })
          return
        }
        if (text.length > 12000) {
          sendJson(res, 400, { ok: false, version, code: 'text-too-long', limit: 12000 })
          return
        }
        // The term base is per document, so a selection is translated under the
        // same terminology as the page it came from. A missing or unresolvable
        // address is not an error: it only means no document terms apply, and
        // translation must still work (this is the path a bare request takes).
        let cacheDir
        const target = (body && body.address) || address || ''
        if (target !== '') {
          const lite = await service.liteCacheDir(target)
          if (lite.ok) cacheDir = lite.cacheDir
          else service.ctx.logger?.warn?.(`protocol-reader: selection translate without terms (${lite.reason})`)
        }
        const result = await service.translate.translateText(text, (body && body.lang) || 'zh', undefined, cacheDir)
        sendJson(res, 200, { ok: true, version, ...result })
        return
      }

      // ------------------------------------------------------------ annotations
      if (path === '/api/annotations' && req.method === 'GET') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const items = await service.annotations.list(opened.doc.cache, opened.doc.pages)
        sendJson(res, 200, { ok: true, version, items })
        return
      }

      if (path === '/api/annotations' && req.method === 'POST') {
        const body = await readJsonBody(req, 256 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const action = body && body.action
        if (!['create', 'update', 'delete', 'comment'].includes(action)) {
          sendJson(res, 400, { ok: false, version, code: 'bad-action' })
          return
        }
        const result = await service.annotations.mutate(opened.doc.cache, action, body || {})
        const items = await service.annotations.list(opened.doc.cache, opened.doc.pages)
        sendJson(res, 200, { ok: true, version, annotation: result, items })
        return
      }

      // Export the document's annotations into a copy of the source PDF, so they
      // are visible in Acrobat/browsers too. The source file is never modified.
      if (path === '/api/annotations/export' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const items = await service.annotations.list(opened.doc.cache, opened.doc.pages)
        if (items.length === 0) {
          sendJson(res, 200, { ok: false, version, code: 'no-annotations', message: '还没有标注可以导出' })
          return
        }
        const result = await service.exportAnnotatedPdf(opened.doc.cache, items)
        sendJson(res, 200, { version, ...result })
        return
      }

      // Export the annotations as a notes file (`<name>-notes.md` or `.json`) next
      // to the source document. `copy: true` also returns the text so the client
      // can put it on the clipboard without a second request.
      if (path === '/api/annotations/export-notes' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const items = await service.annotations.list(opened.doc.cache, opened.doc.pages)
        if (items.length === 0) {
          sendJson(res, 200, { ok: false, version, code: 'no-annotations', message: '还没有标注可以导出' })
          return
        }
        const format = body && body.format === 'json' ? 'json' : 'md'
        const result = await service.exportNotes(opened.doc.cache, items, format, { includeContent: Boolean(body && body.copy) })
        sendJson(res, 200, { version, ...result })
        return
      }

      // Smart Jump: resolvable references (figure/table/section/clause) on a page.
      if (path === '/api/refs') {
        const opened = await service.open(address)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const page = Math.max(1, Math.min(opened.doc.pages, Number(url.searchParams.get('page') || 1)))
        try {
          const refs = await service.pageRefs(opened.doc.cache, opened.resolved.resolvedPath, opened.doc, page)
          sendJson(res, 200, { ok: true, version, page, refs })
        } catch (error) {
          sendJson(res, 200, { ok: false, version, message: String(error && error.message ? error.message : error) })
        }
        return
      }

      // -------------------------------------------------------------- explanation
      if (path === '/api/explain' && req.method === 'POST') {
        const body = await readJsonBody(req, 256 * 1024)
        const target = (body && body.address) || address
        const opened = await service.open(target)
        if (!opened.ok || opened.doc === undefined) {
          sendJson(res, 200, { ok: false, version, status: opened.status })
          return
        }
        const text = body && typeof body.text === 'string' ? body.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { ok: false, version, code: 'empty-text' })
          return
        }
        if (text.length > 12000) {
          sendJson(res, 400, { ok: false, version, code: 'text-too-long', limit: 12000 })
          return
        }
        const page = Math.max(1, Math.min(opened.doc.pages, Number((body && body.page) || 1)))
        const wantsStream = String(req.headers.accept || '').includes('text/event-stream')
          || url.searchParams.get('stream') === '1'
        if (!wantsStream) {
          const explanation = await service.explain.explain({
            cacheDir: opened.doc.cache,
            page: page,
            text: text,
            document: opened.doc.fileName,
            section: body && body.section,
          })
          sendJson(res, 200, { ok: true, version, explanation })
          return
        }
        // Server-sent events: one `delta` per newly available plain-text slice,
        // then `done` with the full structured explanation.
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        const write = (event) => {
          if (res.writableEnded) return
          res.write(`data: ${JSON.stringify(event)}\n\n`)
        }
        // Some proxies buffer without an initial flush; one comment line fixes it.
        res.write(': stream\n\n')
        try {
          const explanation = await service.explain.explainStream({
            cacheDir: opened.doc.cache,
            page: page,
            text: text,
            document: opened.doc.fileName,
            section: body && body.section,
          }, (delta) => write({ type: 'delta', text: delta }))
          write({ type: 'done', explanation })
        } catch (error) {
          write({ type: 'error', message: String(error && error.message ? error.message : error) })
        }
        res.end()
        return
      }

      // ------------------------------------------------------------ knowledge base
      if (path === '/api/kb/list') {
        const items = await service.kb.list()
        sendJson(res, 200, { ok: true, version, root: service.kb.root, items })
        return
      }

      if (path === '/api/kb/status') {
        const status = await service.kb.statusOfAddress(address)
        sendJson(res, 200, { ok: true, version, ...status })
        return
      }

      if (path === '/api/kb/build' && req.method === 'POST') {
        const body = await readJsonBody(req, 16 * 1024)
        const target = (body && body.address) || address
        if (!target) {
          sendJson(res, 400, { ok: false, version, code: 'missing-address' })
          return
        }
        try {
          const job = await service.kb.build(target, { force: Boolean(body && body.force) })
          sendJson(res, 200, { ok: true, version, kbId: job.kbId, kbDir: job.kbDir, state: job.state })
        } catch (error) {
          sendJson(res, 200, {
            ok: false,
            version,
            code: error && error.code ? error.code : 'build-failed',
            message: String(error && error.message ? error.message : error),
          })
        }
        return
      }

      if (path === '/api/kb/remove' && req.method === 'POST') {
        const body = await readJsonBody(req, 16 * 1024)
        const kbId = body && body.kbId
        if (!kbId) {
          sendJson(res, 400, { ok: false, version, code: 'missing-kbid' })
          return
        }
        // `path` disambiguates when two copies of one document share a kbId: the
        // caller removes the registration for the copy it is looking at, and the
        // shared directory survives while another copy still points at it.
        const result = await service.kb.remove(kbId, { path: body.path })
        sendJson(res, 200, { ok: result.removed, version, ...result })
        return
      }

      // Verify block citations: the answer-side check that turns "the model says
      // p.291" into "the model pointed at a block that exists, on that page".
      if (path === '/api/kb/verify' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024)
        const kbId = body && body.kbId
        if (!kbId) {
          sendJson(res, 400, { ok: false, version, code: 'missing-kbid' })
          return
        }
        try {
          const result = await service.kb.verify(kbId, Array.isArray(body.citations) ? body.citations : [])
          sendJson(res, 200, { ok: true, version, ...result })
        } catch (error) {
          sendJson(res, 200, { ok: false, version, message: String(error && error.message ? error.message : error) })
        }
        return
      }

      if (path === '/api/kb/query') {
        const kbId = url.searchParams.get('kbId') || ''
        if (kbId === '') {
          sendJson(res, 400, { ok: false, version, code: 'missing-kbid' })
          return
        }
        try {
          const result = await service.kb.query(kbId, {
            q: url.searchParams.get('q') || '',
            kind: url.searchParams.get('kind') || 'pages',
            limit: Number(url.searchParams.get('limit') || 20),
            cells: url.searchParams.get('cells') === '1',
            hybrid: url.searchParams.get('hybrid') === '1',
          })
          sendJson(res, 200, { ok: true, version, ...result })
        } catch (error) {
          sendJson(res, 200, { ok: false, version, message: String(error && error.message ? error.message : error) })
        }
        return
      }

      if (path === '/api/kb/info') {
        const kbId = url.searchParams.get('kbId') || ''
        const record = await service.kb.find({ kbId })
        if (record === undefined) {
          sendJson(res, 200, { ok: false, version, code: 'not-found' })
          return
        }
        const artifacts = await service.kb.artifactsOf(kbId)
        const semantic = await service.kb.semanticStatus(kbId).catch(() => ({ available: false }))
        sendJson(res, 200, { ok: true, version, record, artifacts, semantic })
        return
      }

      // Semantic (vector) channel: status of the optional index, and build on
      // request. Building is CPU-bound and may take minutes for a 2000-page
      // standard, so the request simply waits and the caller sees progress via
      // the panel's busy state; the KB stays usable for keyword search meanwhile.
      if (path === '/api/kb/semantic') {
        const kbId = url.searchParams.get('kbId') || ''
        if (kbId === '') {
          sendJson(res, 400, { ok: false, version, code: 'missing-kbid' })
          return
        }
        try {
          const status = await service.kb.semanticStatus(kbId)
          sendJson(res, 200, { ok: true, version, ...status })
        } catch (error) {
          sendJson(res, 200, { ok: false, version, message: String(error && error.message ? error.message : error) })
        }
        return
      }
      if (path === '/api/kb/embed' && req.method === 'POST') {
        const body = await readJsonBody(req, 16 * 1024)
        const kbId = body && body.kbId
        if (!kbId) {
          sendJson(res, 400, { ok: false, version, code: 'missing-kbid' })
          return
        }
        try {
          const result = await service.kb.embed(kbId)
          sendJson(res, 200, { ok: true, version, ...result })
        } catch (error) {
          sendJson(res, 200, {
            ok: false, version,
            code: error && error.code ? error.code : 'embed-failed',
            message: String(error && error.message ? error.message : error),
          })
        }
        return
      }

      // ------------------------------------------------------- fallback renderer
      // Everything below exists so the reader still works when the Host cannot
      // model a document (no Python, no PyMuPDF, or a format the model cannot
      // open). The browser renders with pdf.js and sends back whatever the Host
      // needs, so none of these routes touch the Python tooling.
      if (path === '/api/probe') {
        const probe = await service.probe()
        // The probe describes Python, not the plugin: keep `version` meaning the
        // plugin version and report the interpreter version separately.
        const { version: pythonVersion, ...rest } = probe
        sendJson(res, 200, { ok: true, version, pythonVersion, ...rest })
        return
      }

      if (path === '/api/raw') {
        if (address === '') {
          sendJson(res, 400, { ok: false, version, code: 'missing-address' })
          return
        }
        const resolved = await resolveAddressForRaw(service, address)
        if (!resolved.ok) {
          sendJson(res, 200, { ok: false, version, code: resolved.reason })
          return
        }
        // Only the formats the browser renderer can actually parse are served. This
        // route used to stream any readable file and label all of it
        // `application/pdf`, which turned it into an arbitrary-local-file reader for
        // anything that could reach loopback.
        const mediaType = RAW_MEDIA_TYPES[extname(resolved.path).toLowerCase()]
        if (mediaType === undefined) {
          sendJson(res, 415, {
            ok: false,
            version,
            code: 'unsupported-format',
            ext: extname(resolved.path).toLowerCase(),
          })
          return
        }
        const info = await stat(resolved.path).catch(() => undefined)
        if (info === undefined || !info.isFile()) {
          sendJson(res, 404, { ok: false, version, code: 'not-a-file' })
          return
        }
        res.writeHead(200, {
          'content-type': mediaType,
          'content-length': info.size,
          'cache-control': 'no-store',
        })
        // Destroy the read stream when the response closes. `pipe` alone leaves the
        // source open when the client aborts (pdf.js does that when the renderer is
        // switched mid-load), and on Windows an open handle keeps the file locked —
        // which made the source PDF impossible to overwrite while a tab held it.
        const stream = createReadStream(resolved.path)
        stream.on('error', () => {
          if (!res.writableEnded) res.end()
        })
        res.on('close', () => {
          if (!stream.destroyed) stream.destroy()
        })
        stream.pipe(res)
        return
      }

      if (path.startsWith('/api/static/')) {
        serveAsset(path.slice('/api/static/'.length), res)
        return
      }

      // The browser fallback renderer, served from a fixed path. It is a classic
      // script that publishes itself on a global, so the page needs no module
      // loader cooperation to use it.
      if (path === '/api/chunk') {
        serveFile(CHUNK_PATH, 'text/javascript; charset=utf-8', res)
        return
      }

      if (path === '/api/lite/annotations') {
        if (req.method === 'GET') {
          const target = address || url.searchParams.get('address') || ''
          const light = await service.liteAnnotations(target)
          if (!light.ok) {
            sendJson(res, 200, { ok: false, version, code: light.reason })
            return
          }
          sendJson(res, 200, { ok: true, version, items: await light.listRaw() })
          return
        }
        const body = await readJsonBody(req, 256 * 1024)
        // A POST may carry the address in the body rather than the query string.
        const target = (body && body.address) || address || url.searchParams.get('address') || ''
        const light = await service.liteAnnotations(target)
        if (!light.ok) {
          sendJson(res, 200, { ok: false, version, code: light.reason })
          return
        }
        const action = body && body.action
        if (!['create', 'update', 'delete', 'comment'].includes(action)) {
          sendJson(res, 400, { ok: false, version, code: 'bad-action' })
          return
        }
        const result = await light.mutate(action, body || {})
        sendJson(res, 200, { ok: true, version, annotation: result, items: await light.listRaw() })
        return
      }

      if (path === '/api/lite/translate' && req.method === 'POST') {
        const body = await readJsonBody(req, 512 * 1024)
        const target = (body && body.address) || address
        const light = await service.liteTranslate(target)
        if (!light.ok) {
          sendJson(res, 200, { ok: false, version, code: light.reason })
          return
        }
        const blocks = Array.isArray(body && body.blocks) ? body.blocks : []
        const known = blocks
          .filter(block => block && typeof block.id === 'string' && typeof block.text === 'string' && block.text.trim() !== '')
          .slice(0, 400)
        const result = await light.translate(known, (body && body.lang) || 'zh')
        sendJson(res, 200, { ok: true, version, ...result })
        return
      }

      if (path === '/api/lite/explain' && req.method === 'POST') {
        const body = await readJsonBody(req, 256 * 1024)
        const text = body && typeof body.text === 'string' ? body.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { ok: false, version, code: 'empty-text' })
          return
        }
        const explanation = await service.explain.explain({
          cacheDir: undefined,
          page: Math.max(1, Number((body && body.page) || 1)),
          text: text,
          document: (body && body.document) || '',
          section: body && body.section,
          allowNoCache: true,
        })
        sendJson(res, 200, { ok: true, version, explanation })
        return
      }

      // ------------------------------------------------------- terminology base
      if (path === '/api/terms') {
        // GET carries the address in the query string, POST in the body; the cache
        // directory has to be resolved before either branch can do anything.
        const body = req.method === 'GET' ? undefined : await readJsonBody(req, 1024 * 1024)
        const target = (body && body.address) || address || url.searchParams.get('address') || ''
        const lite = await service.liteCacheDir(target)
        if (!lite.ok) {
          sendJson(res, 200, { ok: false, version, code: lite.reason })
          return
        }
        if (req.method === 'GET') {
          const entries = await service.terms.load(lite.cacheDir)
          const stats = await service.terms.stats(lite.cacheDir)
          sendJson(res, 200, { ok: true, version, entries, stats })
          return
        }
        const action = body && body.action
        if (action === 'merge') {
          const entries = await service.terms.merge(lite.cacheDir, Array.isArray(body.entries) ? body.entries : [])
          sendJson(res, 200, { ok: true, version, entries, stats: await service.terms.stats(lite.cacheDir) })
          return
        }
        // Pull the prose-defined term candidates the knowledge base found and add
        // the ones the term base does not have yet (status candidate, source auto).
        if (action === 'seed-auto') {
          const result = await service.terms.mergeAutoCandidates(lite.cacheDir)
          sendJson(res, 200, {
            ok: true,
            version,
            added: result.added,
            entries: result.entries,
            stats: await service.terms.stats(lite.cacheDir),
          })
          return
        }
        if (action === 'remove') {
          const entries = await service.terms.remove(lite.cacheDir, body.en)
          sendJson(res, 200, { ok: true, version, entries, stats: await service.terms.stats(lite.cacheDir) })
          return
        }
        if (action === 'confirm') {
          // `en` confirms one row; without it, every row that already has a name.
          if (typeof body.en === 'string' && body.en.trim() !== '') {
            const entries = await service.terms.merge(lite.cacheDir, [{ en: body.en, zh: body.zh, status: 'confirmed' }])
            sendJson(res, 200, { ok: true, version, entries, confirmed: 1, stats: await service.terms.stats(lite.cacheDir) })
            return
          }
          const result = await service.terms.confirmAll(lite.cacheDir, { only: body.only })
          sendJson(res, 200, {
            ok: true,
            version,
            entries: result.entries,
            confirmed: result.confirmed,
            stats: await service.terms.stats(lite.cacheDir),
          })
          return
        }
        if (action === 'generate') {
          try {
            const result = await service.terms.generate(lite.cacheDir, { limit: body.limit })
            sendJson(res, 200, {
              ok: true,
              version,
              proposed: result.proposed,
              raw: result.raw,
              entries: result.entries,
              stats: await service.terms.stats(lite.cacheDir),
            })
          } catch (error) {
            sendJson(res, 200, { ok: false, version, code: 'generate-failed', message: String(error && error.message ? error.message : error) })
          }
          return
        }
        if (action === 'import') {
          const text = typeof body.text === 'string' ? body.text : ''
          const result = await service.terms.importTsv(lite.cacheDir, text, { replace: body.replace === true })
          sendJson(res, 200, { ok: true, version, imported: result.imported, entries: result.entries, stats: await service.terms.stats(lite.cacheDir) })
          return
        }
        if (action === 'export') {
          const text = await service.terms.exportTsv(lite.cacheDir)
          let file
          try {
            file = await service.terms.exportToFile(lite.cacheDir, lite.resolvedPath)
          } catch {
            // Writing beside the document can fail (read-only location); the text
            // is still returned so the caller can show it.
            file = undefined
          }
          sendJson(res, 200, { ok: true, version, text, file })
          return
        }
        sendJson(res, 400, { ok: false, version, code: 'bad-action' })
        return
      }

      sendJson(res, 404, { ok: false, code: 'no-route', path, version })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'internal', message, version })
      else res.destroy()
    } finally {
      service.recordRequest({
        method: req.method,
        path,
        address: address ? 'yes' : undefined,
        status: res.statusCode,
        ms: Date.now() - started,
      })
    }
  }
}
