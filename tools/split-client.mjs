#!/usr/bin/env node
/**
 * Split the monolithic `client.js` into modules under `src/client/`.
 *
 * One-off migration, kept in the repo so the split is auditable and repeatable.
 * The single file is sliced by top-level declaration (physical order), each slice
 * is assigned to a module, and imports are inferred by scanning each slice for
 * identifiers that another module defines.
 *
 * React cannot be imported: the DSH client bundle only exposes a fixed module
 * table, so `require('react')` is bound once in the entry and every module reads
 * it through a live proxy (`rt.React`, `rt.h`). A proxy rather than a value
 * because ES module evaluation order would otherwise leave the binding empty when
 * a module's top-level code runs.
 *
 * Usage: node tools/split-client.mjs
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// The monolith is kept aside because `build.mjs` writes the bundle to client.js.
const SOURCE = join(ROOT, 'legacy', 'client.monolith.js')
const OUT = join(ROOT, 'src', 'client')
const lines = readFileSync(SOURCE, 'utf8').split('\n')

/** Every top-level declaration, in physical order. */
function declarations() {
  // The plugin object at the end of the file is hand-written into plugin.js, so
  // the last movable block must stop before it.
  const tailStart = lines.findIndex(line => /^    return \{$/.test(line))
  const found = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^    (?:(?:async )?function|const|let|class) ([A-Za-z_$][\w$]*)/.exec(lines[index])
    if (match === null) continue
    let banner = index
    while (banner > 0 && /^\s{4,}(\/\/|\*|\/\*)/.test(lines[banner - 1])) banner -= 1
    found.push({ name: match[1], start: banner, line: index })
  }
  // Each slice runs to the line before the next slice's banner.
  return found.map((entry, index) => {
    const next = found[index + 1]
    const naturalEnd = next === undefined ? lines.length - 1 : next.start - 1
    const end = tailStart > 0 ? Math.min(naturalEnd, tailStart - 2) : naturalEnd
    return { ...entry, end: end }
  })
}

/** name -> module file (relative to src/client/). */
const MODULE_OF = {
  // React is provided by the runtime binding, not moved.
  React: null,
  h: null,

  // constants.js
  IMPL_ID: 'constants.js',
  KIND: 'constants.js',
  PREFIX: 'constants.js',
  CLAIMED_EXT: 'constants.js',
  FILE_ADDRESS_PREFIX: 'constants.js',
  PAGE_GAP: 'constants.js',
  COLUMN_INSET: 'constants.js',
  ZOOM_MIN: 'constants.js',
  ZOOM_MAX: 'constants.js',

  // styles.js
  S: 'styles.js',
  HIGHLIGHT_COLORS: 'styles.js',

  // utils.js
  decodeSegment: 'utils.js',
  parseFileAddress: 'utils.js',
  titleOf: 'utils.js',
  sx: 'utils.js',
  clamp: 'utils.js',
  buildOutlineTree: 'utils.js',
  mergeRectRows: 'utils.js',
  rangeRects: 'utils.js',
  addressOfPath: 'utils.js',

  // diagnostics.js
  REPORTED: 'diagnostics.js',
  report: 'diagnostics.js',
  resourceStats: 'diagnostics.js',
  reportStats: 'diagnostics.js',
  ensureStyles: 'diagnostics.js',
  LAYOUT_REPORTED: 'diagnostics.js',

  // Hand-written modules: their declarations stay in the source for reference but
  // the module itself is authored by hand (they hold no movable block).
  SIDEBAR: 'state.js',
  Boundary: 'boundary.js',

  // api.js
  api: 'api.js',

  // sources.js
  MODEL_CACHE: 'sources.js',
  MODEL_LIMIT: 'sources.js',
  PINNED_MODELS: 'sources.js',
  MODEL_PENDING: 'sources.js',
  SCROLL_MEMORY: 'sources.js',
  SELECTION_CACHE: 'sources.js',
  SOURCES: 'sources.js',
  SOURCE_LIMIT: 'sources.js',
  PDFJS: 'sources.js',
  PDFJS_PENDING: 'sources.js',
  loadPdfjs: 'sources.js',
  rememberSource: 'sources.js',
  openHostSource: 'sources.js',
  openBrowserSource: 'sources.js',
  openSource: 'sources.js',
  rememberModel: 'sources.js',
  touchModel: 'sources.js',
  loadPageModel: 'sources.js',

  // hooks.js
  useDoc: 'hooks.js',
  usePageModel: 'hooks.js',
  usePageImage: 'hooks.js',
  EMPTY_BLOCKS: 'hooks.js',
  useBlocksByPage: 'hooks.js',
  useTranslations: 'hooks.js',
  useAnnotations: 'hooks.js',

  // components
  Btn: 'components/common.js',
  StatusCard: 'components/common.js',
  PageBox: 'components/common.js',
  SHAPE_REPORTED: 'components/common.js',
  reportShapeOnce: 'components/common.js',
  resolveTabAddress: 'components/common.js',
  AnnotationLayer: 'components/sheet.js',
  PageSheet: 'components/sheet.js',
  OutlineNode: 'components/outline.js',
  TranslationPage: 'components/translation.js',
  TranslationColumn: 'components/translation.js',
  SelectionBar: 'components/selection.js',
  ExplainCard: 'components/explain.js',

  // panels
  SearchPanel: 'panels/search.js',
  KbPanel: 'panels/kb.js',
  TermsPanel: 'panels/terms.js',

  // reader
  ReaderContent: 'reader.js',
  ReaderBody: 'body.js',
}

