/**
 * Browser-side PDF renderer (the fallback that needs no Python).
 *
 * Bundled into `client.pdfjs.js`, served by the plugin's own Host route, and
 * loaded lazily by `client.js` only when the Host cannot model a document — or
 * when the user asks for it. It reproduces the slice of the Host contract the
 * reader needs:
 *
 *   open(bytes)          -> { pages, pageSizes, outline }
 *   render(page, dpi)    -> { url, bytes } of a PNG
 *   model(page)          -> { words, blocks } in the same normalized shape the
 *                           Host model uses, so selection, highlighting and the
 *                           bilingual column work unchanged
 *
 * Word and block geometry lives in `pdfjs-model.js`, which is DOM-free and
 * unit-tested in Node against the real pdf.js text layer.
 */
import * as pdfjs from '../../node_modules/pdfjs-dist/build/pdf.min.mjs'
import workerBase64 from './pdfjs-worker-b64.js'
import { analyseDocument, buildBlocks, itemToWords } from './pdfjs-model.js'

/** The page size used when a page reports nothing usable. */
const FALLBACK_SIZE = [612, 792]
/** How many pages to sample when measuring document-wide conventions. */
const ANALYSIS_SAMPLE = 40
/**
 * Bounded caches inside one browser-rendered document.
 *
 * These used to grow for every page ever touched: searching a 2,000-page PDF
 * cached all 2,000 page models, and `pageSizes()` cached every page proxy. The
 * client's `MODEL_CACHE` eviction could not free them because the source kept
 * its own references. Oldest entries are dropped (simple LRU); a miss simply
 * re-reads the page from pdf.js.
 */
