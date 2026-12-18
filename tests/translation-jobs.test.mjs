/**
 * Translation job scheduling: the visible page window must never wait behind a
 * whole-book translation.
 *
 * These tests pin the behaviour that was missing when bilingual mode "never
 * showed" on long documents:
 *   - a window request is served immediately even while a whole-book job runs
 *     (the whole-book job is parked and resumed afterwards);
 *   - a newer window supersedes an older window job;
 *   - a whole-book job is chunked by pages, so it yields between chunks;
 *   - stopping a document stops a parked whole-book job too;
 *   - `statusOf` says which kind of job is in the foreground.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

/** A fake LLM that takes `delayMs` per batch and honours `request.signal`. */
function makeSlowLlm(delayMs) {
  const calls = []
  const llm = {
    stream: async function* (request) {
      const prompt = request.messages[0].content[0].text
      const start = prompt.indexOf('[')
      const payload = JSON.parse(prompt.slice(start, prompt.lastIndexOf(']') + 1))
      const record = { at: Date.now(), ids: payload.map(block => block.id), aborted: false }
      calls.push(record)
      const signal = request.signal
      try {
        await new Promise((resolve, reject) => {
          const abort = () => {
            const error = Object.assign(new Error('aborted'), { name: 'AbortError' })
            reject(error)
          }
          const timer = setTimeout(resolve, delayMs)
          if (signal) {
            if (signal.aborted) { clearTimeout(timer); abort(); return }
            signal.addEventListener('abort', () => { clearTimeout(timer); abort() }, { once: true })
          }
        })
      } catch (error) {
        record.aborted = true
        throw error
      }
      if (signal && signal.aborted) { record.aborted = true; throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }
      yield { type: 'text-delta', text: JSON.stringify(payload.map(block => ({ id: block.id, zh: '译:' + block.text }))) }
    },
  }
  return { llm, calls }
}