/** Where each module lives, and one line describing it. */
const MODULES = [
  ['constants.js', 'Fixed identifiers and limits shared by every module.'],
  ['styles.js', 'Inline style objects and the highlight palette.'],
  ['utils.js', 'Address parsing, small helpers, and the rectangle geometry shared\n * by selection bands and annotation highlights.'],
  ['diagnostics.js', 'Client-side failure reporting, the resource snapshot, and the one\n * stylesheet the reader injects.'],
  ['api.js', 'HTTP client for the Host routes.'],
  ['sources.js', 'The `PageSource` contract and its two implementations.\n *\n * A source hides where a page comes from: the Host (Python, exact page model,\n * DOCX support) or the browser (pdf.js, no dependencies). Everything above this\n * layer — selection, annotations, the bilingual column, search — works on the\n * contract alone.'],
  ['hooks.js', 'React hooks over the page sources.'],
  ['components/common.js', 'Small shared components.'],
  ['components/sheet.js', 'One page sheet: page image, the invisible word layer that makes text\n * selectable, our own selection bands, and annotation highlights with their\n * comment card.'],
  ['components/outline.js', 'One outline row, expandable.'],
  ['components/translation.js', 'The bilingual column, laid out at the original page geometry.'],
  ['components/selection.js', 'The floating bar that appears over a selection.'],
  ['components/explain.js', 'Structured explanation card.'],
  ['panels/search.js', 'Full-text search panel.'],
  ['panels/kb.js', 'Knowledge-base panel: build and manage bases.'],
  ['panels/terms.js', 'Terminology panel: review the document\'s Chinese renderings.'],
  ['reader.js', 'The reading surface: toolbar, page column, bilingual column and side panel.'],
  ['body.js', 'The slot body: the reading surface inside the error boundary.'],
]

const HAND_WRITTEN = new Set(['state.js', 'boundary.js'])

const decls = declarations()
const known = new Set(decls.map(entry => entry.name))
const unmapped = [...known].filter(name => MODULE_OF[name] === undefined)
if (unmapped.length > 0) throw new Error(`unmapped declarations: ${unmapped.join(', ')}`)

