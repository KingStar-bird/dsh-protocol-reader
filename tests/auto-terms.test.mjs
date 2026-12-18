/**
 * Tests for auto-extracted term candidates (P1-10).
 *
 * The KB builder now finds terms the document defines in its prose
 * (`terms-auto.tsv`: definition sentences and expanded acronyms). They are
 * candidates only: nothing applies to translation until reviewed. These tests pin:
 *   1. the tool surface exposes `seed-auto` and renders the added candidates;
 *   2. on the live Host the KB's candidates seed the term base (source auto),
 *      a removed candidate can be re-added, and a second seed adds nothing.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { call, hostAlive, ROOT } from './harness.mjs'

/** Wait for the fixture KB to be rebuilt with the auto-term artifact. */
async function waitForRebuild(address, beforeBuiltAt, deadlineMs = 60000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const status = await call('GET', '/api/kb/status', { address })
    const json = status.json || {}
    if (json.status === 'ready' && json.stats && json.stats.termCandidates > 0 && (beforeBuiltAt === undefined || json.builtAt !== beforeBuiltAt)) {
      return json
    }
    await new Promise(resolve => setTimeout(resolve, 700))
  }
  return undefined
}

export async function runAutoTerms(suite) {
  suite.group('auto term candidates')
  const { createToolDefinitions } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'tools.js')).href)

  const fake = {
    open: async () => ({ ok: true, doc: { cache: 'C:/tmp', fileName: 'x.pdf', pages: 1 } }),
    terms: {
      stats: async () => ({ total: 4, confirmed: 1, candidates: 3, pending: 3, active: 1 }),
      mergeAutoCandidates: async () => ({
        added: 2,
        entries: [
          { en: 'Requester', zh: '', status: 'candidate', source: 'auto', page: 4 },
          { en: 'Completion', zh: '', status: 'candidate', source: 'auto', page: 4 },
        ],
      }),
    },
  }
  const termsTool = createToolDefinitions(fake, {}).find(definition => definition.name === 'protocol_terms')
  suite.ok('protocol_terms exposes op seed-auto', termsTool.parameters.properties.op.enum.includes('seed-auto'), termsTool.parameters.properties.op.enum.join(','))
  const result = await termsTool.execute({ op: 'seed-auto', path: 'C:/specs/x.pdf' })
  suite.ok('seed-auto reports how many candidates were added', /added 2 auto-extracted/.test(result.summary), result.summary)
  suite.ok('seed-auto lists the waiting candidates', result.lines.some(line => line.includes('Requester')), result.lines.join(' | '))
  suite.ok('seed-auto mentions the page', result.lines.some(line => line.includes('p.4')), result.lines.join(' | '))

  if (!(await hostAlive())) {
    suite.ok('live auto terms', true, 'host not running, skipped')
    return
  }
  suite.group('auto terms on the live Host')
  const address = 'dsh-resource://file/absolute/' + join(ROOT, 'samples', 'test-protocol.pdf').replace(/\\/g, '/')
  // The model and KB may be from an older build; make sure both are current.
  let doc = await call('GET', '/api/doc', { address })
  const deadline = Date.now() + 45000
  while (!(doc.json && doc.json.status === 'ready') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 800))
    doc = await call('GET', '/api/doc', { address })
  }
  suite.ok('the fixture document is ready', doc.json && doc.json.ok === true, JSON.stringify(doc.json).slice(0, 100))
  const before = await call('GET', '/api/kb/status', { address })
  const beforeBuiltAt = before.json && before.json.builtAt
  const started = await call('POST', '/api/kb/build', {}, { address, force: true })
  suite.ok('the fixture KB rebuilds', started.json && started.json.ok === true)
  const status = await waitForRebuild(address, beforeBuiltAt)
  suite.ok('the KB now exposes term candidates', status !== undefined && status.stats && status.stats.termCandidates >= 2, JSON.stringify(status && status.stats))
  if (status === undefined) return

  // Seed once if the term file predates the auto-term artifact.
  let terms = await call('GET', '/api/terms', { address })
  let entries = (terms.json && terms.json.entries) || []
  if (!entries.some(entry => entry.en === 'Requester')) {
    const seeded = await call('POST', '/api/terms', {}, { address, action: 'seed-auto' })
    suite.ok('seed-auto merges the candidates', seeded.json && seeded.json.ok === true && seeded.json.added >= 2, JSON.stringify(seeded.json && { added: seeded.json.added }).slice(0, 80))
    entries = (seeded.json && seeded.json.entries) || []
  } else {
    suite.ok('seed-auto merges the candidates', true, 'already seeded')
  }
  const requester = entries.find(entry => entry.en === 'Requester')
  suite.ok('a prose-defined term is in the term base', requester !== undefined, JSON.stringify(entries.map(entry => entry.en).slice(0, 12)))
  suite.ok('it arrives as a candidate, not confirmed', requester !== undefined && requester.status === 'candidate' && String(requester.zh || '') === '', JSON.stringify(requester))
  suite.ok('its source is auto', requester !== undefined && requester.source === 'auto', String(requester && requester.source))
  suite.ok('it carries the page it was defined on', requester !== undefined && requester.page === 4, String(requester && requester.page))

  // A second seed is a no-op (no duplicate rows).
  const again = await call('POST', '/api/terms', {}, { address, action: 'seed-auto' })
  suite.ok('seeding again adds nothing', again.json && again.json.ok === true && again.json.added === 0, JSON.stringify({ added: again.json && again.json.added }))

  // Remove it, then seed again: the candidate comes back, without touching others.
  const removed = await call('POST', '/api/terms', {}, { address, action: 'remove', en: 'Requester' })
  suite.ok('the candidate can be removed', removed.json && removed.json.ok === true && !(removed.json.entries || []).some(entry => entry.en === 'Requester'))
  const readded = await call('POST', '/api/terms', {}, { address, action: 'seed-auto' })
  suite.ok('a removed candidate is re-added by seed-auto', readded.json && readded.json.ok === true && readded.json.added === 1 && (readded.json.entries || []).some(entry => entry.en === 'Requester'), JSON.stringify({ added: readded.json && readded.json.added }))
  suite.ok('re-adding keeps it a candidate', (readded.json.entries || []).find(entry => entry.en === 'Requester').status === 'candidate')
}
