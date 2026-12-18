/**
 * Tests for the table cell matrix (P1-6).
 *
 * The knowledge base used to stop at "Table 10 — AtomicETH fields, p.176": the
 * numbers and the title were there, the contents were not. These tests pin:
 *   1. `protocol_kb query kind=tables` returns `rows`/`cols` and, with `cells: true`,
 *      the parsed matrix and footnotes;
 *   2. the tool renders the matrix as rows and never dumps it unless asked;
 *   3. the live Host returns real cells for the fixture tables.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

/**
 * Wait until the rebuild has actually finished.
 *
 * `fresh` is NOT the signal: it only says the registered KB matches the current
 * document content, and a rebuild of an unchanged document has a `ready` record
 * with `fresh: true` from the very first poll. `builtAt` changes only when the
 * new build lands.
 */
async function waitForRebuild(address, beforeBuiltAt, deadlineMs = 60000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const status = await call('GET', '/api/kb/status', { address })
    const json = status.json || {}
    if (json.status === 'ready' && json.stats && json.stats.tables >= 3 && (beforeBuiltAt === undefined || json.builtAt !== beforeBuiltAt)) {
      const info = await call('GET', '/api/kb/info', { kbId: json.kbId })
      if (info.json && info.json.ok === true) return json
    }
    await new Promise(resolve => setTimeout(resolve, 700))
  }
  return undefined
}

export async function runTableCells(suite) {
  suite.group('table cell matrix')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'tools.js')).href)

  // ---------------------------------------------------------------- tool surface
  // A fake KB service: `query` returns a table; `verify`/other ops are unused.
  const seen = []
  const tableItem = {
    number: '1',
    title: 'Operation code assignments',
    page: 6,
    blockId: 'p0006b004',
    rows: 4,
    cols: 3,
    cells: [['OpCode', 'Name', 'Service'], ['0x00', 'SEND', 'RC or UC']],
    notes: ['a. Codes not listed here are reserved.'],
  }
  const fake = {
    kb: {
      query: async (kbId, options) => {
        seen.push(options)
        const items = options.cells === true
          ? [tableItem]
          : [{ number: tableItem.number, title: tableItem.title, page: tableItem.page, blockId: tableItem.blockId, rows: 4, cols: 3 }]
        return { kind: 'tables', total: 1, items }
      },
    },
  }
  const kbTool = createToolDefinitions(fake, {}).find(definition => definition.name === 'protocol_kb')
  suite.ok('protocol_kb declares a cells flag', kbTool.parameters.properties.cells !== undefined && kbTool.parameters.properties.cells.type === 'boolean')

  const plain = await kbTool.execute({ op: 'query', kbId: 'k', kind: 'tables' })
  suite.ok('a plain table row reports its size', /4 rows × 3 cols/.test(plain.lines.join('\n')), plain.lines.join(' | '))
  suite.ok('a plain table row does not dump cells', !plain.lines.join('\n').includes('| OpCode |'), plain.lines.join(' | ').slice(0, 120))
  suite.ok('cells stays off by default', seen[seen.length - 1].cells === false, JSON.stringify(seen[seen.length - 1]))

  const full = await kbTool.execute({ op: 'query', kbId: 'k', kind: 'tables', cells: true })
  const text = full.lines.join('\n')
  suite.ok('cells: true is passed through', seen[seen.length - 1].cells === true)
  suite.ok('the header row is rendered', text.includes('| OpCode | Name | Service |'), text.slice(0, 200))
  suite.ok('a data row is rendered', text.includes('| 0x00 | SEND | RC or UC |'), text.slice(0, 200))
  suite.ok('the footnote is rendered as a note', text.includes('note: a. Codes not listed here are reserved.'), text.slice(0, 300))
  suite.ok('the caption keeps its page and block id', text.includes('[p.6 b=p0006b004]'), text.slice(0, 120))
  suite.ok('a pipe inside a cell is escaped', (await (async () => {
    fake.kb.query = async () => ({ kind: 'tables', total: 1, items: [{ ...tableItem, cells: [['a|b', 'c']] }] })
    const escaped = await kbTool.execute({ op: 'query', kbId: 'k', kind: 'tables', cells: true })
    return escaped.lines.join('\n').includes('| a\\|b | c |')
  })()))

  // ------------------------------------------------------------- live end-to-end
  if (!(await hostAlive())) {
    suite.ok('live table cells', true, 'host not running, skipped')
    return
  }
  suite.group('table cells on the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  // The fixture PDF may have changed since the last model build: opening it rebuilds
  // the page model first, so ask for the doc before the KB and wait for `ready`.
  let docReply = await call('GET', '/api/doc', { address })
  if (!(docReply.json && docReply.json.status === 'ready')) {
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 800))
      docReply = await call('GET', '/api/doc', { address })
      if (docReply.json && docReply.json.status === 'ready') break
    }
  }
  suite.ok('the fixture document opens', docReply.json && docReply.json.ok === true && docReply.json.doc !== undefined, JSON.stringify(docReply.json).slice(0, 120))
  const before = await call('GET', '/api/kb/status', { address })
  const beforeBuiltAt = before.json && before.json.builtAt
  const started = await call('POST', '/api/kb/build', {}, { address, force: true })
  suite.ok('the fixture KB rebuilds', started.json && started.json.ok === true, JSON.stringify(started.json).slice(0, 100))
  const status = await waitForRebuild(address, beforeBuiltAt)
  suite.ok('the fixture KB is ready', status !== undefined && status.kbId !== undefined, JSON.stringify(status && status.kbId))
  if (status === undefined) return
  const kbId = status.kbId

  const list = await call('GET', '/api/kb/query', { kbId, kind: 'tables', limit: 10 })
  const items = (list.json && list.json.items) || []
  suite.ok('tables are listed with rows/cols', items.length >= 3 && items.every(item => Number.isInteger(item.rows)), JSON.stringify(items.map(item => [item.number, item.rows, item.cols])))
  suite.ok('cells are omitted from a plain query', items.every(item => item.cells === undefined), JSON.stringify(items[0]).slice(0, 120))

  const full2 = await call('GET', '/api/kb/query', { kbId, kind: 'tables', limit: 10, cells: 1 })
  const fullItems = (full2.json && full2.json.items) || []
  const first = fullItems.find(item => item.number === '1')
  suite.ok('cells: 1 returns the matrix', first !== undefined && Array.isArray(first.cells) && first.cells.length === 4, JSON.stringify(first && first.cells && first.cells.length))
  suite.ok('the header row is split into its columns', first !== undefined && JSON.stringify(first.cells[0]) === JSON.stringify(['OpCode', 'Name', 'Service']), JSON.stringify(first && first.cells && first.cells[0]))
  suite.ok('a data row is split into its columns', first !== undefined && JSON.stringify(first.cells[1]) === JSON.stringify(['0x00', 'SEND', 'RC or UC']), JSON.stringify(first && first.cells && first.cells[1]))
  suite.ok('the footnote is carried separately', first !== undefined && Array.isArray(first.notes) && first.notes[0] === 'a. Codes not listed here are reserved.', JSON.stringify(first && first.notes))
  // The other two fixture tables come through too.
  const table3 = fullItems.find(item => item.number === '3')
  suite.ok('a second table extracts its own cells', table3 !== undefined && Array.isArray(table3.cells) && table3.cells[0] && table3.cells[0][0] === 'Field', JSON.stringify(table3 && table3.cells && table3.cells[0]))
}