const missing = Object.keys(MODULE_OF).filter(name => !known.has(name) && name !== 'openHostSource')
// `openHostSource` / `openBrowserSource` are declared inside the sources region but
// were matched as `async function` — reported here so the map stays honest.
if (missing.length > 0) console.log(`note: mapped but not found as a plain declaration: ${missing.join(', ')}`)

/** Slice text for one declaration. */
function textOf(entry) {
  return lines.slice(entry.start, entry.end + 1).join('\n')
}

/** Group declarations by module, keeping physical order. */
const byModule = new Map()
for (const entry of decls) {
  const file = MODULE_OF[entry.name]
  if (file === null || file === undefined) continue
  // Hand-written modules own their file; their source declarations are not moved.
  if (HAND_WRITTEN.has(file)) continue
  if (!byModule.has(file)) byModule.set(file, [])
  byModule.get(file).push(entry)
}

/** Names a module exports. */
function exportsOf(file) {
  return (byModule.get(file) || []).map(entry => entry.name)
}

/** Relative import path from one module to another, both relative to src/client/. */
function relPath(fromFile, toFile) {
  const from = fromFile.split('/').slice(0, -1)
  const to = toFile.split('/')
  let index = 0
  while (index < from.length && index < to.length - 1 && from[index] === to[index]) index += 1
  const ups = from.length - index
  const rest = to.slice(index).join('/')
  return (ups > 0 ? '../'.repeat(ups) : './') + rest
}

/** Build the import block for one module by scanning its code for foreign names. */
function importsFor(file) {
  const body = (byModule.get(file) || []).map(textOf).join('\n')
  const own = new Set(exportsOf(file))
  const byTarget = new Map()
  for (const name of known) {
    const target = MODULE_OF[name]
    if (target === undefined || target === null || target === file) continue
    if (own.has(name)) continue
    const pattern = new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}([^\\w$]|$)`)
    if (!pattern.test(body)) continue
    if (!byTarget.has(target)) byTarget.set(target, [])
    byTarget.get(target).push(name)
  }
  const out = []
  for (const [target, names] of [...byTarget.entries()].sort()) {
    out.push(`import { ${[...new Set(names)].sort().join(', ')} } from '${relPath(file, target)}'`)
  }
  return out.join('\n')
}

const header = (file, doc, needs) => {
  const names = []
  if (needs.React) names.push('React')
  if (needs.h) names.push('h')
  const binding = names.length === 0 ? '' : `import { ${names.join(', ')} } from '${relPath(file, 'rt.js')}'\n`
  return `/**\n * ${doc}\n */\n${binding}`
}

/** Write the modules. */
function main() {
  mkdirSync(join(OUT, 'components'), { recursive: true })
  mkdirSync(join(OUT, 'panels'), { recursive: true })
  let total = 0
  for (const [file, doc] of MODULES) {
    const blocks = byModule.get(file) || []
    const body = blocks.map(textOf).join('\n\n')
    const imports = importsFor(file)
    const exports = exportsOf(file).filter(name => name !== 'React' && name !== 'h')
    // Bind React only where it is used, so a reader of the module sees the truth.
    const needs = {
      React: /\bReact\./.test(body),
      h: /(^|[^\w$.])h\(/.test(body),
    }
    const text = `${header(file, doc, needs)}${imports === '' ? '' : imports + '\n'}\n${body}\n\nexport { ${exports.join(', ')} }\n`
    writeFileSync(join(OUT, file), text, 'utf8')
    const count = text.split('\n').length
    total += count
    console.log(`  ${file.padEnd(26)} ${String(blocks.length).padStart(3)} blocks ${String(count).padStart(5)} lines`)
  }
  console.log(`\n${MODULES.length} modules, ${total} lines (source was ${lines.length})`)
  console.log(`\nnot moved (hand-written): rt.js, state.js, plugin.js, index.js`)
  for (const name of ['Boundary']) {
    if (MODULE_OF[name] !== undefined) continue
    console.log(`  ${name} needs a manual module`)
  }
}

main()
