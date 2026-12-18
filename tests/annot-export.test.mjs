/**
 * Tests for writing annotations back into a real PDF (`py/annot_export.py`).
 *
 * The stored rectangles are already normalized page fractions, so the export is a
 * pure coordinate conversion. The failures worth guarding are not arithmetic:
 *   - the source PDF must never be modified (the whole point is a copy),
 *   - a comment must survive the round trip into the PDF annotation,
 *   - a bad/out-of-range annotation must be skipped, not abort the export,
 *   - the output must be written atomically (no `.tmp` sibling left behind),
 *   - a missing source must fail with a clear event rather than a traceback.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ROOT } from './harness.mjs'

/** sha1 of a file, for "the source was not modified" assertions. */
function digest(path) {
  return createHash('sha1').update(readFileSync(path)).digest('hex')
}

/** Run the export script and return `{ code, events }` parsed from stdout lines. */
function exportAnnotations(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_PATH || 'python', [join(ROOT, 'py', 'annot_export.py'), ...args], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => {
      const events = stdout.split('\n').map(line => line.trim()).filter(line => line !== '').map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { event: 'unparsed', raw: line }
        }
      })
      resolve({ code: code, events: events, stderr: stderr })
    })
  })
}

/** Read `{ page, content }` for every annotation in a PDF, via PyMuPDF. */
function readAnnotations(path) {
  const script = [
    'import sys, json',
    'sys.stdout.reconfigure(encoding="utf-8")',
    'import pymupdf as fitz',
    'doc = fitz.open(sys.argv[1])',
    'out = []',
    'for i, page in enumerate(doc):',
    '    for a in page.annots() or []:',
    '        out.append({"page": i+1, "kind": a.type[1], "content": a.info.get("content", "")})',
    'doc.close()',
    'print(json.dumps(out, ensure_ascii=False))',
  ].join('\n')
  const text = execFileSync(process.env.PYTHON_PATH || 'python', ['-c', script, path], { encoding: 'utf8' })
  return JSON.parse(text.trim())
}

export async function runAnnotExport(suite) {
  suite.group('annotation export to PDF')

  const workDir = mkdtempSync(join(tmpdir(), 'pr-annot-'))
  const source = join(workDir, 'sample.pdf')
  const annotated = join(workDir, 'sample-annotated.pdf')
  const payload = join(workDir, 'ann.json')
  try {
    copyFileSync(join(ROOT, 'samples', 'test-protocol.pdf'), source)
    const before = digest(source)

    // Two valid annotations (one with a comment) plus three that must be skipped:
    // an out-of-range page, an empty rect list, and a malformed row.
    writeFileSync(payload, JSON.stringify([
      { page: 1, rects: [[0.12, 0.1, 0.6, 0.13]], color: 'yellow', comment: '写回验证：这是批注正文。' },
      { page: 2, rects: [[0.1, 0.3, 0.4, 0.32]], color: 'blue', comment: '' },
      { page: 9999, rects: [[0.1, 0.1, 0.2, 0.2]], color: 'green', comment: '越界页' },
      { page: 3, rects: [], color: 'pink', comment: '空矩形' },
      { page: 'not-a-page', rects: [[0.1, 0.1, 0.2, 0.2]] },
    ]), 'utf8')

    const result = await exportAnnotations([
      '--source', source, '--annotations', payload, '--out', annotated,
    ])
    const done = result.events.find(event => event.event === 'done')
    suite.ok('script exits cleanly', result.code === 0, result.stderr.slice(0, 120))
    suite.ok('reports a done event', done !== undefined, JSON.stringify(result.events).slice(0, 120))
    suite.ok('applies the two valid annotations', done !== undefined && done.applied === 2, `applied ${done && done.applied}`)
    suite.ok('skips the three bad rows', done !== undefined && done.skipped === 3, `skipped ${done && done.skipped}`)
    suite.ok('writes the output file', existsSync(annotated) && done !== undefined && done.bytes > 0, `${done && done.bytes} bytes`)

    // The source must be byte-identical: the export works on a copy.
    suite.ok('the source PDF is untouched', digest(source) === before)

    // The comment must survive into the PDF annotation, not just the highlight.
    const written = readAnnotations(annotated)
    suite.ok('the output has two highlight annotations', written.length === 2, JSON.stringify(written))
    suite.ok('annotations are highlights', written.every(item => item.kind === 'Highlight'), written.map(item => item.kind).join(','))
    const withComment = written.find(item => item.page === 1)
    suite.ok('the comment round-trips', withComment !== undefined && withComment.content === '写回验证：这是批注正文。', String(withComment && withComment.content))

    // Nested destination directory is created on demand, and no temporary sibling
    // (`.<name>.<pid>.tmp`) survives the atomic rename.
    const nested = join(workDir, 'deep', 'dir', 'out.pdf')
    const nestedResult = await exportAnnotations(['--source', source, '--annotations', payload, '--out', nested])
    suite.ok('creates a missing destination directory', nestedResult.events.some(event => event.event === 'done') && existsSync(nested))
    const leftovers = readdirSync(workDir).filter(name => name.includes('.tmp'))
    suite.ok('leaves no temporary files behind', leftovers.length === 0, leftovers.join(', ') || 'clean')

    // A missing source is a clean error event with a non-zero exit, not a traceback.
    const missing = await exportAnnotations([
      '--source', join(workDir, 'does-not-exist.pdf'),
      '--annotations', payload,
      '--out', join(workDir, 'never.pdf'),
    ])
    suite.ok('a missing source fails with an error event', missing.code !== 0 && missing.events.some(event => event.event === 'error'), missing.events.map(event => event.event).join(','))
    suite.ok('a missing source writes nothing', !existsSync(join(workDir, 'never.pdf')))
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