const PAGE_CACHE_LIMIT = 24
const MODEL_CACHE_LIMIT = 60
/** Insert into a Map as most-recent, evicting the oldest beyond `limit`. */
function touchBounded(map, key, value, limit) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Decode the inlined worker and start it from a blob URL. */
function installWorker() {
  try {
    const binary = atob(workerBase64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
  } catch {
    // Without a worker pdf.js parses on the main thread, which still works.
    return undefined
  }
}

const workerUrl = installWorker()
if (workerUrl !== undefined) pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/** Base URL for the runtime assets the Host serves (cMaps, fonts, wasm). */
function assetBase() {
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : ''
  return `${origin}/protocol-reader/static/`
}

/**
 * One open PDF document.
 */
class BrowserPdf {
  constructor(document) {
    this.document = document
    this.pages = document.numPages
    this.pageCache = new Map()
    /** page number -> resolved model */
    this.models = new Map()
    /** page number -> in-flight model promise */
    this.pending = new Map()
    /** page number -> resolved page proxy */
    this.sizes = undefined
  }

  /** Page geometry, in the order the reader expects (index 0 is page 1). */
  async pageSizes() {
    if (this.sizes !== undefined) return this.sizes
    const sizes = []
    for (let page = 1; page <= this.pages; page += 1) {
      try {
        const view = await this.page(page)
        const box = view.getViewport({ scale: 1 })
        sizes.push([round2(box.width), round2(box.height)])
      } catch {
        sizes.push(FALLBACK_SIZE)
      }
    }
    this.sizes = sizes
    return sizes
  }

  /** One pdf.js page proxy, cached (bounded LRU). */
  async page(number) {
    const cached = this.pageCache.get(number)
    if (cached !== undefined) {
      touchBounded(this.pageCache, number, cached, PAGE_CACHE_LIMIT)
      return cached
    }
    const proxy = await this.document.getPage(number)
    touchBounded(this.pageCache, number, proxy, PAGE_CACHE_LIMIT)
    return proxy
  }

  /** Outline entries resolved to 1-based page numbers. */
  async outline() {
    if (this.resolvedOutline !== undefined) return this.resolvedOutline
    const raw = await this.document.getOutline().catch(() => null)
    const out = []
    const walk = async (entries, level) => {
      for (const entry of entries) {
        let page = 1
        try {
          const destination = typeof entry.dest === 'string'
            ? await this.document.getDestination(entry.dest)
            : entry.dest
          if (Array.isArray(destination) && destination[0] !== undefined) {
            page = (await this.document.getPageIndex(destination[0])) + 1
          }
        } catch {
          page = 1
        }
        out.push({ level: Math.min(6, level), title: String(entry.title || '').slice(0, 160), page })
        if (Array.isArray(entry.items) && entry.items.length > 0) await walk(entry.items, level + 1)
      }
    }
    if (Array.isArray(raw)) await walk(raw, 1)
    this.resolvedOutline = out
    return out
  }

  /** Render one page to a PNG object URL. */
  async render(number, dpi) {
    const view = await this.page(number)
    const scale = Math.max(0.1, (Number(dpi) || 144) / 72)
    const viewport = view.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const context = canvas.getContext('2d', { alpha: false })
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await view.render({ canvasContext: context, viewport: viewport, canvas: canvas }).promise
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (blob === null) throw new Error('canvas.toBlob returned null')
    return { url: URL.createObjectURL(blob), bytes: blob.size }
  }

  /** Word/block model for one page. */
  async model(number) {
    const cached = this.models.get(number)
    if (cached !== undefined) {
      touchBounded(this.models, number, cached, MODEL_CACHE_LIMIT)
      return cached
    }
    const pending = this.pending.get(number)
    if (pending !== undefined) return pending
    const task = (async () => {
      const analysis = await this.analysis()
      const view = await this.page(number)
      const viewport = view.getViewport({ scale: 1 })
      const content = await view.getTextContent()
      const words = []
      let index = 0
      for (const item of content.items) {
        if (item === null || typeof item !== 'object') continue
        const before = words.length
        itemToWords(item, viewport, words, pdfjs.Util.transform)
        for (let cursor = before; cursor < words.length; cursor += 1) {
          words[cursor].i = index
          index += 1
        }
      }
      const built = buildBlocks(words, { drop: analysis.drop, bodySize: analysis.bodySize })
      const model = {
        page: number,
        width: round2(viewport.width),
        height: round2(viewport.height),
        // Only words that survived furniture removal are reported, so the word
        // layer's indices match the block text and highlights cannot land on a
        // running header.
        words: built.keptWords,
        blocks: built.blocks,
        droppedWords: words.length - built.keptWords.length,
        text: built.blocks.map(block => block.text).join('\n'),
      }
      touchBounded(this.models, number, model, MODEL_CACHE_LIMIT)
      this.pending.delete(number)
      return model
    })()
    this.pending.set(number, task)
    // A failed page model must not stay cached as a rejected promise: drop the
    // in-flight entry so a later retry actually tries again.
    task.catch(() => undefined).finally(() => {
      if (this.pending.get(number) === task) this.pending.delete(number)
    })
    return task
  }

  /**
   * Document-wide statistics: running furniture signatures and the body size.
   *
   * The Host measures the same things in `py/docmodel.py`; without them the
   * browser renderer would translate page furniture, let highlights land on it,
   * and misclassify headings. Computed once, from a sample of pages.
   */
  async analysis() {
    if (this.analysisResult !== undefined) return this.analysisResult
    if (this.analysisPending !== undefined) return this.analysisPending
    this.analysisPending = (async () => {
      const step = Math.max(1, Math.ceil(this.pages / ANALYSIS_SAMPLE))
      const sampled = []
      for (let page = 1; page <= this.pages; page += step) sampled.push(page)
      const collected = []
      for (const page of sampled) {
        try {
          const view = await this.page(page)
          const viewport = view.getViewport({ scale: 1 })
          const content = await view.getTextContent()
          const words = []
          for (const item of content.items) {
            if (item === null || typeof item !== 'object') continue
            itemToWords(item, viewport, words, pdfjs.Util.transform)
          }
          collected.push(words)
        } catch {
          // A page that cannot be read simply does not contribute evidence.
        }
      }
      this.analysisResult = analyseDocument(collected)
      return this.analysisResult
    })()
    return this.analysisPending
  }

  /** Release pdf.js resources. */
  destroy() {
    this.models.clear()
    this.pending.clear()
    this.pageCache.clear()
    try {
      this.document.destroy()
    } catch {
      // Already released.
    }
  }
}

/** Round to two decimals. */
function round2(value) {
  return Math.round(value * 100) / 100
}



/**
 * Open a PDF from raw bytes.
 * @param bytes - the file contents.
 * @param options - `onProgress` callback for the loading phase.
 * @returns a `BrowserPdf`.
 */
async function open(bytes, options = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const params = {
    data: data,
    cMapUrl: `${assetBase()}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetBase()}standard_fonts/`,
    wasmUrl: `${assetBase()}wasm/`,
    isEvalSupported: false,
    useSystemFonts: true,
  }
  const task = pdfjs.getDocument(params)
  if (options.onProgress !== undefined) task.onProgress = options.onProgress
  const document = await task.promise
  return new BrowserPdf(document)
}

/** Version facts, surfaced through the Host diagnostics channel. */
const info = { version: pdfjs.version, worker: workerUrl !== undefined }

// The chunk is a classic script loaded on demand by `client.js` through a Host
// route that the plugin itself owns. It publishes onto a fixed global rather than
// participating in the page's module loader: the loader's relative-chunk
// resolution depends on how the plugin bundle is mounted, while a script tag to
// the plugin's own HTTP prefix behaves the same everywhere.
window.__PROTOCOL_READER_PDFJS__ = { open: open, info: info }
