/**
 * Translation service: block-level translation through the Harness LLM service.
 *
 * Design notes (see docs/PLAN.md §4.3):
 *  - The unit is a **block** taken from the document model, so a translation can
 *    be aligned to the original page and re-rendered after any layout change.
 *  - Every result is cached in `<cache>/translate/<lang>.jsonl` keyed by the
 *    normalized text hash, so re-reading, re-opening and re-installing never pay
 *    twice. A changed glossary or model produces a different key.
 *  - Requests are batched as JSON in / JSON out. A block that comes back missing
 *    or unparsable is retried alone once, then reported as `failed` — a failed
 *    block is always visible in the UI, never silently replaced by the original.
 */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** How many block-groups are translated concurrently. */
const CONCURRENCY = 3
/** Characters per LLM request (approximate, keeps JSON output small and reliable). */
const MAX_CHARS_PER_REQUEST = 6000
/** Upper bound on cached translations per document and language. */
const MAX_ENTRIES = 200000

/**
 * Stable hash of a translation input.
 *
 * The glossary fingerprint is part of the key: when the reviewer confirms a new
 * term, translations produced under the old term base must not be served again,
 * and this is what makes them unreachable without deleting the cache file.
 */
export function translationKey(text, lang, model, glossaryFingerprint = 'none') {
  return createHash('sha1')
    .update(`${lang}\u0000${model}\u0000${glossaryFingerprint}\u0000${text}`)
    .digest('hex')
    .slice(0, 20)
}

/**
 * Normalized source text for the translation memory.
 *
 * NFKC + whitespace collapse, but case is kept: `shall` vs `Shall`, `RC` vs `rc`
 * and `P_Key` are different text for a standard's translator.
 */
export function normalizeForTm(text) {
  return String(text === undefined || text === null ? '' : text)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Translation-memory key: source text + language + model, **not** the term base.
 *
 * The document cache is keyed by the term-base fingerprint so a confirmed term
 * forces re-translation; the memory is keyed by content so the same sentence is
 * not paid for twice across documents. The two coexist because the memory is only
 * reused when its translation does not contradict the *current* term base
 * (`missingGlossaryTerms` is empty) — a confirmed term that appears in a sentence
 * makes the old memory row ineligible by itself.
 */
export function tmKey(text, lang, model) {
  return createHash('sha1')
    .update(`${lang}\u0000${model}\u0000${normalizeForTm(text)}`)
    .digest('hex')
    .slice(0, 20)
}

/** Human-readable target languages for prompts, keyed by the language code used in caches/TM. */
export const TRANSLATE_LANGUAGE_NAMES = {
  zh: 'Simplified Chinese',
  'zh-cn': 'Simplified Chinese',
  'zh-hans': 'Simplified Chinese',
  'zh-tw': 'Traditional Chinese',
  'zh-hant': 'Traditional Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  en: 'English',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  ru: 'Russian',
}

/**
 * Resolve a target-language code to the name used in prompts.
 *
 * Selection translation used to hardcode "Simplified Chinese" while the route
 * accepted any `lang` and keyed caches/TM by it: `lang=ja` returned Chinese and
 * stored it under the Japanese bucket, where it was later reused as Japanese.
 * @param lang - language code.
 * @returns prompt-ready language name.
 */
export function languageNameOf(lang) {
  const code = String(lang === undefined || lang === null || lang === '' ? 'zh' : lang).toLowerCase()
  if (TRANSLATE_LANGUAGE_NAMES[code] !== undefined) return TRANSLATE_LANGUAGE_NAMES[code]
  if (code.startsWith('zh')) return 'Simplified Chinese'
  return String(lang)
}

/** Default fuzzy-match threshold (Dice coefficient on character bigrams). */
export const TM_FUZZY_THRESHOLD = 0.75
/**
 * Articles that may occupy the same slot in two otherwise identical sentences.
 *
 * This is deliberately tiny. A fuzzy match is a *reuse of an existing
 * translation*, not a new translation: if `shall` became `shall not`,
 * `requester` became `responder`, or `packet` became `packets`, the old
 * translation would be a confident lie. Only the articles `a`/`an`/`the` are
 * interchangeable, and only in the same position (the guard compares placeholder
 * sequences, so inserting/removing an article is rejected too). `that` is NOT
 * safe: it is just as often a demonstrative ("that timer" vs "the timer"), and
 * `which` can be interrogative — both are treated as content words. Everything
 * else — numbers, signs, comparators, units, identifiers, modal verbs, negation,
 * glossary terms, ordinary nouns — must be identical. Matches that fail this
 * guard are never reused; the block goes to the model.
 */
export const TM_FUZZY_EQUIVALENT = new Map([['a', '<article>'], ['an', '<article>'], ['the', '<article>']])
/** The interchangeable words (`a`/`an`/`the`). Kept as a Set for callers/tests. */
export const TM_FUZZY_SAFE_WORDS = new Set(TM_FUZZY_EQUIVALENT.keys())

/**
 * Lowercased tokens of a normalized source text.
 *
 * Words keep internal `_ - / .` so identifiers (`P_Key`, `C9-26`, `9.6.1.5`) and
 * decimals (`1.5`) stay one token. Operator and sign characters are kept as
 * their own tokens — dropping them as "punctuation" made `< 5` / `> 5`, `-1` /
 * `+1` and `10` / `10%` look identical to the guard below.
 */
export function fuzzyTokens(text) {
  return normalizeForTm(text).toLowerCase().match(/[a-z0-9]+(?:[._\/-][a-z0-9]+)*|[<>≤≥=≠±+%×÷*\/^~≈¬&|!−-]/g) || []
}

/** Character-bigram counts of a token list joined with single spaces. */
export function fuzzyBigrams(tokens) {
  const joined = tokens.join(' ')
  const grams = new Map()
  for (let index = 0; index + 1 < joined.length; index += 1) {
    const gram = joined.slice(index, index + 2)
    grams.set(gram, (grams.get(gram) || 0) + 1)
  }
  return grams
}

/**
 * Dice coefficient on character bigrams of two normalized token lists.
 * @returns a number in `[0, 1]`.
 */
export function fuzzySimilarity(leftTokens, rightTokens, leftGrams, rightGrams) {
  const left = leftGrams || fuzzyBigrams(leftTokens)
  const right = rightGrams || fuzzyBigrams(rightTokens)
  let leftCount = 0
  for (const count of left.values()) leftCount += count
  let rightCount = 0
  for (const count of right.values()) rightCount += count
  if (leftCount === 0 || rightCount === 0) return 0
  let common = 0
  for (const [gram, count] of left) {
    const other = right.get(gram)
    if (other !== undefined) common += Math.min(count, other)
  }
  return (2 * common) / (leftCount + rightCount)
}

/**
 * Whether two token lists are identical up to articles `a`/`an`/`the` in the same
 * positions. Lengths must match exactly and every position must agree after
 * mapping articles to a placeholder — so reordering, insertion, deletion, a
 * changed symbol (`<` vs `>`), sign, unit, number or word all fail the guard.
 */
export function fuzzyGuard(sourceTokens, memoryTokens) {
  if (!Array.isArray(sourceTokens) || !Array.isArray(memoryTokens)) return false
  if (sourceTokens.length === 0 || memoryTokens.length === 0) return false
  if (sourceTokens.length !== memoryTokens.length) return false
  for (let index = 0; index < sourceTokens.length; index += 1) {
    const left = TM_FUZZY_EQUIVALENT.get(sourceTokens[index]) || sourceTokens[index]
    const right = TM_FUZZY_EQUIVALENT.get(memoryTokens[index]) || memoryTokens[index]
    if (left !== right) return false
  }
  return true
}

/** Index record for fuzzy TM lookup, built from a memory row that carries `source`. */
function fuzzyRecord(row) {
  const tokens = fuzzyTokens(row.source)
  if (tokens.length === 0 || tokens.length > 400) return undefined
  const grams = fuzzyBigrams(tokens)
  let count = 0
  for (const value of grams.values()) count += value
  return { key: row.key, model: row.model, lang: row.lang, text: row.text, source: row.source, tokens, grams, count }
}

/**
 * Build a case-insensitive, word-bounded matcher for one English term.
 *
 * Word boundaries matter: a bare `includes()` let the two-letter term `AM` match
 * inside `parameter`, and `RC` match inside `source`, which both injected noise
 * into the prompt and pushed genuinely relevant terms past the cap.
 *
 * The lookbehind is on `[a-z0-9]` rather than `\b` because a standard is full of
 * identifiers that end in punctuation (`Gb/s`, `C9-26`, `o9-45`) where `\b` either
 * fails or matches at the wrong position. `_` is part of the class too: the term
 * `Key` must not fire on the identifier `P_Key`, and `Multicast` must not fire on
 * `multicast_check` — those are field names the translator is told to keep verbatim.
 * @param term - lowercased term.
 * @returns a global RegExp, or `undefined` for an all-symbol term.
 */
function glossaryMatcher(term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!/[a-z0-9]/.test(term)) return undefined
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'g')
}

