/**
 * Agent-facing tools.
 *
 * These are the interface that turns the reader into something the model can
 * *use* while answering a question about a standard: every result carries the
 * page it came from, so an answer can point back at the clause instead of
 * paraphrasing from memory.
 *
 * Tool descriptions and parameter rules live here and nowhere else (the
 * system-prompt section only explains the workflow, it does not repeat schemas).
 */
import { isAbsolute, normalize } from 'node:path'

/** Encode one path segment the way `dsh-resource://file/absolute/...` expects. */
function encodePathSegments(path) {
  return String(path)
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map(segment => encodeURIComponent(segment).replace(/%3A/gi, ':'))
    .join('/')
}

/**
 * Accept either an absolute path or a file address and return a file address.
 * @param input - the model-supplied path.
 * @returns a `dsh-resource://file/absolute/…` address.
 */
export function toFileAddress(input) {
  const text = String(input || '').trim()
  if (text.startsWith('dsh-resource://')) return text
  const normalized = normalize(text)
  const unc = normalized.startsWith('\\\\')
  const stripped = normalized.replace(/\\/g, '/').replace(/^\/+/, '')
  return `dsh-resource://file/absolute/${unc ? '/' : ''}${encodePathSegments(stripped)}`
}

/**
 * Render a page-anchored line for tool output.
 *
 * `blockId` is what makes the line citable: `[p.291 b=p0291b012]` names a block
 * that `protocol_kb op "verify"` can check. Without it the answer can only say
 * "somewhere on page 291", which no mechanical check can confirm.
 */
function anchor(page, text, section, blockId) {
  const label = section ? `${section} ` : ''
  const where = blockId ? `[p.${page} b=${blockId}]` : `[p.${page}]`
  return `${where} ${label}${text}`
}

