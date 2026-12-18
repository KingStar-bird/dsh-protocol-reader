/**
 * Tests for the notes export (P1-7).
 *
 * The annotation store is the source of truth; the export is the copy that leaves
 * the reader. Two forms: Markdown for a human, JSON for a script. The formatter is
 * a pure function, so it is tested directly; the live part checks the file is
 * written next to the source document with the comment intact.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

export async function runNotesExport(suite) {
  suite.group('notes export format')
  const { formatNotesJson, formatNotesMarkdown } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'annotations.js')).href)
  const annotations = [
    {
      id: 'a1', page: 1, color: 'purple', comment: '这段是术语定义，翻译时须用「贸易协会」。',
      quote: { exact: 'Example Fabric Trade Association', prefix: '', suffix: '' },
      position: { startWord: 3, endWord: 7 }, author: 'user', status: 'ok', createdAt: 1, updatedAt: 2,
    },
    {
      id: 'a2', page: 4, color: 'yellow', comment: '',
      quote: { exact: 'Queue pair state transitions', prefix: '', suffix: '' },
      position: { startWord: 0, endWord: 3 }, author: 'agent', status: 'shifted', createdAt: 3, updatedAt: 4,
    },
  ]

  const markdown = formatNotesMarkdown(annotations, { title: 'spec.pdf' })
  suite.ok('the title names the document', markdown.startsWith('# 标注与笔记 · spec.pdf'), markdown.split('\n')[0])
  suite.ok('the count is stated', markdown.includes('共 2 条标注'))
  suite.ok('notes are grouped by page', markdown.indexOf('## p.1') !== -1 && markdown.indexOf('## p.4') !== -1 && markdown.indexOf('## p.1') < markdown.indexOf('## p.4'))
  suite.ok('the highlighted text is a blockquote', markdown.includes('> Example Fabric Trade Association'))
  suite.ok('the comment is carried', markdown.includes('这段是术语定义，翻译时须用「贸易协会」。'))
  suite.ok('a comment-less note still renders its quote', markdown.includes('> Queue pair state transitions'))
  suite.ok('a shifted note reports its status', markdown.includes('状态 shifted'))
  suite.ok('notes are separated', markdown.includes('---'))
  suite.ok('an empty list says so', formatNotesMarkdown([], { title: 'x.pdf' }).includes('（没有标注）'))
  suite.ok('a multiline quote stays a blockquote', formatNotesMarkdown([{ id: 'm', page: 2, quote: { exact: 'line one\nline two' } }]).includes('> line one\n> line two'))

  const parsed = JSON.parse(formatNotesJson(annotations, { title: 'spec.pdf', exportedAt: '2026-12-15T00:00:00.000Z' }))
  suite.ok('json carries a schema tag', parsed.schema === 'protocol-reader/notes/1')
  suite.ok('json names the document and time', parsed.document === 'spec.pdf' && parsed.exportedAt === '2026-12-15T00:00:00.000Z')
  suite.ok('json lists every note', parsed.count === 2 && parsed.annotations.length === 2)
  suite.ok('json carries quote, comment and position', parsed.annotations[0].quote.exact === 'Example Fabric Trade Association' && parsed.annotations[0].comment.includes('贸易协会') && parsed.annotations[0].position.startWord === 3)
  suite.ok('json keeps the anchor data', Array.isArray(parsed.annotations[0].rects) && parsed.annotations[0].status === 'ok')

  // ------------------------------------------------------------- live end-to-end
  if (!(await hostAlive())) {
    suite.ok('live notes export', true, 'host not running, skipped')
    return
  }
  suite.group('notes export on the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  const notesPath = join(ROOT, 'samples', 'test-protocol-notes.md')
  const jsonPath = join(ROOT, 'samples', 'test-protocol-notes.json')
  let createdId
  try {
    // A dedicated annotation, so the assertion does not depend on what earlier
    // suites left behind.
    const created = await call('POST', '/api/annotations', {}, {
      address,
      action: 'create',
      docId: 'suite-notes',
      page: 1,
      quote: { exact: 'queue pair', prefix: 'the ', suffix: ' model' },
      position: { startWord: 0, endWord: 2 },
      rects: [[0.1, 0.1, 0.2, 0.12]],
      color: 'green',
      comment: '导出验证评论',
    })
    createdId = created.json && created.json.annotation ? created.json.annotation.id : undefined
    suite.ok('a probe annotation is created', created.json && created.json.ok === true && typeof createdId === 'string', JSON.stringify(created.json).slice(0, 100))

    const exported = await call('POST', '/api/annotations/export-notes', {}, { address, format: 'md' })
    suite.ok('the Markdown export succeeds', exported.json && exported.json.ok === true, JSON.stringify(exported.json).slice(0, 120))
    suite.ok('the file lands beside the source document', exported.json && exported.json.path === notesPath, String(exported.json && exported.json.path))
    const text = existsSync(notesPath) ? readFileSync(notesPath, 'utf8') : ''
    suite.ok('the file contains the comment', text.includes('导出验证评论'), text.slice(0, 120))
    suite.ok('the file contains the quoted text', text.includes('> queue pair'), text.slice(0, 200))
    suite.ok('the file names its document', text.startsWith('# 标注与笔记 · test-protocol.pdf'))

    const asJson = await call('POST', '/api/annotations/export-notes', {}, { address, format: 'json' })
    suite.ok('the JSON export succeeds', asJson.json && asJson.json.ok === true, JSON.stringify(asJson.json).slice(0, 120))
    const parsedLive = existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, 'utf8')) : undefined
    suite.ok('the JSON file parses and includes the note', parsedLive !== undefined && parsedLive.annotations.some(item => item.comment === '导出验证评论'))

    // `copy: true` returns the text so the client can use the clipboard.
    const copied = await call('POST', '/api/annotations/export-notes', {}, { address, format: 'md', copy: true })
    suite.ok('copy: true returns the text', copied.json && typeof copied.json.content === 'string' && copied.json.content.includes('导出验证评论'))
    suite.ok('copy: false omits the text', exported.json && exported.json.content === undefined)

    // The source PDF must be untouched by a notes export.
    const docBefore = await call('GET', '/api/doc', { address })
    suite.ok('the document still opens after the export', docBefore.json && docBefore.json.ok === true)

    // No annotation → a clear refusal rather than an empty file.
    if (typeof createdId === 'string') {
      await call('POST', '/api/annotations', {}, { address, action: 'delete', id: createdId })
      createdId = undefined
      const remaining = await call('GET', '/api/annotations', { address })
      const count = remaining.json && Array.isArray(remaining.json.items) ? remaining.json.items.length : 1
      if (count === 0) {
        const none = await call('POST', '/api/annotations/export-notes', {}, { address, format: 'md' })
        suite.ok('no annotations is a clear refusal', none.json && none.json.ok === false && none.json.code === 'no-annotations', JSON.stringify(none.json).slice(0, 100))
      } else {
        suite.ok('no annotations is a clear refusal', true, `other notes remain (${count}), skipped`)
      }
    }
  } finally {
    if (typeof createdId === 'string') {
      await call('POST', '/api/annotations', {}, { address, action: 'delete', id: createdId }).catch(() => undefined)
    }
    rmSync(notesPath, { force: true })
    rmSync(jsonPath, { force: true })
  }
}