/** Count word-bounded occurrences of one lowercased term in lowercased text. */
function countTerm(term, lowered) {
  if (term === '') return 0
  const pattern = glossaryMatcher(term)
  if (pattern === undefined) return lowered.split(term).length - 1
  let count = 0
  pattern.lastIndex = 0
  while (pattern.exec(lowered) !== null) {
    count += 1
    if (pattern.lastIndex === 0) pattern.lastIndex += 1
  }
  return count
}

/**
 * Glossary terms that occur in the text, most relevant first.
 *
 * Ranking is occurrences weighted by term length: a long specific term seen once
 * (`Remote Direct Memory Access`) matters more than a short acronym seen twice,
 * and the old behaviour of slicing the first 60 rows of the table dropped most of
 * what a batch actually used.
 * @param glossary - active `[{ en, zh }]` rows.
 * @param text - source text (a batch or one block).
 * @param options - `{ limit }`, default 80 rows.
 * @returns matched entries, most relevant first.
 */
export function findGlossaryHits(glossary, text, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 80
  const lowered = String(text === undefined || text === null ? '' : text).toLowerCase()
  if (lowered === '' || !Array.isArray(glossary)) return []
  const seen = new Set()
  const scored = []
  for (const entry of glossary) {
    if (entry === null || typeof entry !== 'object') continue
    const en = String(entry.en === undefined ? '' : entry.en).trim()
    if (en === '') continue
    const key = en.toLowerCase()
    if (seen.has(key)) continue
    const count = countTerm(key, lowered)
    if (count === 0) continue
    seen.add(key)
    const weight = 1 + Math.min(en.length, 24) / 16
    scored.push({
      entry: { en: entry.en, zh: entry.zh === undefined ? '' : entry.zh },
      count: count,
      score: count * weight,
    })
  }
  scored.sort((left, right) => right.score - left.score || right.entry.en.length - left.entry.en.length)
  return scored.slice(0, limit).map(item => item.entry)
}

/**
 * Whether retaining the English form is acceptable for this term.
 *
 * Identifiers and units (IBA, I/O, IPv6, Gb/s, P_Key) are routinely kept verbatim
 * in technical Chinese (`IBA子网`), and forcing the long Chinese gloss in every
 * sentence would make the translation worse. Plain words (Active, Packet, Queue
 * Pair) are not covered by this tolerance: leaving those in English is a real
 * miss.
 * @param en - English term.
 * @returns `true` when the term is an acronym/unit/identifier-like token.
 */
function isIdentifierTerm(en) {
  if (/\s/.test(en)) return false
  if (/[0-9_./-]/.test(en)) return true
  return en === en.toUpperCase() && /[A-Z]/.test(en)
}

/**
 * Terms that appear in the source but whose Chinese name is missing from the
 * translation.
 *
 * The prompt says "use these glossary translations exactly", but nothing checked
 * whether the model obeyed. Returning the misses lets the reader see them and
 * re-translate the block instead of silently serving an inconsistent name.
 * @param glossary - active `[{ en, zh }]` rows.
 * @param source - source block text.
 * @param translation - translated text.
 * @returns `[{ en, zh }]` misses.
 */