/** Blocks for pages 1..count, three per page. */
function makeBlocks(count) {
  const blocks = []
  for (let page = 1; page <= count; page += 1) {
    for (let index = 0; index < 3; index += 1) {
      blocks.push({
        id: `p${String(page).padStart(4, '0')}b${index}`,
        page,
        text: `Page ${page} block ${index} shall be processed in order.`,
        kind: 'para',
      })
    }
  }
  return blocks
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function runTranslationJobs(suite) {
  const { TranslateService, chunkBlocksByPage } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'translate.js')).href)

  suite.group('whole-book jobs are chunked')
  const sample = makeBlocks(10)
  const chunks = chunkBlocksByPage(sample)
  suite.ok('every block is in exactly one chunk', chunks.flat().length === sample.length && new Set(chunks.flat().map(block => block.id)).size === sample.length)
  suite.ok('a chunk spans at most three pages', chunks.every(chunk => new Set(chunk.map(block => block.page)).size <= 3), chunks.map(chunk => new Set(chunk.map(block => block.page)).size).join(','))
  suite.ok('chunks keep page order', chunks.every((chunk, index) => index === 0 || chunk[0].page > chunks[index - 1][chunks[index - 1].length - 1].page))
  suite.ok('the number of chunks is ceil(pages / 3)', chunks.length === 4, String(chunks.length))
  suite.ok('small inputs are one chunk', chunkBlocksByPage(makeBlocks(1)).length === 1 && chunkBlocksByPage([]).length === 0)
  const many = Array.from({ length: 250 }, (_, index) => ({ id: `b${index}`, page: Math.floor(index / 20) + 1, text: 'x' }))
  suite.ok('a chunk never exceeds 90 blocks', chunkBlocksByPage(many).every(chunk => chunk.length <= 90), chunkBlocksByPage(many).map(chunk => chunk.length).join(','))

  const work = mkdtempSync(join(tmpdir(), 'pr-jobs-'))
  try {
    // Each group gets its own translation-memory root: a shared one would serve
    // the same block texts from memory and hide the model calls under test.
    const makeService = (delayMs, group) => {
      const fake = makeSlowLlm(delayMs)
      const service = new TranslateService({ get: name => (name === 'llm' ? fake.llm : undefined) }, { translateModel: { provider: 'p', model: 'm' }, tmRoot: join(work, 'tm-' + group) })
      return { service, calls: fake.calls }
    }
    const cachedIds = async (service, cacheDir) => {
      const store = await service.store(cacheDir, 'zh')
      return new Set([...store.entries.values()].map(entry => entry.id))
    }

    suite.group('window job basics')
    {
      const { service, calls } = makeService(5, 'basic')
      const cacheDir = join(work, 'doc-basic')
      const blocks = makeBlocks(2)
      const job = await service.startJob({ cacheDir, lang: 'zh', blocks, mode: 'window' })
      suite.ok('a window job is reported as a window job', job.mode === 'window' && service.statusOf(cacheDir, 'zh').mode === 'window')
      await job.finished
      suite.ok('a window job finishes and caches its blocks', job.state === 'done' && job.done === blocks.length && job.failed === 0, JSON.stringify({ state: job.state, done: job.done, total: job.total }))
      suite.ok('the window blocks are in the document cache', (await cachedIds(service, cacheDir)).size === blocks.length)
      suite.ok('the model was called once', calls.length === 1, `${calls.length} call(s)`)
      const again = await service.startJob({ cacheDir, lang: 'zh', blocks, mode: 'window' })
      await again.finished
      suite.ok('a repeated window is served from the cache without new calls', again.state === 'done' && calls.length === 1, `${calls.length} call(s)`)
    }

    suite.group('a window is served while a whole-book job runs')
    {
      const { service, calls } = makeService(120, 'full')
      const cacheDir = join(work, 'doc-full')
      const full = makeBlocks(30)
      const fullJob = await service.startJob({ cacheDir, lang: 'zh', blocks: full, mode: 'full' })
      suite.ok('the whole-book job starts as the foreground job', fullJob.mode === 'full' && service.statusOf(cacheDir, 'zh').mode === 'full' && service.statusOf(cacheDir, 'zh').total === full.length)
      await sleep(150) // first chunk done or in flight
      const windowBlocks = full.filter(block => block.page >= 25 && block.page <= 27)
      const startedAt = Date.now()
      const windowJob = await service.startJob({ cacheDir, lang: 'zh', blocks: windowBlocks, mode: 'window' })
      suite.ok('the window request takes the foreground slot', windowJob.mode === 'window' && windowJob !== fullJob && service.statusOf(cacheDir, 'zh').mode === 'window' && service.statusOf(cacheDir, 'zh').total === windowBlocks.length, JSON.stringify(service.statusOf(cacheDir, 'zh')))
      await windowJob.finished
      const windowMs = Date.now() - startedAt
      suite.ok('the window finishes quickly while the book is far from that page', windowJob.state === 'done' && windowJob.done === windowBlocks.length && windowMs < 1500, `${windowMs}ms, state ${windowJob.state}, done ${windowJob.done}/${windowJob.total}`)
      suite.ok('the whole-book job is still running (it was parked, not finished or lost)', fullJob.state === 'running' && fullJob.done < full.length, JSON.stringify({ state: fullJob.state, done: fullJob.done, total: fullJob.total }))
      suite.ok('the model was asked for the visible window', calls.some(call => call.ids.includes('p0025b0') && !call.aborted), calls.length + ' call(s)')
      suite.ok('after the window finishes the whole-book job is the foreground job again', service.statusOf(cacheDir, 'zh').mode === 'full' && service.statusOf(cacheDir, 'zh').state === 'running', JSON.stringify(service.statusOf(cacheDir, 'zh')))
      await fullJob.finished
      suite.ok('the whole-book job resumes and finishes', fullJob.state === 'done' && fullJob.done === full.length && fullJob.failed === 0, JSON.stringify({ state: fullJob.state, done: fullJob.done, total: fullJob.total, failed: fullJob.failed }))
      suite.ok('the whole-book job completed every block', (await cachedIds(service, cacheDir)).size === full.length)
      const callsAfter = calls.length
      suite.ok('the parked window work was not paid for twice as the whole book', callsAfter <= 12, `${callsAfter} call(s) for 30 pages + one window`)
      await sleep(20)
      suite.ok('the finished whole-book job is no longer tracked as background', service.backgroundJobs.size === 0)
    }

    suite.group('a newer window supersedes an older window')
    {
      const { service, calls } = makeService(180, 'supersede')
      const cacheDir = join(work, 'doc-supersede')
      const all = makeBlocks(24)
      const firstBlocks = all.filter(block => block.page <= 2)
      const secondBlocks = all.filter(block => block.page >= 21 && block.page <= 23)
      const first = await service.startJob({ cacheDir, lang: 'zh', blocks: firstBlocks, mode: 'window' })
      await sleep(30)
      const second = await service.startJob({ cacheDir, lang: 'zh', blocks: secondBlocks, mode: 'window' })
      suite.ok('the second window replaces the first in the slot', second !== first && service.statusOf(cacheDir, 'zh').total === secondBlocks.length && service.statusOf(cacheDir, 'zh').mode === 'window')
      await second.finished
      await first.finished
      suite.ok('the newer window completes', second.state === 'done' && second.done === secondBlocks.length, JSON.stringify({ state: second.state, done: second.done }))
      suite.ok('the older window is marked aborted', first.state === 'aborted', String(first.state))
      suite.ok('the newer window was translated (and the aborted call was cancelled)', calls.some(call => call.ids.includes('p0021b0') && !call.aborted) && calls.some(call => call.aborted), calls.map(call => `${call.ids[0]}${call.aborted ? ':aborted' : ''}`).join(' '))
      const cached = await cachedIds(service, cacheDir)
      suite.ok('the newer window is cached', secondBlocks.every(block => cached.has(block.id)))
      suite.ok('the foreground job stays the newer window after it finishes', service.statusOf(cacheDir, 'zh').state === 'done' && service.statusOf(cacheDir, 'zh').total === secondBlocks.length)
    }

    suite.group('a whole-book job started while a window runs waits its turn')
    {
      const { service, calls } = makeService(90, 'order')
      const cacheDir = join(work, 'doc-order')
      const all = makeBlocks(12)
      const windowBlocks = all.filter(block => block.page <= 2)
      const windowJob = await service.startJob({ cacheDir, lang: 'zh', blocks: windowBlocks, mode: 'window' })
      const fullJob = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      suite.ok('the window keeps the foreground slot', service.statusOf(cacheDir, 'zh').mode === 'window' && service.statusOf(cacheDir, 'zh').total === windowBlocks.length && fullJob.paused === true, JSON.stringify(service.statusOf(cacheDir, 'zh')))
      await windowJob.finished
      suite.ok('the window finishes first', windowJob.state === 'done')
      suite.ok('the whole-book job becomes foreground and runs', service.statusOf(cacheDir, 'zh').mode === 'full' && fullJob.state === 'running', JSON.stringify({ mode: service.statusOf(cacheDir, 'zh').mode, state: fullJob.state }))
      await fullJob.finished
      suite.ok('the whole-book job completes afterwards', fullJob.state === 'done' && fullJob.done === all.length, JSON.stringify({ state: fullJob.state, done: fullJob.done }))
      suite.ok('the window blocks were not requested twice', calls.filter(call => call.ids.includes('p0001b0')).length === 1, `${calls.length} call(s) total`)
    }

    suite.group('stopping a document while a whole-book job is parked')
    {
      const { service } = makeService(100, 'stop')
      const cacheDir = join(work, 'doc-stop')
      const all = makeBlocks(30)
      const fullJob = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      await sleep(40)
      const windowJob = await service.startJob({ cacheDir, lang: 'zh', blocks: all.filter(block => block.page === 30), mode: 'window' })
      const stopped = service.stop(cacheDir, 'zh')
      await windowJob.finished
      await fullJob.finished
      suite.ok('stop reports that it stopped something', stopped === true)
      suite.ok('the foreground window job ends aborted', windowJob.state === 'aborted', String(windowJob.state))
      suite.ok('the parked whole-book job is stopped too', fullJob.state === 'aborted' && service.backgroundJobs.size === 0, JSON.stringify({ state: fullJob.state, backgrounds: service.backgroundJobs.size }))
      suite.ok('no job remains running', service.statusOf(cacheDir, 'zh').state === 'aborted', JSON.stringify(service.statusOf(cacheDir, 'zh')))
      suite.ok('stopping again is a no-op', service.stop(cacheDir, 'zh') === false)
    }
    suite.group('an explicit retry is not swallowed by a running window job')
    {
      const { service, calls } = makeService(180, 'retry')
      const cacheDir = join(work, 'doc-retry')
      const all = makeBlocks(2)
      const target = all[0]
      const first = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'window' })
      await sleep(30)
      // What the term-miss retry route does: forget the row(s), then startJob.
      const removed = await service.invalidate(cacheDir, 'zh', [target])
      const retry = await service.startJob({ cacheDir, lang: 'zh', blocks: [target], mode: 'window', retry: true })
      suite.ok('the retry is not answered by reusing the covering job', retry !== first && retry.state === 'running', `same=${retry === first}`)
      suite.ok('the invalidation bumped the translation-memory epoch', (service.tmEpoch.get('zh') || 0) === 1)
      await first.finished
      await retry.finished
      suite.ok('the superseded job reports aborted', first.state === 'aborted', String(first.state))
      suite.ok('the retry job runs and completes', retry.state === 'done' && retry.done === 1 && retry.failed === 0, JSON.stringify({ state: retry.state, done: retry.done, failed: retry.failed, removed }))
      suite.ok('the model was asked again for the retried block', calls.some(call => !call.aborted && call.ids.includes(target.id) && call.ids.length === 1), calls.map(call => `${call.ids.length}${call.aborted ? 'x' : ''}`).join(','))
      const store = await service.store(cacheDir, 'zh')
      const entry = [...store.entries.values()].find(row => row.id === target.id)
      suite.ok('the cache holds the retried translation', entry !== undefined && entry.text === '译:' + target.text, JSON.stringify(entry && entry.text))
      // A normal (non-retry) request still joins a covering window job.
      const joinedBase = await service.startJob({ cacheDir, lang: 'zh', blocks: all.slice(1, 3), mode: 'window' })
      const joined = await service.startJob({ cacheDir, lang: 'zh', blocks: [all[1]], mode: 'window' })
      suite.ok('a plain window request still reuses the running covering job', joined === joinedBase)
      await joinedBase.finished
    }

    suite.group('a second whole-book request reuses the parked job')
    {
      const { service, calls } = makeService(80, 'refull')
      const cacheDir = join(work, 'doc-refull')
      const all = makeBlocks(12)
      const fullJob = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      await sleep(30)
      const windowBlocks = all.filter(block => block.page >= 11 && block.page <= 12)
      const windowJob = await service.startJob({ cacheDir, lang: 'zh', blocks: windowBlocks, mode: 'window' })
      suite.ok('the whole-book job is parked behind the window', fullJob.paused === true && fullJob.state === 'running' && service.statusOf(cacheDir, 'zh').mode === 'window')
      const again = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      suite.ok('a new whole-book request returns the parked job instead of replacing it', again === fullJob, `same=${again === fullJob}, background=${service.backgroundJobs.size}`)
      suite.ok('only one whole-book job is tracked', service.backgroundJobs.size === 1 && service.backgroundJobs.get(`${cacheDir}|zh`) === fullJob)
      await windowJob.finished
      suite.ok('the window finishes first', windowJob.state === 'done' && windowJob.done === windowBlocks.length)
      suite.ok('the parked job is still the one resumed after the window', service.statusOf(cacheDir, 'zh').mode === 'full' && service.statusOf(cacheDir, 'zh').state === 'running')
      await fullJob.finished
      suite.ok('the original whole-book job resumes and completes', fullJob.state === 'done' && fullJob.done === all.length, JSON.stringify({ state: fullJob.state, done: fullJob.done, total: fullJob.total }))
      suite.ok('no job is left running in the background', service.backgroundJobs.size === 0)
      suite.ok('the window work was still requested', calls.some(call => call.ids.includes('p0011b0') && !call.aborted), `${calls.length} call(s)`)
      // A finished full job can be started again later (it is no longer tracked).
      const later = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      await later.finished
      suite.ok('a finished whole-book job does not block a later one', later !== fullJob && later.state === 'done' && later.done === all.length)
    }

    suite.group('a window that cannot be created hands the slot back')
    {
      const { service } = makeService(60, 'throw')
      const cacheDir = join(work, 'doc-throw')
      const all = makeBlocks(6)
      const fullJob = await service.startJob({ cacheDir, lang: 'zh', blocks: all, mode: 'full' })
      await sleep(20)
      const saved = service.config
      service.config = { ...saved, translateModel: undefined }
      let failure
      try {
        await service.startJob({ cacheDir, lang: 'zh', blocks: all.filter(block => block.page === 6), mode: 'window' })
      } catch (error) {
        failure = error
      }
      service.config = saved
      suite.ok('the window request fails with a clear error', failure !== undefined && /no translation model/i.test(String(failure.message || failure)), String(failure && failure.message))
      suite.ok('the whole-book job is unparked and still owns the slot', fullJob.paused === false && fullJob.state === 'running' && service.statusOf(cacheDir, 'zh').mode === 'full' && service.statusOf(cacheDir, 'zh').state === 'running', JSON.stringify({ paused: fullJob.paused, state: fullJob.state, fg: service.statusOf(cacheDir, 'zh').mode }))
      await fullJob.finished
      suite.ok('the whole-book job completes instead of hanging', fullJob.state === 'done' && fullJob.done === all.length, JSON.stringify({ state: fullJob.state, done: fullJob.done }))
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
