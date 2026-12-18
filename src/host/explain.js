/**
 * Protocol-semantic explanation.
 *
 * A generic "explain this" answer is close to useless for a standard: what a
 * reader needs from a clause is its *force* (shall / should / may), who owes the
 * obligation, under which conditions, what it cross-references, and where the
 * text is ambiguous. That structure is what this prompt asks for, and the answer
 * is validated into a fixed shape so the UI can render it and resolve every
 * cross-reference to a page.
 *
 * Cross-references are resolved on the Host against the document's own outline
 * and cleaned page text: a reference that cannot be located comes back with
 * `page: null` instead of a guessed page number.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Reference shapes that appear in protocol standards. */
const REF_PATTERN = /\b(?:[Co]\d+-\d+|\d+(?:\.\d+){2,})\b/g

/** System prompt: the analyst contract. */
const SYSTEM = [
  'You are a protocol standards analyst helping an engineer read a specification.',
  'Read the given clause and answer with STRICT JSON only (no markdown, no prose):',
  '{',
  '  "plain": "one or two sentences of plain Chinese restating the clause",',
  '  "clauseType": "requirement|recommendation|permission|definition|rationale|procedure|test|other",',
  '  "obligation": { "subject": "who must act", "verb": "shall|shall not|should|should not|may|must|none", "strength": "mandatory|recommended|optional|informative" },',
  '  "conditions": ["preconditions or branches the clause depends on"],',
  '  "crossRefs": [{ "ref": "9.6.1.5 or C9-26 as written", "why": "why it matters here" }],',
  '  "terms": [{ "en": "identifier term as written", "zh": "Chinese rendering" }],',
  '  "ambiguities": ["places where the text is underspecified or easy to misread"],',
  '  "next": ["sections worth reading next"]',
  '}',
  'Rules: never invent clause numbers or page numbers; copy identifiers exactly as written; keep Chinese concise and technical; empty arrays are fine.',
  'Put the "plain" key FIRST in the object so a reader can show it while the rest streams in.',
].join('\n')

/** Incrementally extract the `plain` string value from a partially received JSON reply. */
export function partialPlain(raw) {
  const at = String(raw || '').indexOf('"plain"')
  if (at === -1) return ''
  const colon = raw.indexOf(':', at + 7)
  if (colon === -1) return ''
  let start = raw.indexOf('"', colon + 1)
  if (start === -1) return ''
  start += 1
  let out = ''
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index]
    if (char === '\\') {
      const next = raw[index + 1]
      if (next === undefined) break
      if (next === 'n') out += '\n'
      else if (next === 't') out += '\t'
      else if (next === 'r') out += ''
      else if (next === '"') out += '"'
      else if (next === '\\') out += '\\'
      else if (next === 'u') {
        const hex = raw.slice(index + 2, index + 6)
        if (hex.length < 4) break
        const code = Number.parseInt(hex, 16)
        if (Number.isFinite(code)) out += String.fromCharCode(code)
        index += 4
      } else out += next
      index += 1
      continue
    }
    if (char === '"') break
    out += char
  }
  return out
}