export function missingGlossaryTerms(glossary, source, translation) {
  const present = findGlossaryHits(glossary, source, { limit: 500 })
  if (present.length === 0) return []
  const translated = String(translation === undefined || translation === null ? '' : translation)
  const compact = translated.replace(/\s+/g, '').toLowerCase()
  const lowered = translated.toLowerCase()
  return present.filter((entry) => {
    const zh = String(entry.zh === undefined ? '' : entry.zh).trim()
    if (zh === '') return false
    if (translated.includes(zh)) return false
    if (compact.includes(zh.replace(/\s+/g, '').toLowerCase())) return false
    // An acronym or unit kept in English is an accepted rendering, not a miss.
    const en = String(entry.en === undefined ? '' : entry.en).trim()
    if (en !== '' && isIdentifierTerm(en) && lowered.includes(en.toLowerCase())) return false
    return true
  })
}

/** Split blocks into groups below a character budget. */
function groupBlocks(blocks, budget = MAX_CHARS_PER_REQUEST) {
  const groups = []
  let current = []
  let size = 0
  for (const block of blocks) {
    const cost = block.text.length + 40
    if (current.length > 0 && size + cost > budget) {
      groups.push(current)
      current = []
      size = 0
    }
    current.push(block)
    size += cost
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/** Pages / blocks per chunk of a whole-book job (a pause costs at most one chunk). */
const JOB_CHUNK_PAGES = 3
const JOB_CHUNK_BLOCKS = 90

/**
 * Split a whole-book block list into small page chunks.
 *
 * A whole-book job must be interruptible: when the reader asks for the visible
 * window, the in-flight chunk is aborted and retried afterwards, so the chunk
 * has to be about one screenful of work, not the entire book.
 * @param blocks - blocks in page order, each with `page`.
 * @returns arrays of blocks, each covering at most `JOB_CHUNK_PAGES` pages.
 */
export function chunkBlocksByPage(blocks) {
  const chunks = []
  let current = []
  let page
  let pages = 0
  for (const block of blocks) {
    const blockPage = Number(block.page) || 0
    if (current.length > 0 && (current.length >= JOB_CHUNK_BLOCKS || (blockPage !== page && pages >= JOB_CHUNK_PAGES))) {
      chunks.push(current)
      current = []
      pages = 0
    }
    if (blockPage !== page) {
      page = blockPage
      pages += 1
    }
    current.push(block)
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Pull the first JSON array out of a model reply that may be fenced or chatty. */
export function parseJsonArray(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?/gim, '')
    .replace(/```$/gim, '')
    .trim()
  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start === -1 || end === -1 || end <= start) return undefined
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** System prompt: the protocol translator contract. */
function systemPrompt(langName, glossary) {
  const lines = [
    `You translate technical standards (protocol specifications) into ${langName}.`,
    'Rules:',
    '1. Translate every input block completely and faithfully. Do not summarize, merge, split, or reorder blocks.',
    '2. Keep identifiers exactly as written in English: clause numbers (e.g. 9.6.1.5, C9-26, o9-26), field names, opcodes, state names, hex values, code snippets, figure/table numbers.',
    '3. Keep the force of requirement words explicit: shall = 应, shall not = 不得, should = 宜, should not = 不宜, may = 可, must = 必须. When a sentence is a normative requirement, keep the original keyword in parentheses on first use.',
    '4. Keep paragraph structure: one output per input block, same order.',
    '5. Output STRICT JSON only: an array of objects {"id": <input id>, "zh": <translation>}. No prose, no markdown fences.',
  ]
  if (glossary && glossary.length > 0) {
    lines.push('6. Use these glossary translations exactly when the English term appears:')
    lines.push(glossary.map(entry => `   ${entry.en} = ${entry.zh}`).join('\n'))
  }
  return lines.join('\n')
}

/** Extract the text of a streamed assistant message. */
async function streamText(iterator) {
  let text = ''
  for await (const chunk of iterator) {
    if (chunk === undefined || chunk === null) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
      throw new Error(chunk.reason.failure ? chunk.reason.failure.message : 'model error')
    }
  }
  return text
}

/**
 * The translation service.
 */
export class TranslateService {
  /**
   * @param ctx - plugin context (uses the optional `llm` and `agentDefaultModel` services).
   * @param config - plugin configuration.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = config
    /** `${cacheDir}|${lang}` -> { entries: Map<key, entry>, loaded: boolean } */
    this.stores = new Map()
    /** `${cacheDir}|${lang}` -> foreground job record (what `statusOf` reports). */
    this.jobs = new Map()
    /** `${cacheDir}|${lang}` -> whole-book job record while one is running. */
    this.backgroundJobs = new Map()
    /** `lang` -> { entries: Map<key, entry>, path, fuzzy: [] } for the cross-document memory. */
    this.tmStores = new Map()
    /** `lang` -> counter bumped when memory rows are invalidated mid-run. */
    this.tmEpoch = new Map()
    /** Cross-document translation memory root (`<root>/<lang>.jsonl`). */
    this.tmRoot = typeof config.tmRoot === 'string' && config.tmRoot.trim() !== ''
      ? config.tmRoot
      : join(homedir(), '.dsh', 'protocol-reader', 'tm')
    /** Fuzzy-match threshold for TM reuse (0 disables fuzzy reuse entirely). */
    this.tmFuzzyThreshold = Number.isFinite(Number(config.tmFuzzyThreshold)) && config.tmFuzzyThreshold !== ''
      ? Number(config.tmFuzzyThreshold)
      : TM_FUZZY_THRESHOLD
    /** The term service, attached by the plugin root once both exist. */
    this.terms = undefined
  }

  /** Load the translation memory for one language (once per process). */
  async tmStore(lang) {
    const existing = this.tmStores.get(lang)
    if (existing !== undefined) return existing
    const store = { entries: new Map(), path: join(this.tmRoot, `${lang}.jsonl`), fuzzy: [] }
    try {
      const text = await readFile(store.path, 'utf8')
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        try {
          const entry = JSON.parse(line)
          if (entry && typeof entry.key === 'string' && typeof entry.text === 'string' && entry.text.trim() !== '') {
            store.entries.set(entry.key, entry)
            // Rows written before fuzzy matching existed carry no `source`; they
            // keep serving exact matches and join the fuzzy pool once re-written.
            if (typeof entry.source === 'string' && entry.source.trim() !== '' && typeof entry.model === 'string') {
              const record = fuzzyRecord(entry)
              if (record !== undefined) store.fuzzy.push(record)
            }
          }
        } catch {
          // A torn last line from a crash is ignored.
        }
      }
    } catch {
      // No memory yet.
    }
    this.tmStores.set(lang, store)
    return store
  }

  /**
   * Remember translations in the memory (one append per call).
   * @param lang - language code.
   * @param model - `provider/model`.
   * @param pairs - `[{ text, translation }]` (source and translated text).
   * @returns how many new rows were written.
   */
  async tmRemember(lang, model, pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return 0
    const store = await this.tmStore(lang)
    const now = Date.now()
    const rows = []
    for (const pair of pairs) {
      if (pair === null || typeof pair !== 'object') continue
      if (typeof pair.translation !== 'string' || pair.translation.trim() === '') continue
      const key = tmKey(pair.text, lang, model)
      if (store.entries.has(key)) continue
      // `text` is the translation; `source` is kept so later runs can fuzzy-match
      // this row against a differently worded sentence.
      const row = { key, lang, model, text: pair.translation, source: normalizeForTm(pair.text), ts: now }
      store.entries.set(key, row)
      const record = fuzzyRecord(row)
      if (record !== undefined) store.fuzzy.push(record)
      rows.push(row)
    }
    if (rows.length === 0) return 0
    try {
      await mkdir(this.tmRoot, { recursive: true })
      await appendFile(store.path, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
    } catch {
      // The memory is an optimisation; a failed write must not fail translation.
    }
    return rows.length
  }

  /** Forget memory rows for some source texts (after a forced re-translation). */
  async tmForget(lang, model, texts) {
    if (!Array.isArray(texts) || texts.length === 0) return 0
    const store = await this.tmStore(lang)
    let removed = 0
    for (const text of texts) {
      const key = tmKey(text, lang, model)
      if (store.entries.delete(key)) removed += 1
      const index = store.fuzzy.findIndex(record => record.key === key)
      if (index !== -1) store.fuzzy.splice(index, 1)
    }
    if (removed > 0) {
      try {
        await writeFile(store.path, [...store.entries.values()].map(row => JSON.stringify(row)).join('\n') + (store.entries.size > 0 ? '\n' : ''), 'utf8')
      } catch {
        // The in-memory removal still forces a retry.
      }
    }
    return removed
  }

  /**
   * Best fuzzy match in the memory for `text`, or `undefined`.
   *
   * A candidate must be in the same language and model, reach the threshold, and
   * pass `fuzzyGuard` — an approximate sentence is only reused when the only
   * differences are safe words. The returned translation is still gated on the
   * current glossary by the caller.
   * @param lang - language code.
   * @param model - `provider/model`.
   * @param text - source text to translate.
   * @param options - `{ threshold }`.
   * @returns `{ key, translation, similarity, source }` or undefined.
   */
  async tmFuzzy(lang, model, text, options = {}) {
    const threshold = Number.isFinite(options.threshold) ? options.threshold : this.tmFuzzyThreshold
    if (!(threshold > 0) || threshold > 1) return undefined
    const store = await this.tmStore(lang)
    const tokens = fuzzyTokens(text)
    if (tokens.length < 3 || tokens.length > 400) return undefined
    const grams = fuzzyBigrams(tokens)
    let count = 0
    for (const value of grams.values()) count += value
    if (count === 0) return undefined
    let best
    for (const record of store.fuzzy) {
      if (record.model !== model || record.lang !== lang) continue
      // Bigram Dice <= 2*min/(sum); skip pairs whose lengths make the threshold
      // unreachable before touching the maps.
      const lengthBound = (2 * Math.min(count, record.count)) / (count + record.count)
      if (lengthBound < threshold) continue
      const similarity = fuzzySimilarity(tokens, record.tokens, grams, record.grams)
      if (similarity < threshold || (best !== undefined && similarity <= best.similarity)) continue
      if (!fuzzyGuard(tokens, record.tokens)) continue
      best = { key: record.key, translation: record.text, similarity, source: record.source }
    }
    return best
  }

  /** The model route used for translation, preferring explicit configuration. */
  resolveModel(agent) {
    const configured = this.config.translateModel
    if (configured && configured.provider && configured.model) {
      return { provider: configured.provider, model: configured.model }
    }
    const selection = agent && typeof agent.model === 'function' ? undefined : undefined
    // The session's own model is the best default: it is already authorized and
    // already paid for. Fall back to the profile default.
    try {
      const agents = this.ctx.get('agents')
      const defaultModel = this.ctx.get('agentDefaultModel')
      if (defaultModel !== undefined) {
        const current = defaultModel.currentSelection()
        if (current && current.provider && current.model) return { provider: current.provider, model: current.model }
      }
      if (agents !== undefined) {
        const list = agents.list()
        const first = list.length > 0 ? list[0] : undefined
        const selection = first && first.config ? first.config : undefined
        if (selection && selection.provider && selection.model) return { provider: selection.provider, model: selection.model }
      }
    } catch {
      // Fall through to the error below.
    }
    throw new Error('no translation model available: configure translateModel or an agent default model')
  }

  /** Load the terms that apply to one document (delegates to the term service). */
  async glossary(cacheDir) {
    if (this.terms === undefined) return []
    try {
      return await this.terms.activeGlossary(cacheDir)
    } catch {
      // A missing or unreadable term base must not block translation.
      return []
    }
  }

  /**
   * Terms relevant to one batch (only those actually present, to keep the prompt
   * small and relevant). Ranking lives in `findGlossaryHits` so it is unit-tested.
   */
  async glossaryFor(blocks, cacheDir) {
    const glossary = await this.glossary(cacheDir)
    if (glossary.length === 0) return []
    const haystack = blocks.map(block => block.text).join('\n')
    return findGlossaryHits(glossary, haystack, { limit: 80 })
  }

  /** The cache-key component that changes whenever the term base changes. */
  async glossaryFingerprint(cacheDir) {
    if (this.terms === undefined) return 'none'
    try {
      return await this.terms.fingerprint(cacheDir)
    } catch {
      return 'none'
    }
  }

  /** Read a cache store into memory (once per cache directory and language). */
  async store(cacheDir, lang) {
    const key = `${cacheDir}|${lang}`
    const existing = this.stores.get(key)
    if (existing !== undefined) return existing
    const store = { entries: new Map(), loaded: true, path: join(cacheDir, 'translate', `${lang}.jsonl`) }
    // Entries are keyed by a hash that includes the term-base fingerprint, so
    // confirming a term makes every earlier translation unreachable. Without this
    // pass those rows would accumulate forever and be re-read on every start.
    const fingerprint = await this.glossaryFingerprint(cacheDir)
    let total = 0
    let dropped = 0
    try {
      const text = await readFile(store.path, 'utf8')
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        total += 1
        try {
          const entry = JSON.parse(line)
          if (!entry || !entry.key) {
            dropped += 1
            continue
          }
          // Entries written before the term base existed carry no `fp`; treat them
          // as `none`. Once a term base exists they are unreachable by key anyway,
          // so keeping them would leave dead rows in the file forever.
          if ((entry.fp === undefined ? 'none' : entry.fp) !== fingerprint) {
            dropped += 1
            continue
          }
          store.entries.set(entry.key, entry)
        } catch {
          // A torn last line from a crash is ignored.
          dropped += 1
        }
      }
    } catch {
      // No cache yet.
    }
    // Also cap the store so a very long document cannot grow it without bound.
    if (store.entries.size > MAX_ENTRIES) {
      const ordered = [...store.entries.values()].sort((left, right) => (left.ts || 0) - (right.ts || 0))
      const excess = store.entries.size - MAX_ENTRIES
      for (const entry of ordered.slice(0, excess)) store.entries.delete(entry.key)
      dropped += excess
    }
    if (dropped > 0 && total > 0) {
      // Rewrite rather than append-compact: the file is line-per-entry JSON, so a
      // rewrite is both simpler and atomic enough (a crash leaves the old file).
      try {
        await mkdir(join(store.path, '..'), { recursive: true })
        await writeFile(store.path, [...store.entries.values()].map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
      } catch {
        // Compaction is housekeeping; a failure must not break translation.
      }
    }
    store.fingerprint = fingerprint
    this.stores.set(key, store)
    return store
  }

  /**
   * Bring a loaded store in line with the current term base.
   *
   * Compaction happens both at load time and whenever the fingerprint changes
   * during a session: confirming a term mid-read is exactly when stale rows start
   * piling up, and waiting for the next restart would let a long editing session
   * grow the file without bound.
   * @param store - the in-memory store.
   * @param fingerprint - the fingerprint translations are now keyed by.
   */
  async reconcile(store, fingerprint) {
    if (store.fingerprint === fingerprint) return
    let dropped = 0
    for (const [key, entry] of store.entries) {
      if (entry.fp !== fingerprint) {
        store.entries.delete(key)
        dropped += 1
      }
    }
    store.fingerprint = fingerprint
    if (dropped === 0) return
    try {
      await writeFile(store.path, [...store.entries.values()].map(entry => JSON.stringify(entry)).join('\n') + (store.entries.size > 0 ? '\n' : ''), 'utf8')
    } catch {
      // Housekeeping only; a failed rewrite must not break translation.
    }
  }

  /** Append one entry to the durable cache. */
  async persist(store, entry) {
    const record = { ...entry, fp: store.fingerprint }
    store.entries.set(record.key, record)
    try {
      await mkdir(join(store.path, '..'), { recursive: true })
      await appendFile(store.path, JSON.stringify(record) + '\n', 'utf8')
    } catch {
      // A cache write failure must not fail the translation itself.
    }
  }

  /**
   * Drop the cached translation of specific blocks, so the next `ensure` retries
   * them. Used by the "re-translate term misses" action: a block whose translation
   * ignored the glossary has to be forgotten before it can be redone.
   * @param cacheDir - document cache directory.
   * @param lang - target language.
   * @param blocks - blocks whose translations should be forgotten.
   * @returns how many rows were removed.
   */
  async invalidate(cacheDir, lang, blocks) {
    const store = await this.store(cacheDir, lang)
    const model = this.resolveModel()
    const fingerprint = await this.glossaryFingerprint(cacheDir)
    let removed = 0
    for (const block of blocks) {
      const key = translationKey(block.text, lang, `${model.provider}/${model.model}`, fingerprint)
      if (store.entries.delete(key)) removed += 1
    }
    if (removed > 0) {
      try {
        await writeFile(store.path, [...store.entries.values()].map(entry => JSON.stringify(entry)).join('\n') + (store.entries.size > 0 ? '\n' : ''), 'utf8')
      } catch {
        // Housekeeping only; the in-memory removal still forces a retry.
      }
    }
    // The memory must forget these too, or the next `ensure` would serve the same
    // bad translation straight back (its term check would reject it, but removing
    // it is cheaper and leaves no stale row behind).
    await this.tmForget(lang, `${model.provider}/${model.model}`, blocks.map(block => block.text))
    // Bump the epoch so a job that was already running when the rows were
    // invalidated does not write the old translations back into the memory from
    // its `backfill` / `remembered` lists at the end of its run.
    this.tmEpoch.set(lang, (this.tmEpoch.get(lang) || 0) + 1)
    return removed
  }

  /** Translate one batch of blocks, returning `{ id, text }` results. */
  async translateBatch(blocks, lang, langName, model, request) {
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('llm service unavailable')
    const glossary = await this.glossaryFor(blocks, request.cacheDir)
    const payload = blocks.map(block => ({ id: block.id, text: block.text }))
    const user = [
      `Translate ${payload.length} block(s). Return strict JSON array only.`,
      JSON.stringify(payload, null, 0),
    ].join('\n\n')
    const text = await streamText(llm.stream({
      provider: model.provider,
      model: model.model,
      ...(this.config.translateReasoningEffort ? { reasoningEffort: this.config.translateReasoningEffort } : {}),
      system: systemPrompt(langName, glossary),
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0.1,
      maxTokens: Math.min(8192, 400 + payload.reduce((sum, item) => sum + Math.ceil(item.text.length * 2.2), 0)),
      signal: request.signal,
      sessionId: request.sessionId,
    }))
    const parsed = parseJsonArray(text)
    const out = new Map()
    if (parsed !== undefined) {
      for (const item of parsed) {
        if (item === null || typeof item !== 'object') continue
        const id = item.id
        const value = item.zh ?? item.text ?? item.target
        if (typeof id === 'string' && typeof value === 'string' && value.trim() !== '') out.set(id, value.trim())
      }
    }
    return out
  }

  /**
   * Ensure translations for the given blocks.
   *
   * Three sources are consulted in order: the per-document cache (keyed by the
   * term-base fingerprint), the cross-document translation memory (keyed by text +
   * language + model, gated on the current term base), then the model.
   * @param options - cache directory, language, blocks, model, and cancellation.
   * @returns `{ translations, missing, failed, reused }`.
   */
  async ensure(options) {
    const { cacheDir, lang, blocks, model, signal, onProgress } = options
    const store = await this.store(cacheDir, lang)
    // One fingerprint per run: if the term base changes mid-run the worst case is
    // a translation produced under the older terms, which the next run replaces.
    const glossaryFingerprint = await this.glossaryFingerprint(cacheDir)
    await this.reconcile(store, glossaryFingerprint)
    const modelName = `${model.provider}/${model.model}`
    const tm = await this.tmStore(lang)
    const glossary = await this.glossary(cacheDir)
    const translations = {}
    const pending = []
    /** TM invalidation epoch at the start of this run (see `invalidate`). */
    const tmEpochAtStart = this.tmEpoch.get(lang) || 0
    /** `[{ text, translation }]` to add to the memory once this run finishes. */
    const remembered = []
    const backfill = []
    let reused = 0
    /** Rows served by fuzzy matching (a subset of `reused`). */
    let fuzzy = 0
    /** New exact memory rows learned from fuzzy hits, written once after the loop. */
    const learned = []
    for (const block of blocks) {
      const key = translationKey(block.text, lang, modelName, glossaryFingerprint)
      const cached = store.entries.get(key)
      if (cached !== undefined && cached.text) {
        translations[block.id] = cached.text
        backfill.push({ text: block.text, translation: cached.text })
        continue
      }
      // Translation memory: the same sentence in another document (or from before
      // a term change that did not touch it) is reused for free — but only when it
      // does not contradict the term base that is active now.
      const memory = tm.entries.get(tmKey(block.text, lang, modelName))
      if (memory !== undefined && memory.text && missingGlossaryTerms(glossary, block.text, memory.text).length === 0) {
        translations[block.id] = memory.text
        await this.persist(store, { key, id: block.id, lang, model: modelName, text: memory.text, ts: Date.now() })
        reused += 1
        continue
      }
      // Fuzzy memory: the same sentence with a harmless wording difference ("the
      // packet" vs "a packet", a trailing "which ..." clause). Guarded so only
      // safe-word differences are reused, and still gated on the current glossary.
      if (this.tmFuzzyThreshold > 0) {
        const similar = await this.tmFuzzy(lang, modelName, block.text)
        if (similar !== undefined && missingGlossaryTerms(glossary, block.text, similar.translation).length === 0) {
          translations[block.id] = similar.translation
          await this.persist(store, { key, id: block.id, lang, model: modelName, text: similar.translation, ts: Date.now() })
          reused += 1
          fuzzy += 1
          learned.push({ text: block.text, translation: similar.translation })
          continue
        }
      }
      pending.push({ block, key })
    }
    if ((this.tmEpoch.get(lang) || 0) === tmEpochAtStart) await this.tmRemember(lang, modelName, [...backfill, ...learned])
    const failed = []
    let done = blocks.length - pending.length
    if (onProgress) onProgress({ done, total: blocks.length })
    const groups = groupBlocks(pending.map(item => item.block))
    const groupItems = new Map()
    for (const group of groups) {
      for (const block of group) {
        const found = pending.find(item => item.block.id === block.id)
        if (found !== undefined) groupItems.set(block.id, found)
      }
    }
    let cursor = 0
    const worker = async () => {
      while (cursor < groups.length) {
        const index = cursor
        cursor += 1
        const group = groups[index]
        let results = new Map()
        try {
          results = await this.translateBatch(group, lang, options.langName || languageNameOf(lang), model, { signal, sessionId: options.sessionId, cacheDir: cacheDir })
        } catch (error) {
          if (signal && signal.aborted) throw error
          for (const block of group) failed.push({ id: block.id, error: String(error && error.message ? error.message : error) })
          continue
        }
        // The model call may resolve after the job was aborted (a window job
        // superseded this one, or the row was invalidated for a retry). Do not
        // persist results nobody is waiting for: they could overwrite a newer
        // translation written by the retry job.
        if (signal && signal.aborted) throw Object.assign(new Error('translation aborted'), { name: 'AbortError' })
        for (const block of group) {
          const item = groupItems.get(block.id)
          const text = results.get(block.id)
          if (text === undefined) {
            // One retry, alone: usually a JSON alignment slip in a long batch.
            try {
              const single = await this.translateBatch([block], lang, options.langName || languageNameOf(lang), model, { signal, sessionId: options.sessionId, cacheDir: cacheDir })
              const value = single.get(block.id)
              if (signal && signal.aborted) throw Object.assign(new Error('translation aborted'), { name: 'AbortError' })
              if (value !== undefined) {
                translations[block.id] = value
                remembered.push({ text: block.text, translation: value })
                if (item) await this.persist(store, { key: item.key, id: block.id, lang, model: `${model.provider}/${model.model}`, text: value, ts: Date.now() })
                done += 1
                if (onProgress) onProgress({ done, total: blocks.length })
                continue
              }
            } catch (error) {
              if (signal && signal.aborted) throw error
            }
            failed.push({ id: block.id, error: 'missing in model output' })
            continue
          }
          translations[block.id] = text
          remembered.push({ text: block.text, translation: text })
          if (item) await this.persist(store, { key: item.key, id: block.id, lang, model: `${model.provider}/${model.model}`, text, ts: Date.now() })
          done += 1
          if (onProgress) onProgress({ done, total: blocks.length })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, groups.length)) }, worker))
    if ((this.tmEpoch.get(lang) || 0) === tmEpochAtStart) await this.tmRemember(lang, modelName, remembered)
    return { translations, missing: pending.map(item => item.block.id).filter(id => translations[id] === undefined && !failed.some(f => f.id === id)), failed, reused, fuzzy }
  }

  /**
   * Translate one ad-hoc text (selection translate).
   * @param text - source text.
   * @param lang - target language code.
   * @returns `{ text, model }`.
   */
  async translateText(text, lang, signal, cacheDir) {
    const model = this.resolveModel()
    const modelName = `${model.provider}/${model.model}`
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('llm service unavailable')
    const glossary = await this.glossaryFor([{ text }], cacheDir)
    // Selection translate hits the same memory: re-translating a sentence that was
    // already translated (in this or another document) is free.
    const tm = await this.tmStore(lang)
    const memory = tm.entries.get(tmKey(text, lang, modelName))
    if (memory !== undefined && memory.text && missingGlossaryTerms(glossary, text, memory.text).length === 0) {
      return { text: memory.text, model: modelName, cached: true }
    }
    if (this.tmFuzzyThreshold > 0) {
      const similar = await this.tmFuzzy(lang, modelName, text)
      if (similar !== undefined && missingGlossaryTerms(glossary, text, similar.translation).length === 0) {
        await this.tmRemember(lang, modelName, [{ text, translation: similar.translation }])
        return { text: similar.translation, model: modelName, cached: true, fuzzy: true, similarity: Number(similar.similarity.toFixed(4)) }
      }
    }
    const reply = await streamText(llm.stream({
      provider: model.provider,
      model: model.model,
      ...(this.config.translateReasoningEffort ? { reasoningEffort: this.config.translateReasoningEffort } : {}),
      system: systemPrompt(languageNameOf(lang), glossary) + '\n6. Output plain text only for this request (no JSON).',
      messages: [{ role: 'user', content: [{ type: 'text', text: `Translate to ${languageNameOf(lang)}:\n\n${text}` }] }],
      temperature: 0.1,
      maxTokens: Math.min(4096, 300 + Math.ceil(text.length * 2)),
      signal,
    }))
    const cleaned = reply.trim()
    await this.tmRemember(lang, modelName, [{ text, translation: cleaned }])
    return { text: cleaned, model: modelName }
  }

  /**
   * Start (or reuse) a translation job for one document and language.
   *
   * Two kinds share one foreground slot per document:
   *
   *  - `window` (default): the pages the reader is looking at plus a small
   *    prefetch ahead (the Client asks for `currentPage-1 .. currentPage+2`).
   *    A newer window replaces an older window job: the older one is aborted and
   *    whatever it already finished stays cached.
   *  - `full`: "translate the whole book" in the background. It is split into
   *    small page chunks and yields between them; when a window request arrives
   *    it is *parked* (the in-flight chunk is aborted, its uncached blocks are
   *    retried later) and the window job runs first. When the window job ends the
   *    whole-book job resumes where it stopped.
   *
   * Before this both kinds were one queue: a whole-book job (32,279 blocks for
   * IB) made every window request a silent no-op until the queue walked to the
   * visible page — which for page 900 of a 1,981-page standard is effectively
   * "the translated column never appears".
   * @param options - `{ cacheDir, lang, blocks, address, sessionId, mode? }`.
   * @returns the job record that now owns the foreground slot.
   */
  async startJob(options) {
    const key = `${options.cacheDir}|${options.lang}`
    const mode = options.mode === 'full' ? 'full' : 'window'
    const current = this.jobs.get(key)
    if (mode === 'window') {
      if (current !== undefined && current.state === 'running') {
        // The same window is already being translated: reuse it. A `retry`
        // request (term-miss re-translation) must never reuse a running job: that
        // job already passed the invalidated blocks and would not translate them
        // again, leaving the retry silently swallowed.
        if (current.mode !== 'full' && current.covers(options.blocks) && options.retry !== true) return current
        if (current.mode === 'full') {
          this.parkBackground(key, current)
          try {
            return this.startWindowJob(key, options)
          } catch (error) {
            // The window job could not be created (e.g. no translation model is
            // configured): hand the slot back so the parked whole-book job does
            // not sit paused forever.
            this.resumeBackground(key, current)
            throw error
          }
        }
        // A newer window supersedes the old one. Finished groups are already
        // persisted; only in-flight groups are retried by the new job.
        current.abort.abort()
        current.state = 'aborted'
      }
      return this.startWindowJob(key, options)
    }
    // A whole-book job may be in the foreground (`jobs`) or parked behind a window
    // job (`backgroundJobs`). There is at most ONE per document: a second full
    // request must return the existing one, never overwrite it (overwriting would
    // orphan the parked job, still awaiting `wake`, that `stop()` could not reach).
    const background = this.backgroundJobs.get(key)
    if (background !== undefined && background.state === 'running') {
      const foreground = this.jobs.get(key)
      if (foreground !== background && (foreground === undefined || foreground.state !== 'running')) {
        this.jobs.set(key, background)
        this.resumeBackground(key, background)
      }
      return background
    }
    if (current !== undefined && current.state === 'running' && current.mode === 'full') return current
    return this.startFullJob(key, options, current !== undefined && current.state === 'running')
  }

  /** Build a job record shared by both kinds. */
  makeJob(key, mode, blocks, options, model) {
    return {
      key,
      mode,
      address: options.address,
      lang: options.lang,
      state: 'running',
      total: blocks.length,
      done: 0,
      failed: 0,
      errors: [],
      /** Blocks served from the cross-document memory instead of the model. */
      reused: 0,
      /** Of those, how many came from a fuzzy (not exact) memory match. */
      fuzzy: 0,
      model: `${model.provider}/${model.model}`,
      modelSpec: model,
      startedAt: Date.now(),
      finishedAt: undefined,
      abort: new AbortController(),
    }
  }

  /** A short, foreground job for the visible page window. */
  startWindowJob(key, options) {
    const { cacheDir, lang, blocks, sessionId } = options
    const model = this.resolveModel()
    const job = this.makeJob(key, 'window', blocks, options, model)
    const members = new Set(blocks.map(block => block.id))
    job.covers = list => Array.isArray(list) && list.length > 0 && list.every(block => members.has(block.id))
    this.jobs.set(key, job)
    job.finished = (async () => {
      try {
        const result = await this.ensure({
          cacheDir,
          lang,
          blocks,
          model,
          sessionId,
          signal: job.abort.signal,
          onProgress: (progress) => { job.done = progress.done; job.total = progress.total },
        })
        if (job.abort.signal.aborted) {
          job.state = 'aborted'
          job.failed = 0
          job.errors = []
        } else {
          job.failed = result.failed.length
          job.errors = result.failed.slice(0, 10)
          job.reused = result.reused || 0
          job.fuzzy = result.fuzzy || 0
          job.state = result.failed.length > 0 ? 'partial' : 'done'
        }
      } catch (error) {
        job.state = job.abort.signal.aborted ? 'aborted' : 'failed'
        job.errors = job.abort.signal.aborted
          ? []
          : [{ id: '', error: String(error && error.message ? error.message : error) }]
      } finally {
        job.finishedAt = Date.now()
        // Only the window job that still owns the slot may wake a parked full job;
        // a superseded window must not.
        if (this.jobs.get(key) === job) this.resumeBackground(key, job)
      }
    })()
    return job
  }

  /** Park a running whole-book job because a window job is taking the slot. */
  parkBackground(key, full) {
    if (full === undefined || full.state !== 'running') return
    full.paused = true
    if (full.chunkAbort !== undefined) full.chunkAbort.abort()
  }

  /** Give the parked whole-book job the slot back once its window job ended. */
  resumeBackground(key, foregroundJob) {
    const full = this.backgroundJobs.get(key)
    if (full === undefined || full.state !== 'running' || full.paused !== true) return
    full.paused = false
    if (this.jobs.get(key) === foregroundJob) this.jobs.set(key, full)
    const wake = full.wake
    full.wake = undefined
    if (typeof wake === 'function') wake()
  }

  /**
   * A low-priority, resumable whole-book job. Chunked by pages; between chunks
   * the event loop is yielded so status polls stay fast; a window request parks
   * it at the next chunk boundary (or aborts the in-flight chunk) and the chunk
   * is retried after the window job finishes.
   */
  startFullJob(key, options, windowBusy) {
    const { cacheDir, lang, blocks, sessionId } = options
    const model = this.resolveModel()
    const job = this.makeJob(key, 'full', blocks, options, model)
    job.paused = windowBusy === true
    job.wake = undefined
    job.chunkAbort = undefined
    this.backgroundJobs.set(key, job)
    if (!windowBusy) this.jobs.set(key, job)
    job.finished = (async () => {
      const completed = new Set()
      const chunks = chunkBlocksByPage(blocks)
      let failedCount = 0
      try {
        for (let index = 0; index < chunks.length;) {
          if (job.abort.signal.aborted) throw new Error('aborted')
          if (job.paused) {
            await new Promise((resolve) => { job.wake = resolve })
            continue
          }
          const chunk = chunks[index]
          const controller = new AbortController()
          job.chunkAbort = controller
          const signal = AbortSignal.any([job.abort.signal, controller.signal])
          let result
          try {
            result = await this.ensure({ cacheDir, lang, blocks: chunk, model, sessionId, signal })
          } catch (error) {
            if (job.abort.signal.aborted) throw error
            // Parked mid-chunk: leave the chunk for after the window job. Blocks
            // that did finish are already in the document cache.
            if (controller.signal.aborted) continue
            throw error
          }
          if (job.abort.signal.aborted) throw new Error('aborted')
          if (controller.signal.aborted) continue
          for (const id of Object.keys(result.translations || {})) completed.add(id)
          failedCount += result.failed.length
          job.failed = failedCount
          if (result.failed.length > 0) job.errors = result.failed.slice(0, 10)
          job.reused += result.reused || 0
          job.fuzzy += result.fuzzy || 0
          job.done = completed.size
          index += 1
          // Yield: polls and window requests must be served between chunks.
          await new Promise(resolve => setImmediate(resolve))
        }
        job.state = job.failed > 0 ? 'partial' : 'done'
      } catch (error) {
        job.state = job.abort.signal.aborted ? 'aborted' : 'failed'
        job.errors = job.abort.signal.aborted
          ? []
          : [{ id: '', error: String(error && error.message ? error.message : error) }]
      } finally {
        job.finishedAt = Date.now()
        if (this.backgroundJobs.get(key) === job) this.backgroundJobs.delete(key)
      }
    })()
    return job
  }

  /** Describe the foreground job for the Client half. */
  statusOf(cacheDir, lang) {
    const job = this.jobs.get(`${cacheDir}|${lang}`)
    if (job === undefined) return { state: 'idle' }
    return {
      state: job.state,
      mode: job.mode || 'window',
      total: job.total,
      done: job.done,
      failed: job.failed,
      reused: job.reused,
      fuzzy: job.fuzzy || 0,
      errors: job.errors,
      model: job.model,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  /** Stop one running job — the foreground one and any parked whole-book job. */
  stop(cacheDir, lang) {
    const key = `${cacheDir}|${lang}`
    let stopped = false
    for (const job of [this.jobs.get(key), this.backgroundJobs.get(key)]) {
      if (job === undefined || job.state !== 'running') continue
      job.state = 'aborted'
      job.paused = false
      job.abort.abort()
      const wake = job.wake
      job.wake = undefined
      if (typeof wake === 'function') wake()
      stopped = true
    }
    return stopped
  }
}