/** Truncate one line for output, keeping the head and marking the cut. */
function clip(text, limit = 400) {
  const value = String(text || '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** Every tool, each a plain ToolDefinition object. */
export function createToolDefinitions(service, config = {}) {
  const open = async (path) => {
    const opened = await service.open(toFileAddress(path))
    if (!opened.ok) {
      throw new Error(`${opened.status}${opened.message ? `: ${opened.message}` : ''} — ${path}`)
    }
    if (opened.doc === undefined) throw new Error('document model is still building; retry in a few seconds')
    return opened
  }

  /** `protocol_doc`: read-only access to the document model. */
  const docTool = {
    name: 'protocol_doc',
    description: [
      'Read a PDF protocol specification through its page-anchored index.',
      'Use it instead of reading the PDF text blindly: every result carries the page number, and `op: "section"` or `op: "search"` is the fastest way to find a clause.',
      '`op: "page"` and `op: "section"` lines print a block id (`b=p0291b012`) you can cite and then check with `protocol_kb` op "verify".',
      'The index is built on first use (a 2000-page document takes about a minute).',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'op'],
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path of the PDF, e.g. C:/specs/IB_Specification_Vol1.pdf',
        },
        op: {
          type: 'string',
          enum: ['info', 'search', 'page', 'section', 'refs'],
          description: 'info: document stats and outline size. search: keyword hits with pages. page: the text of one page. section: outline entries matching a section number or title. refs: rules/clause ids found in the text.',
        },
        query: {
          type: 'string',
          description: 'Query for `search` (keyword) or `section` (section number such as 9.6.1.5, or a title fragment).',
        },
        page: {
          type: 'integer',
          description: '1-based page number for `page` (defaults to 1).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum hits for `search` (default 12, max 40).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
          pages: { type: 'array', items: { type: 'integer' } },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: [value.summary, ...(value.lines || [])].join('\n'),
      }],
    },
    async execute(args) {
      const path = args && args.path
      const op = args && args.op
      const opened = await open(path)
      const doc = opened.doc
      if (op === 'info') {
        const outline = Array.isArray(doc.outline) ? doc.outline.length : 0
        return {
          summary: `${doc.fileName}: ${doc.pages} pages, ${doc.stats && doc.stats.words ? doc.stats.words : '?'} words, ${outline} outline entries, text layer ${doc.hasTextLayer ? 'yes' : 'no'}.`,
          lines: (doc.outline || []).slice(0, 12).map(entry => `  ${entry.level === 1 ? '' : '  '}${entry.title}  (p.${entry.page})`),
          pages: [],
        }
      }
      if (op === 'search') {
        const query = String((args && args.query) || '').trim()
        if (query === '') throw new Error('`query` is required for op "search"')
        const limit = Math.min(40, Math.max(1, Number((args && args.limit) || 12)))
        // `search` takes options as its third argument; passing a bare number here
        // meant `Number(options.limit)` read `undefined` off a number, so the model's
        // `limit` was ignored and a "give me 12 hits" request could return 500.
        const result = await service.search(doc.cache, query, { limit: limit })
        const lines = (result.hits || []).map(hit => anchor(hit.page, clip(hit.snippet), ''))
        return {
          summary: `${result.total} hit(s) for ${JSON.stringify(query)}${result.truncated ? ' (truncated)' : ''}.`,
          lines: lines.length > 0 ? lines : ['  (no match)'],
          pages: (result.hits || []).map(hit => hit.page),
        }
      }
      if (op === 'page') {
        const page = Math.max(1, Math.min(doc.pages, Number((args && args.page) || 1)))
        const model = await service.pageModel(doc.cache, page)
        const blocks = (model.blocks || []).map(block => anchor(page, block.text, block.section, block.id))
        return {
          summary: `page ${page} (${blocks.length} block(s))`,
          lines: blocks.slice(0, 60).map(text => `  ${clip(text, 700)}`),
          pages: [page],
        }
      }
      if (op === 'section') {
        const query = String((args && args.query) || '').trim()
        if (query === '') throw new Error('`query` is required for op "section"')
        const outline = Array.isArray(doc.outline) ? doc.outline : []
        const hits = outline.filter(entry => String(entry.title).toLowerCase().includes(query.toLowerCase())).slice(0, 20)
        if (hits.length === 0) return { summary: `no outline entry matches ${JSON.stringify(query)}.`, lines: [], pages: [] }
        const first = hits[0]
        const pageModel = await service.pageModel(doc.cache, first.page).catch(() => undefined)
        const body = pageModel === undefined ? [] : (pageModel.blocks || []).slice(0, 12).map(block => `  ${clip(anchor(first.page, block.text, block.section, block.id), 700)}`)
        return {
          summary: `${hits.length} outline match(es); first is ${JSON.stringify(first.title)} on p.${first.page}.`,
          lines: [...hits.map(entry => `  ${entry.title}  (p.${entry.page})`), ...body],
          pages: hits.map(entry => entry.page),
        }
      }
      if (op === 'refs') {
        const page = Math.max(1, Math.min(doc.pages, Number((args && args.page) || 1)))
        const model = await service.pageModel(doc.cache, page)
        const found = new Set()
        for (const block of model.blocks || []) {
          for (const match of String(block.text || '').match(/\b(?:[Co]\d+-\d+|\d+(?:\.\d+){2,})\b/g) || []) found.add(match)
        }
        return {
          summary: `${found.size} reference(s) on p.${page}.`,
          lines: [...found].slice(0, 40).map(ref => `  ${ref}`),
          pages: [page],
        }
      }
      throw new Error(`unsupported op: ${op}`)
    },
  }

  /** `protocol_explain`: the structured clause analysis. */
  const explainTool = {
    name: 'protocol_explain',
    description: 'Analyse one clause of a protocol specification: clause type, obligation strength and subject, preconditions, cross-references (with resolved page numbers), terms and ambiguities. Cross-reference pages are resolved against the document itself, so cite them as returned instead of guessing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'text'],
      properties: {
        path: { type: 'string', description: 'Absolute path of the PDF.' },
        text: { type: 'string', description: 'The clause text to analyse, copied verbatim from the document.' },
        page: { type: 'integer', description: '1-based page the clause is on, when known.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['plain'],
        properties: {
          plain: { type: 'string' },
          details: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (args, value) => [{ type: 'text', text: [value.plain, ...(value.details || [])].join('\n') }],
    },
    async execute(args) {
      const opened = await open(args && args.path)
      const text = String((args && args.text) || '').trim()
      if (text === '') throw new Error('`text` is required')
      const page = Math.max(1, Math.min(opened.doc.pages, Number((args && args.page) || 1)))
      const explanation = await service.explain.explain({
        cacheDir: opened.doc.cache,
        page: page,
        text: text,
        document: opened.doc.fileName,
      })
      const details = [
        `clause type: ${explanation.clauseType}`,
        `obligation: ${explanation.obligation.verb || 'n/a'} / ${explanation.obligation.strength || 'n/a'}${explanation.obligation.subject ? ` (subject: ${explanation.obligation.subject})` : ''}`,
        explanation.crossRefs.length > 0
          ? `cross references: ${explanation.crossRefs.map(ref => `${ref.ref}${ref.page === null ? ' (page unknown)' : ` -> p.${ref.page}`}`).join('; ')}`
          : 'cross references: none',
        explanation.conditions.length > 0 ? `conditions: ${explanation.conditions.join(' | ')}` : '',
        explanation.ambiguities.length > 0 ? `ambiguities: ${explanation.ambiguities.join(' | ')}` : '',
        `source: p.${explanation.page}${explanation.section ? ` section ${explanation.section}` : ''}`,
      ].filter(line => line !== '')
      return { plain: explanation.plain, details: details }
    },
  }

  /** `protocol_annotations`: the reader's highlight layer, readable and writable. */
  const annotationTool = {
    name: 'protocol_annotations',
    description: [
      'List or add highlights/comments on a protocol document. Use it to see what the user already marked (their highlights show what matters to them) and to record your own findings for them to review.',
      'Highlights you add are labelled with author "agent".',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'op'],
      properties: {
        path: { type: 'string', description: 'Absolute path of the PDF.' },
        op: {
          type: 'string',
          enum: ['list', 'add'],
          description: 'list: every highlight with page and comment. add: create one highlight from a verbatim quote.',
        },
        page: { type: 'integer', description: '1-based page for `add`.' },
        quote: { type: 'string', description: 'Verbatim text to highlight for `add` (matched inside that page).' },
        comment: { type: 'string', description: 'Optional comment for `add`.' },
        color: {
          type: 'string',
          enum: ['yellow', 'green', 'blue', 'pink', 'purple'],
          description: 'Highlight colour for `add` (default yellow).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (args, value) => [{ type: 'text', text: [value.summary, ...(value.lines || [])].join('\n') }],
    },
    async execute(args) {
      const opened = await open(args && args.path)
      const op = args && args.op
      if (op === 'list') {
        const items = await service.annotations.list(opened.doc.cache, opened.doc.pages)
        return {
          summary: `${items.length} highlight(s).`,
          lines: items.slice(0, 60).map(item => `  [p.${item.page}] (${item.color}${item.author === 'agent' ? ', agent' : ''}) ${clip((item.quote && item.quote.exact) || '', 200)}${item.comment ? ` — ${clip(item.comment, 200)}` : ''}`),
        }
      }
      if (op === 'add') {
        const page = Math.max(1, Math.min(opened.doc.pages, Number((args && args.page) || 1)))
        const quote = String((args && args.quote) || '').trim()
        if (quote === '') throw new Error('`quote` is required for op "add"')
        const model = await service.pageModel(opened.doc.cache, page)
        const words = model.words || []
        const needle = quote.replace(/\s+/g, '').toLowerCase()
        // Find the quote as a contiguous run of words on this page.
        let start = -1
        let end = -1
        for (let index = 0; index < words.length && start === -1; index += 1) {
          let text = ''
          for (let cursor = index; cursor < words.length && text.length <= needle.length; cursor += 1) {
            text += String(words[cursor].t || '').replace(/\s+/g, '').toLowerCase()
            if (text === needle) { start = index; end = cursor; break }
            if (text.length > needle.length) break
          }
        }
        if (start === -1) throw new Error(`quote not found on p.${page}; copy it verbatim from that page`)
        const rects = []
        const rows = new Map()
        for (let index = start; index <= end; index += 1) {
          const box = words[index].b
          const key = Math.round(box[1] * 200)
          const row = rows.get(key)
          if (row === undefined) rows.set(key, [box[0], box[1], box[2], box[3]])
          else {
            row[0] = Math.min(row[0], box[0])
            row[2] = Math.max(row[2], box[2])
            row[3] = Math.max(row[3], box[3])
          }
        }
        for (const row of rows.values()) rects.push(row)
        const exact = words.slice(start, end + 1).map(word => word.t).join(' ')
        const created = await service.annotations.mutate(opened.doc.cache, 'create', {
          docId: opened.doc.docId,
          page: page,
          quote: {
            exact: exact,
            prefix: words.slice(Math.max(0, start - 16), start).map(word => word.t).join(' '),
            suffix: words.slice(end + 1, Math.min(words.length, end + 17)).map(word => word.t).join(' '),
          },
          position: { startWord: start, endWord: end },
          rects: rects,
          color: (args && args.color) || 'yellow',
          comment: (args && args.comment) || '',
          author: 'agent',
        })
        return {
          summary: `created highlight ${created.id} on p.${page}.`,
          lines: [`  ${clip(exact, 200)}`],
        }
      }
      throw new Error(`unsupported op: ${op}`)
    },
  }

  /**
   * `protocol_kb`: generate, manage and query knowledge bases.
   *
   * This is the tool that makes the plugin work for a standard it has never seen:
   * build from any supported document, then query the artifacts the build detected
   * for that document's own conventions.
   */
  const kbTool = {
    name: 'protocol_kb',
    description: [
      'Generate, list and query knowledge bases for protocol documents.',
      'A knowledge base is derived from the document itself: the builder detects how this standard labels its clause ids, figures, tables, obligation words and glossary, then writes sections, chapters, requirement statements, figure/table lists, a glossary and a search index.',
      'Use `build` once per document (it reuses the reader\'s parsed model), then `query` for page-anchored answers. Every result carries a page number you can cite; clause, figure and table rows also carry a `blockId` (e.g. p0291b012) — cite that, then call op "verify" with the block ids you used so a wrong or invented citation is caught before the answer is shown.',
      'Table rows carry a cell matrix when you pass `cells: true` to `query` (kind "tables"); read the cells instead of guessing what a limits table says.',
      'For a conceptual question whose wording may differ from the document (or is written in another language), pass `hybrid: true` with kind "clauses": keyword search is fused with semantic recall. The semantic index is optional — run op "embed" once per KB to build it; without it `hybrid` simply falls back to keyword search.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['build', 'list', 'info', 'query', 'verify', 'embed', 'remove', 'link'],
          description: 'build: create or refresh the KB for a document. list: every KB with its source file. info: one KB, its detected profile and artifacts. query: read the KB. verify: check cited block ids against the document. embed: build the optional semantic (vector) index for the KB. remove: delete a KB. link: which KB a document maps to.',
        },
        path: { type: 'string', description: 'Absolute path of the document for `build` and `link`.' },
        kbId: { type: 'string', description: 'Knowledge base id for `info`, `query`, `verify`, `embed` and `remove`.' },
        force: { type: 'boolean', description: 'Rebuild even when the KB is current (`build`).' },
        q: { type: 'string', description: 'Query text for `query`; empty lists the artifact.' },
        kind: {
          type: 'string',
          enum: ['pages', 'clauses', 'figures', 'tables', 'glossary', 'sections'],
          description: 'Which artifact `query` reads (default pages).',
        },
        limit: { type: 'integer', description: 'Maximum rows for `query` (default 20, max 100).' },
        cells: {
          type: 'boolean',
          description: 'For `query` with kind "tables": include the extracted cell rows (and table footnotes) of each matched table. Off by default so a table list stays small.',
        },
        hybrid: {
          type: 'boolean',
          description: 'For `query` with kind "clauses": fuse keyword search with semantic recall (RRF). Pass true for paraphrased or cross-language questions. Falls back to keyword search when the semantic index or model is absent.',
        },
        citations: {
          type: 'array',
          description: 'For `verify`: the block ids your answer relies on, e.g. [{"blockId":"p0291b012","page":291}]. `page` is optional and is checked against the real page.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['blockId'],
            properties: {
              blockId: { type: 'string', description: 'A block id printed by `query` or `protocol_doc`, e.g. p0291b012.' },
              page: { type: 'integer', description: 'The page you believe the block is on; a mismatch is reported.' },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (args, value) => [{ type: 'text', text: [value.summary, ...(value.lines || [])].join('\n') }],
    },
    async execute(args) {
      const op = args && args.op
      if (op === 'build') {
        const path = args && args.path
        if (!path) throw new Error('`path` is required for op "build"')
        const job = await service.kb.build(toFileAddress(path), { force: Boolean(args.force) })
        const settled = await job.promise
        if (settled.error !== undefined) throw new Error(settled.error)
        const manifest = settled.manifest
        const stats = (manifest && manifest.stats) || {}
        const profile = (manifest && manifest.profile) || {}
        return {
          summary: `knowledge base ${manifest.kbId} ready in ${Math.round((manifest.buildMs || 0) / 1000)}s: ${stats.sections} sections, ${stats.clauses} requirement paragraphs, ${stats.figures} figures, ${stats.tables} tables, ${stats.glossary} glossary terms.`,
          lines: [
            `  detected clause id families: ${(profile.clauseIds || []).map(item => item.name).join(', ') || 'none'}`,
            `  detected obligation words: ${(profile.normativeWords || []).slice(0, 6).map(item => item.name).join(', ') || 'none'}`,
            `  glossary section: ${profile.glossary ? profile.glossary.title : 'none'}`,
            `  kbId: ${manifest.kbId} (pass it to \`query\` with op "query")`,
          ],
        }
      }
      if (op === 'list') {
        const items = await service.kb.list()
        return {
          summary: `${items.length} knowledge base(s) under ${service.kb.root}.`,
          lines: items.slice(0, 40).map(item => `  ${item.kbId}  ${item.title}  (${item.pages} pages, ${item.stats ? item.stats.clauses : '?'} clauses)  src: ${item.sourcePath}${item.available ? '' : '  [directory missing]'}`),
        }
      }
      if (op === 'link') {
        const path = args && args.path
        if (!path) throw new Error('`path` is required for op "link"')
        const opened = await service.open(toFileAddress(path))
        if (!opened.ok || opened.doc === undefined) throw new Error(`cannot open document: ${opened.status}`)
        const record = await service.kb.find({ path: opened.resolved.resolvedPath })
        if (record === undefined) {
          const status = await service.kb.statusOfAddress(toFileAddress(path))
          return { summary: `no knowledge base for this document yet (status: ${status.status}). Build one with op "build".`, lines: [] }
        }
        return {
          summary: `this document maps to knowledge base ${record.kbId} (${record.title}).`,
          lines: [`  built ${record.builtAt}; ${record.pages} pages; stats ${JSON.stringify(record.stats)}`],
        }
      }
      if (op === 'info') {
        const kbId = args && args.kbId
        if (!kbId) throw new Error('`kbId` is required for op "info"')
        const record = await service.kb.find({ kbId })
        if (record === undefined) throw new Error(`unknown knowledge base: ${kbId}`)
        const artifacts = await service.kb.artifactsOf(kbId)
        const semantic = await service.kb.semanticStatus(kbId).catch(() => ({ available: false }))
        return {
          summary: `${record.kbId} — ${record.title}: ${JSON.stringify(record.stats)}`,
          lines: [
            `  source: ${record.sourcePath}`,
            `  directory: ${record.kbDir}`,
            `  chapters: ${artifacts.chapters}`,
            `  profile: ${JSON.stringify(record.profile)}`,
            `  index: ${record.index && record.index.available ? 'FTS5' : 'unavailable'}`,
            semantic.available === true
              ? `  semantic index: built (${semantic.clauses} clauses, ${semantic.dim} dims, ${semantic.model})`
              : `  semantic index: not built${semantic.modelPresent === false ? ' (embedding model not installed)' : ''} — op "embed" builds it`,
            artifacts.missing.length > 0 ? `  missing artifacts: ${artifacts.missing.join(', ')}` : '  all artifacts present',
          ],
        }
      }
      if (op === 'embed') {
        const kbId = args && args.kbId
        if (!kbId) throw new Error('`kbId` is required for op "embed"')
        try {
          const result = await service.kb.embed(kbId)
          return {
            summary: `semantic index ready: ${result.clauses} clauses × ${result.dim} dims in ${Math.round(result.ms / 1000)}s. Pass \`hybrid: true\` with kind "clauses" to fuse it with keyword search.`,
            lines: [`  artifact: semantic.sqlite (${Math.round(result.bytes / 1024)} KB)`],
          }
        } catch (error) {
          throw new Error(`semantic index build failed: ${error && error.message ? error.message : error}`)
        }
      }
      if (op === 'query') {
        const kbId = args && args.kbId
        if (!kbId) throw new Error('`kbId` is required for op "query"')
        const result = await service.kb.query(kbId, { q: args.q, kind: args.kind, limit: args.limit, cells: args.cells === true, hybrid: args.hybrid === true })
        const lines = []
        for (const item of result.items || []) {
          // `b=<blockId>` is the citable identity: it is what `verify` checks.
          const where = `[p.${item.page}${item.blockId ? ` b=${item.blockId}` : ''}]`
          if (result.kind === 'tables' && Array.isArray(item.cells) && item.cells.length > 0) {
            lines.push(`  ${where} Table ${item.number}: ${clip(item.title, 160)} (${item.rows} rows × ${item.cols} cols)`)
            for (const row of item.cells) {
              lines.push(`      | ${row.map(cell => clip(cell, 180).replace(/\|/g, '\\|')).join(' | ')} |`)
            }
            for (const note of item.notes || []) lines.push(`      note: ${clip(note, 220)}`)
            continue
          }
          if (result.kind === 'figures' || result.kind === 'tables') {
            const suffix = result.kind === 'tables' && item.rows > 0 ? ` (${item.rows} rows × ${item.cols} cols)` : ''
            lines.push(`  ${where} ${result.kind === 'figures' ? 'Figure' : 'Table'} ${item.number}: ${clip(item.title, 160)}${suffix}`)
          } else if (result.kind === 'glossary') {
            lines.push(`  [p.${item.page}] ${item.term} — ${clip(item.definition, 200)}`)
          } else if (result.kind === 'sections') {
            lines.push(`  [p.${item.page}-${item.endPage}] ${item.id} ${item.title}`)
          } else if (result.kind === 'clauses') {
            // On a hybrid query, say which channel(s) found the row so the model can
            // weigh an exact keyword hit against a purely semantic neighbour.
            const marker = result.via === 'hybrid' && Array.isArray(item.sources)
              ? `  (${item.sources.map(source => source === 'fts' ? `kw#${item.rrf.fts}` : `sem#${item.rrf.semantic}`).join('+')})`
              : ''
            lines.push(`  ${where} ${item.section ? item.section + ' ' : ''}${clip(item.text || item.quote, 300)}${marker}`)
          } else {
            lines.push(`  [p.${item.page}]${item.section ? ' ' + item.section : ''} ${clip(item.text, 300)}`)
          }
        }
        const mode = result.via === 'hybrid'
          ? ` via hybrid (keyword + semantic, RRF${result.semantic && result.semantic.model ? ', ' + result.semantic.model : ''})`
          : (result.via ? ` via ${result.via}` : '')
        const fallback = result.via !== 'hybrid' && result.semantic && result.semantic.available === false && args && args.hybrid === true
          ? ` [semantic unavailable: ${result.semantic.reason || 'not built'}; ${result.semantic.hint || 'keyword search only'}]`
          : ''
        return {
          summary: `${result.total} ${result.kind} match(es)${mode}.${fallback}`,
          lines: lines.length > 0 ? lines : ['  (no match)'],
        }
      }
      if (op === 'verify') {
        const kbId = args && args.kbId
        if (!kbId) throw new Error('`kbId` is required for op "verify"')
        const citations = Array.isArray(args.citations) ? args.citations : []
        if (citations.length === 0) throw new Error('`citations` is required for op "verify" (a non-empty array of {blockId, page?})')
        const result = await service.kb.verify(kbId, citations)
        const lines = []
        for (const item of result.valid) {
          lines.push(`  OK   ${item.blockId} p.${item.page} (${item.kind}${item.section ? ' ' + item.section : ''}): ${clip(item.text, 160)}`)
        }
        for (const item of result.invalid) {
          lines.push(item.reason === 'page-mismatch'
            ? `  BAD  ${item.blockId}: claimed p.${item.claimedPage}, actually p.${item.actualPage}`
            : `  BAD  ${item.blockId || '(empty)'}: ${item.reason}`)
        }
        return {
          summary: `${result.valid.length}/${result.total} citation(s) verified; ${result.invalid.length} invalid.`,
          lines: lines.length > 0 ? lines : ['  (no citations)'],
        }
      }
      if (op === 'remove') {
        const kbId = args && args.kbId
        if (!kbId) throw new Error('`kbId` is required for op "remove"')
        const result = await service.kb.remove(kbId)
        return { summary: result.removed ? `removed knowledge base ${kbId}${result.directoryRemoved ? ' and its directory' : ''}.` : `no knowledge base ${kbId}.`, lines: [] }
      }
      throw new Error(`unsupported op: ${op}`)
    },
  }

  /**
   * `protocol_terms`: the document's bilingual terminology base.
   *
   * Translation quality depends on a consistent glossary, and the glossary is
   * what makes a Chinese rendering of a standard readable across 2000 pages. This
   * tool lets the model look a term up (so it uses the reader's agreed name
   * instead of inventing one) and contribute corrected names, which then apply to
   * every subsequent translation of that document.
   */
  const termsTool = {
    name: 'protocol_terms',
    description: [
      'Read and maintain the bilingual terminology base of a protocol document.',
      'A term entry is `{ en, zh, status, source, page }`. Only `confirmed` entries are applied to translations, so the reader sees the same Chinese name for a term on every page.',
      'Use `list` to read the glossary (with review counts), `lookup` to check how an English term is rendered before you translate a passage yourself, `add` to record a correction (it is confirmed immediately), and `generate` to have the model propose Chinese for terms that still have none.',
      '`seed-auto` pulls term candidates the knowledge base extracted from the document\'s prose (definition sentences and expanded acronyms) into the term base; review them, then `generate` names and `confirm` accepts.',
      'Prefer this over inventing a translation: a wrong term propagates through every page.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op', 'path'],
      properties: {
        op: {
          type: 'string',
          enum: ['list', 'lookup', 'add', 'seed-auto', 'generate', 'confirm'],
          description: 'list: the glossary plus counts. lookup: how one or more English terms are rendered. add: record a confirmed name. seed-auto: merge auto-extracted term candidates from the KB. generate: propose Chinese for pending terms. confirm: accept every proposed name that has one.',
        },
        path: { type: 'string', description: 'Absolute path of the document.' },
        terms: {
          type: 'array',
          items: { type: 'string' },
          description: 'English terms to look up (`lookup`).',
        },
        entries: {
          type: 'array',
          description: 'Rows to record (`add`): `[{ en, zh }]`.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['en', 'zh'],
            properties: {
              en: { type: 'string' },
              zh: { type: 'string' },
            },
          },
        },
        q: { type: 'string', description: 'Substring filter for `list`.' },
        limit: { type: 'integer', description: 'Maximum rows to return (default 60, max 400).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (args, value) => [{ type: 'text', text: [value.summary, ...(value.lines || [])].join('\n') }],
    },
    async execute(args) {
      const op = args && args.op
      const path = args && args.path
      if (!path) throw new Error('`path` is required')
      const opened = await open(path)
      const cacheDir = opened.doc.cache

      if (op === 'list') {
        const entries = await service.terms.load(cacheDir)
        const stats = await service.terms.stats(cacheDir)
        const needle = String((args && args.q) || '').trim().toLowerCase()
        const limit = Math.max(1, Math.min(400, Number(args && args.limit) || 60))
        const rows = (needle === '' ? entries : entries.filter(entry =>
          entry.en.toLowerCase().includes(needle) || String(entry.zh || '').toLowerCase().includes(needle)))
          .slice(0, limit)
        return {
          summary: `${stats.total} terms: ${stats.confirmed} confirmed, ${stats.candidates} waiting review, ${stats.pending} without a Chinese name; ${stats.active} are applied to translations.`,
          lines: rows.map(entry => `  ${entry.status === 'confirmed' ? 'OK ' : '   '}${entry.zh || '(none)'} = ${entry.en}${entry.page ? `  [p.${entry.page}]` : ''}`),
        }
      }

      if (op === 'lookup') {
        const wanted = Array.isArray(args && args.terms) ? args.terms : []
        if (wanted.length === 0) throw new Error('`terms` is required for op "lookup"')
        const active = await service.terms.activeGlossary(cacheDir)
        const index = new Map(active.map(entry => [entry.en.toLowerCase(), entry.zh]))
        const all = await service.terms.load(cacheDir)
        const pendingIndex = new Map(all.map(entry => [entry.en.toLowerCase(), entry]))
        const lines = wanted.map((term) => {
          const key = String(term || '').trim().toLowerCase()
          if (key === '') return '  (empty term)'
          const confirmed = index.get(key)
          if (confirmed !== undefined) return `  ${confirmed} = ${term}  [confirmed]`
          const row = pendingIndex.get(key)
          if (row !== undefined && String(row.zh || '').trim() !== '') return `  ${row.zh} = ${term}  [proposed, not yet confirmed]`
          // Not in the base yet: report the document's own definition so the model
          // can still ground its wording in the standard.
          return `  ${term}  [no entry — not in the term base]`
        })
        return {
          summary: `${wanted.length} lookup(s); only entries marked [confirmed] are used for translation.`,
          lines: lines,
        }
      }

      if (op === 'add') {
        const rows = Array.isArray(args && args.entries) ? args.entries : []
        if (rows.length === 0) throw new Error('`entries` is required for op "add"')
        const payload = rows
          .map(row => ({ en: String((row && row.en) || '').trim(), zh: String((row && row.zh) || '').trim() }))
          .filter(row => row.en !== '' && row.zh !== '')
        if (payload.length === 0) throw new Error('every entry needs a non-empty `en` and `zh`')
        const entries = await service.terms.merge(cacheDir, payload.map(row => ({ en: row.en, zh: row.zh, status: 'confirmed', source: 'agent' })))
        const stats = await service.terms.stats(cacheDir)
        return {
          summary: `recorded ${payload.length} term(s) and confirmed them; ${stats.active} terms now apply to translations of this document.`,
          lines: payload.map(row => `  ${row.zh} = ${row.en}`),
        }
      }

      if (op === 'seed-auto') {
        const result = await service.terms.mergeAutoCandidates(cacheDir)
        const stats = await service.terms.stats(cacheDir)
        return {
          summary: `added ${result.added} auto-extracted candidate(s) from the knowledge base; ${stats.pending} term(s) now wait for a Chinese name, ${stats.candidates} candidate(s) in total.`,
          lines: (result.entries || [])
            .filter(entry => entry.source === 'auto' && entry.status !== 'confirmed' && String(entry.zh || '').trim() === '')
            .slice(0, 40)
            .map(entry => `  ${entry.en}${entry.page ? `  (p.${entry.page})` : ''}`),
        }
      }

      if (op === 'generate') {
        const result = await service.terms.generate(cacheDir, { limit: args && args.limit })
        const stats = await service.terms.stats(cacheDir)
        // `proposed` is a count; the rows themselves are all of `entries`.
        const fresh = (result.entries || [])
          .filter(entry => entry.status !== 'confirmed' && String(entry.zh || '').trim() !== '')
          .slice(0, 60)
        return {
          summary: `proposed Chinese for ${result.proposed || 0} new term(s); ${stats.pending} still without a name, ${stats.candidates} waiting review.`,
          lines: fresh.map(row => `  ${row.zh} = ${row.en}`),
        }
      }

      if (op === 'confirm') {
        const result = await service.terms.confirmAll(cacheDir)
        const stats = await service.terms.stats(cacheDir)
        return {
          summary: `confirmed ${result.confirmed} term(s); ${stats.active} terms now apply to translations.`,
          lines: [],
        }
      }

      throw new Error(`unsupported op: ${op}`)
    },
  }

  return [docTool, explainTool, annotationTool, kbTool, termsTool]
}

/** The system-prompt section that explains the workflow (schemas stay in the tools). */
export const WORKFLOW_SECTION = [
  'Reading protocol documents:',
  '- The user can open any standards document (PDF or DOCX) in the Protocol reader (right sidebar). Its tools read the same page-anchored index the reader displays, so a result you return with `[p.N]` is a page the user can jump to.',
  '- The reader works for any standard: it detects each document\'s own conventions (clause ids, figure/table labels, obligation words, glossary) instead of assuming one format.',
  '- When a question is about a specification, answer from `protocol_doc` (search/section/page) instead of recollection, and cite the page for every claim.',
  '- A page citation cannot be checked (a page always exists); a block citation can. `protocol_doc` page/section lines and `protocol_kb` query rows print `b=<blockId>` (e.g. `[p.291 b=p0291b012]`). When your answer names a specific clause, figure or table, cite that blockId, and before finishing call `protocol_kb` op "verify" with the block ids you relied on — a BAD result means the citation does not exist or its page is wrong, so fix the answer instead of shipping it.',
  '- For sustained study of a standard, build its knowledge base once with `protocol_kb` op "build"; afterwards `protocol_kb` op "query" gives requirement statements, figure/table lists, glossary entries and sections, all page-anchored. `protocol_kb` op "list" shows what already exists, and op "link" tells which KB a document maps to.',
  '- Keyword search only matches the words the document uses. For a conceptual question, or one phrased in another language, call `protocol_kb` op "query" with kind "clauses" and `hybrid: true` after building the semantic index once with op "embed".',
  '- Table rows carry a cell matrix when you pass `cells: true` to `protocol_kb` op "query" (kind "tables"); read the cells instead of guessing what a limits table says.',
  '- `protocol_annotations` shows what the user highlighted; treat their highlights as intent signals, and record important findings as agent highlights.',
  '- `protocol_terms` is the document\'s bilingual term base. Look a term up before translating a passage yourself, so the wording matches what the reader sees everywhere else; record a correction with op "add" (it applies to every later translation of that document).',
  '- `protocol_explain` resolves cross-reference page numbers against the document; cite the resolved page, never a guessed one.',
].join('\n')