/** Pull the first JSON object out of a model reply. */
export function parseJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?/gim, '')
    .replace(/```$/gim, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return undefined
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Normalize one string field, bounded. */
function str(value, limit = 400) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

/** Normalize a list of short strings. */
function strList(value, limit = 6, each = 200) {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, limit).map(item => item.trim().slice(0, each))
}

/**
 * The explanation service.
 */
export class ExplainService {
  /**
   * @param ctx - plugin context (optional `llm`, `agentDefaultModel`).
   * @param config - plugin configuration.
   * @param docs - the document service (page models and search).
   */
  constructor(ctx, config, docs) {
    this.ctx = ctx
    this.config = config
    this.docs = docs
    /** cacheDir -> { pages: Map<normalized section, page>, loaded } */
    this.outlineIndexes = new Map()
  }

  /** Resolve the model route, preferring explicit configuration. */
  resolveModel() {
    const configured = this.config.explainModel
    if (configured && configured.provider && configured.model) return configured
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (defaultModel !== undefined) {
      const current = defaultModel.currentSelection()
      if (current && current.provider && current.model) return { provider: current.provider, model: current.model }
    }
    throw new Error('no explanation model available')
  }

  /** Outline-derived section → page map for one document (built once). */
  async outlineIndex(cacheDir) {
    const existing = this.outlineIndexes.get(cacheDir)
    if (existing !== undefined) return existing
    const index = { pages: new Map(), loaded: true }
    try {
      const doc = JSON.parse(await readFile(join(cacheDir, 'doc.json'), 'utf8'))
      for (const entry of doc.outline || []) {
        const match = /^(\d+(?:\.\d+)*)/.exec(String(entry.title || '').trim())
        if (match) {
          const key = match[1]
          if (!index.pages.has(key)) index.pages.set(key, entry.page)
        }
      }
    } catch {
      // A document without an outline simply resolves nothing here.
    }
    this.outlineIndexes.set(cacheDir, index)
    return index
  }

  /**
   * Find the page of one reference, preferring the document's own outline.
   * @param cacheDir - cache directory.
   * @param ref - reference as written in the clause.
   * @returns the page, or `null` when it cannot be located.
   */
  async resolveRef(cacheDir, ref) {
    const clean = String(ref || '').trim().replace(/[),.;:]$/, '')
    if (clean === '') return null
    // The browser fallback renderer has no Host-side outline or page text, so a
    // reference cannot be resolved and is reported as unknown rather than guessed.
    if (cacheDir === undefined) return null
    const index = await this.outlineIndex(cacheDir)
    const section = /^(\d+(?:\.\d+)*)/.exec(clean)
    if (section) {
      for (const [key, page] of index.pages) {
        if (key === section[1] || key.startsWith(section[1] + '.')) return page
      }
    }
    try {
      const found = await this.docs.search(cacheDir, clean, 1)
      const hit = found.hits && found.hits[0]
      if (hit !== undefined) return hit.page
    } catch {
      // Fall through to "unknown".
    }
    return null
  }

  /**
   * Collect the reading context around the selected text.
   * @param cacheDir - cache directory.
   * @param page - 1-based page number.
   * @param text - the selected text.
   * @returns `{ before, after, section, chapter, page }`.
   */
  async contextOf(cacheDir, page, text) {
    try {
      const model = await this.docs.pageModel(cacheDir, page)
      const blocks = model.blocks || []
      const needle = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60).toLowerCase()
      let anchor = -1
      for (let index = 0; index < blocks.length; index += 1) {
        const blockText = String(blocks[index].textNorm || blocks[index].text || '').toLowerCase()
        if (needle !== '' && blockText.includes(needle)) { anchor = index; break }
      }
      if (anchor === -1) anchor = 0
      return {
        section: blocks[anchor] ? blocks[anchor].section : undefined,
        chapter: blocks[anchor] ? blocks[anchor].chapter : undefined,
        before: blocks.slice(Math.max(0, anchor - 1), anchor).map(block => block.text).join('\n').slice(-600),
        after: blocks.slice(anchor + 1, anchor + 3).map(block => block.text).join('\n').slice(0, 700),
      }
    } catch {
      return { before: '', after: '' }
    }
  }

  /**
   * Explain one clause, streaming the plain-language part as it arrives.
   *
   * The reply is JSON, so the stream is consumed twice: `partialPlain` pulls the
   * growing `plain` value out of the partial object for progressive display (the
   * prompt asks for that key first), and the finished text is parsed into the
   * full structure.
   *
   * @param options - cache directory, page, selected text, and optional title.
   * @param onDelta - called with newly available plain text.
   * @returns the validated explanation with resolved cross-references.
   */
  async explainStream(options, onDelta) {
    const { cacheDir, page, text } = options
    const model = this.resolveModel()
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('llm service unavailable')
    // `cacheDir` is absent in the browser fallback renderer, which has no Host
    // page model; the selected text is then the whole context.
    const context = cacheDir === undefined
      ? { section: options.section, chapter: undefined, before: '', after: '' }
      : await this.contextOf(cacheDir, page, text)
    const request = {
      document: options.document || '',
      page: page,
      section: context.section || options.section || '',
      clauseText: String(text).slice(0, 6000),
      contextBefore: context.before,
      contextAfter: context.after,
    }
    let raw = ''
    let sent = 0
    for await (const chunk of llm.stream({
      provider: model.provider,
      model: model.model,
      ...(this.config.explainReasoningEffort ? { reasoningEffort: this.config.explainReasoningEffort } : {}),
      system: SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(request) }] }],
      temperature: 0.2,
      maxTokens: 2200,
    })) {
      if (chunk === undefined || chunk === null) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        raw += chunk.text
        if (onDelta !== undefined) {
          const plain = partialPlain(raw)
          if (plain.length > sent) {
            onDelta(plain.slice(sent))
            sent = plain.length
          }
        }
      } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
        throw new Error(chunk.reason.failure ? chunk.reason.failure.message : 'model error')
      }
    }
    const parsed = parseJsonObject(raw)
    if (parsed === undefined) throw new Error('模型返回的不是合法 JSON')
    const obligation = parsed.obligation !== null && typeof parsed.obligation === 'object' ? parsed.obligation : {}
    const crossRefs = Array.isArray(parsed.crossRefs) ? parsed.crossRefs : []
    const resolved = []
    const seen = new Set()
    for (const entry of crossRefs.slice(0, 8)) {
      const ref = str(entry && entry.ref, 60)
      if (ref === '' || seen.has(ref)) continue
      seen.add(ref)
      resolved.push({ ref: ref, why: str(entry && entry.why, 240), page: await this.resolveRef(cacheDir, ref) })
    }
    // References written in the clause that the model did not list are still
    // useful, so they are appended with their resolved page.
    const inText = String(text).match(REF_PATTERN) || []
    for (const ref of inText.slice(0, 8)) {
      if (seen.has(ref)) continue
      seen.add(ref)
      resolved.push({ ref: ref, why: '', page: await this.resolveRef(cacheDir, ref) })
    }
    const terms = Array.isArray(parsed.terms)
      ? parsed.terms.filter(entry => entry && typeof entry.en === 'string').slice(0, 8)
        .map(entry => ({ en: str(entry.en, 80), zh: str(entry.zh, 80) }))
      : []
    return {
      plain: str(parsed.plain, 800),
      clauseType: str(parsed.clauseType, 40) || 'other',
      obligation: {
        subject: str(obligation.subject, 120),
        verb: str(obligation.verb, 40),
        strength: str(obligation.strength, 40),
      },
      conditions: strList(parsed.conditions),
      crossRefs: resolved,
      terms: terms,
      ambiguities: strList(parsed.ambiguities),
      next: strList(parsed.next, 4),
      page: page,
      section: context.section || '',
      model: `${model.provider}/${model.model}`,
    }
  }

  /**
   * Explain one clause without streaming.
   * @param options - cache directory, page, selected text, and optional document title.
   * @returns the validated explanation with resolved cross-references.
   */
  async explain(options) {
    return await this.explainStream(options, undefined)
  }
}
