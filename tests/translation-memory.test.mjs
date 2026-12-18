/**
 * Tests for the cross-document translation memory (P1-8).
 *
 * The memory is keyed by source text + language + model (not by the term base),
 * which is what makes it reusable across documents. The risk that comes with that
 * is serving a translation produced under an *old* term base, so these tests pin:
 *   - a second document is served from memory without calling the model;
 *   - a memory row whose Chinese contradicts a confirmed term is NOT reused;
 *   - a memory row that satisfies the current terms IS reused;
 *   - a forced re-translation (term miss) forgets the memory row too;
 *   - whitespace differences still hit, case differences do not.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

/** A fake LLM that answers batch JSON and plain-text selection requests. */
function makeLlm() {
  const calls = []
  const llm = {
    stream: async function* (request) {
      calls.push(request)
      const prompt = request.messages[0].content[0].text
      if (prompt.includes('Return strict JSON array only')) {
        const start = prompt.indexOf('[')
        const payload = JSON.parse(prompt.slice(start, prompt.lastIndexOf(']') + 1))
        yield { type: 'text-delta', text: JSON.stringify(payload.map(block => ({ id: block.id, zh: '译:' + block.text }))) }
        return
      }
      yield { type: 'text-delta', text: '选译:' + prompt.split('Translate to Simplified Chinese:\n\n')[1] }
    },
  }
  return { llm, calls }
}

export async function runTranslationMemory(suite) {
  suite.group('translation memory keys')
  const { TranslateService, tmKey, normalizeForTm } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'translate.js')).href)

  suite.ok('whitespace is collapsed', normalizeForTm('  Queue Pair\t\nstate   transitions ') === 'Queue Pair state transitions', normalizeForTm('  Queue Pair\t\nstate   transitions '))
  suite.ok('case is preserved', normalizeForTm('Queue Pair') !== normalizeForTm('queue pair'))
  suite.ok('the same text gives the same key', tmKey('A b', 'zh', 'p/m') === tmKey('A   b', 'zh', 'p/m'))
  suite.ok('a different model gives a different key', tmKey('A b', 'zh', 'p/m') !== tmKey('A b', 'zh', 'p/n'))
  suite.ok('a different language gives a different key', tmKey('A b', 'zh', 'p/m') !== tmKey('A b', 'ja', 'p/m'))
  suite.ok('case matters for the key', tmKey('A b', 'zh', 'p/m') !== tmKey('a b', 'zh', 'p/m'))

  const work = mkdtempSync(join(tmpdir(), 'pr-tm-'))
  try {
    const tmRoot = join(work, 'tm')
    const { llm, calls } = makeLlm()
    const ctx = { get: (name) => (name === 'llm' ? llm : undefined) }
    const config = { translateModel: { provider: 'p', model: 'm' }, tmRoot }
    const service = new TranslateService(ctx, config)
    const model = { provider: 'p', model: 'm' }
    const blocks = [
      { id: 'p0001b000', text: 'Queue Pair   state transitions' },
      { id: 'p0001b001', text: 'The responder shall process requests in order.' },
    ]

    suite.group('translation memory reuse')
    const first = await service.ensure({ cacheDir: join(work, 'docA'), lang: 'zh', blocks, model })
    suite.ok('the first document is translated by the model', calls.length === 1 && first.failed.length === 0, `${calls.length} call(s)`)
    suite.ok('nothing was reused on the first run', (first.reused || 0) === 0, String(first.reused))
    suite.ok('both blocks got a translation', first.translations.p0001b000 !== undefined && first.translations.p0001b001 !== undefined)

    // A second document with the same blocks, no shared cache directory.
    const second = await service.ensure({ cacheDir: join(work, 'docB'), lang: 'zh', blocks, model })
    suite.ok('the second document does not call the model', calls.length === 1, `${calls.length} call(s)`)
    suite.ok('both blocks come from memory', second.reused === 2, String(second.reused))
    suite.ok('the memory answers with the first translation', second.translations.p0001b000 === first.translations.p0001b000 && second.translations.p0001b001 === first.translations.p0001b001)

    // Whitespace differences hit the same memory row.
    const spaced = await service.ensure({ cacheDir: join(work, 'docC'), lang: 'zh', model, blocks: [{ id: 'x', text: 'Queue Pair state transitions' }] })
    suite.ok('whitespace differences still hit the memory', spaced.reused === 1 && calls.length === 1, `reused ${spaced.reused}, ${calls.length} call(s)`)

    // The memory file is a plain JSONL next to the root (readable by the agent).
    const tmText = readFileSync(join(tmRoot, 'zh.jsonl'), 'utf8')
    suite.ok('the memory file is appended once per new row', tmText.split('\n').filter(line => line.trim() !== '').length === 2, `${tmText.split('\n').filter(Boolean).length} line(s)`)

    suite.group('translation memory respects the term base')
    // A confirmed term that the old memory row does not use: the row must not be
    // served; the model has to re-translate it under the current terms.
    const termBase = [{ en: 'Queue Pair', zh: '队列对' }]
    service.terms = {
      activeGlossary: async () => termBase,
      fingerprint: async () => 'fp-terms',
      lookup: async () => ({}),
    }
    const gated = await service.ensure({ cacheDir: join(work, 'docD'), lang: 'zh', model, blocks: [blocks[0]] })
    suite.ok('a memory row contradicting a term is not reused', calls.length === 2, `${calls.length} call(s)`)
    suite.ok('the model translated it instead', gated.reused === 0 && gated.translations.p0001b000 !== undefined, JSON.stringify({ reused: gated.reused }))
    suite.ok('the model received the term in its prompt', calls[calls.length - 1].system.includes('Queue Pair') && calls[calls.length - 1].system.includes('队列对'), String(calls[calls.length - 1].system).slice(-80))

    // Make the memory row satisfy the term base: now it should be reused.
    await service.tmForget('zh', 'p/m', [blocks[0].text])
    await service.tmRemember('zh', 'p/m', [{ text: blocks[0].text, translation: '队列对的状态转换' }])
    const before = calls.length
    const reused = await service.ensure({ cacheDir: join(work, 'docE'), lang: 'zh', model, blocks: [blocks[0]] })
    suite.ok('a memory row satisfying the terms is reused', calls.length === before && reused.reused === 1, `reused ${reused.reused}, ${calls.length - before} new call(s)`)
    suite.ok('the reused text is the term-consistent one', reused.translations.p0001b000 === '队列对的状态转换', String(reused.translations.p0001b000))

    suite.group('translation memory invalidation')
    // `invalidate` (used by the "retranslate term misses" action) forgets both the
    // document cache row and the memory row, so the next run really calls the model.
    const cacheF = join(work, 'docF')
    const before2 = calls.length
    await service.ensure({ cacheDir: cacheF, lang: 'zh', model, blocks: [blocks[0]] })
    const invalidated = await service.invalidate(cacheF, 'zh', [blocks[0]])
    suite.ok('invalidate removes the document cache row', invalidated === 1, String(invalidated))
    const after = await service.ensure({ cacheDir: cacheF, lang: 'zh', model, blocks: [blocks[0]] })
    suite.ok('the memory row was forgotten too', calls.length === before2 + 1, `${calls.length - before2} new call(s) after invalidate`)
    suite.ok('the block was translated again', after.reused === 0 && after.translations.p0001b000 !== undefined)

    suite.group('selection translate uses the memory')
    const t1 = await service.translateText('The responder shall drop the packet.', 'zh')
    const callsAfter = calls.length
    const t2 = await service.translateText('The   responder shall drop the packet.', 'zh')
    suite.ok('a repeated selection is served from memory', t2.cached === true && calls.length === callsAfter, JSON.stringify({ cached: t2.cached, calls: calls.length - callsAfter }))
    suite.ok('the memory returns the same wording', t1.text === t2.text && t1.text.startsWith('选译:'), String(t2.text).slice(0, 40))

    suite.group('fuzzy translation memory (P2-12)')
    const { fuzzyTokens, fuzzyGuard, fuzzySimilarity, TM_FUZZY_SAFE_WORDS, TM_FUZZY_EQUIVALENT } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'translate.js')).href)
    const sim = (a, b) => fuzzySimilarity(fuzzyTokens(a), fuzzyTokens(b))
    const guard = (a, b) => fuzzyGuard(fuzzyTokens(a), fuzzyTokens(b))
    suite.ok('only articles are interchangeable', TM_FUZZY_SAFE_WORDS.size === 3 && [...TM_FUZZY_SAFE_WORDS].every(word => ['a', 'an', 'the'].includes(word)) && TM_FUZZY_EQUIVALENT.size === 3, [...TM_FUZZY_SAFE_WORDS].join(','))
    suite.ok('article swap is similar enough for reuse', sim('The responder shall drop the packet.', 'A responder shall drop a packet.') >= 0.75 && guard('The responder shall drop the packet.', 'A responder shall drop a packet.'), sim('The responder shall drop the packet.', 'A responder shall drop a packet.').toFixed(3))
    suite.ok('"a" and "an" in the same slot are equivalent', guard('Send a packet now.', 'Send an packet now.'))
    suite.ok('relative pronouns are content words: that vs which is not reused', !guard('The packet that arrives is dropped.', 'The packet which arrives is dropped.'))
    suite.ok('a demonstrative "that" is not swapped for "the"', !guard('Set that timer to the default.', 'Set the timer to the default.'), sim('Set that timer to the default.', 'Set the timer to the default.').toFixed(3))
    suite.ok('inserting an article is not reused', !guard('Responder shall drop the packet.', 'The responder shall drop the packet.'))
    suite.ok('an inserted "not" is never reused', !guard('The responder shall drop the packet.', 'The responder shall not drop the packet.'))
    suite.ok('a plural change is never reused', !guard('The responder shall drop the packet.', 'The responder shall drop the packets.'))
    suite.ok('a swapped actor is never reused', !guard('The responder shall drop the packet.', 'The requester shall drop the packet.'))
    suite.ok('a changed condition word is never reused', !guard('The responder shall drop the packet if the header is invalid.', 'The responder shall drop the packet when the header is invalid.'))
    suite.ok('a changed verb is never reused', !guard('The responder shall drop the packet.', 'The responder shall forward the packet.'))
    suite.ok('reordered content words are never reused', !guard('The responder shall drop the packet.', 'The packet shall drop the responder.'))
    // Operators, signs and units are tokens now: dropping them made these pairs
    // identical to the old tokenizer, so a translation of "< 5" could be reused
    // for "> 5" (Dice 1.0, guard passed).
    suite.ok('tokens keep comparators and signs', fuzzyTokens('the value shall be < 5.').includes('<') && fuzzyTokens('the value shall be -1.').includes('-') && fuzzyTokens('the length shall be 10%.').includes('%'), fuzzyTokens('the value shall be < 5.').join(' '))
    suite.ok('a comparator change (< vs >) is never reused', !guard('The value shall be < 5.', 'The value shall be > 5.'))
    suite.ok('a comparator change (<= vs >=) is never reused', !guard('The value shall be <= 5.', 'The value shall be >= 5.'))
    suite.ok('a sign change (-1 vs +1) is never reused', !guard('The value shall be -1.', 'The value shall be +1.'))
    suite.ok('a unit change (10 vs 10%) is never reused', !guard('The length shall be 10.', 'The length shall be 10%.'))
    suite.ok('an operator change (* vs +) is never reused', !guard('The value shall be x * 2.', 'The value shall be x + 2.'))
    suite.ok('decimals and identifiers stay single tokens', fuzzyTokens('Section 9.6.1.5, C9-26 and P_Key: 1.5').join('|') === 'section|9.6.1.5|c9-26|and|p_key|1.5', fuzzyTokens('Section 9.6.1.5, C9-26 and P_Key: 1.5').join('|'))
    suite.ok('identical text passes trivially', sim('A packet is dropped.', 'A packet is dropped.') === 1 && guard('A packet is dropped.', 'A packet is dropped.'))
    suite.ok('short fragments are not fuzzy-matched', fuzzyTokens('send ACKs').length < 3)

    const tmRoot2 = join(work, 'tm-fuzzy')
    const fake2 = makeLlm()
    const ctx2 = { get: (name) => (name === 'llm' ? fake2.llm : undefined) }
    const fuzzyService = new TranslateService(ctx2, { translateModel: { provider: 'p', model: 'm' }, tmRoot: tmRoot2 })
    const model2 = { provider: 'p', model: 'm' }
    const baseText = 'The responder shall drop the packet.'
    const firstFuzzy = await fuzzyService.ensure({ cacheDir: join(work, 'fa'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: baseText }] })
    suite.ok('the memory now records the source text', JSON.parse(readFileSync(join(tmRoot2, 'zh.jsonl'), 'utf8').trim().split('\n')[0]).source === baseText)
    const callsAfterBase = fake2.calls.length
    suite.ok('the base sentence was translated by the model', callsAfterBase === 1 && firstFuzzy.fuzzy === 0, `${callsAfterBase} call(s)`)

    // Articles changed: safe difference, reused without a model call.
    const variant = 'A responder shall drop a packet.'
    const secondFuzzy = await fuzzyService.ensure({ cacheDir: join(work, 'fb'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: variant }] })
    suite.ok('a safe-wording variant reuses the translation', secondFuzzy.translations.b1 === firstFuzzy.translations.b1 && fake2.calls.length === callsAfterBase, `translation ${JSON.stringify(secondFuzzy.translations.b1)}`)
    suite.ok('the reuse is reported as fuzzy', secondFuzzy.reused === 1 && secondFuzzy.fuzzy === 1, JSON.stringify({ reused: secondFuzzy.reused, fuzzy: secondFuzzy.fuzzy }))
    const exactAgain = await fuzzyService.ensure({ cacheDir: join(work, 'fc'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: variant }] })
    suite.ok('the fuzzy hit was learned as an exact row', exactAgain.reused === 1 && exactAgain.fuzzy === 0 && fake2.calls.length === callsAfterBase, JSON.stringify({ reused: exactAgain.reused, fuzzy: exactAgain.fuzzy }))

    // Guarded differences must go to the model.
    for (const [label, text] of [
      ['negation', 'The responder shall not drop the packet.'],
      ['plural', 'The responder shall drop the packets.'],
      ['actor', 'The requester shall drop the packet.'],
    ]) {
      const before = fake2.calls.length
      const result = await fuzzyService.ensure({ cacheDir: join(work, `guard-${label}`), lang: 'zh', model: model2, blocks: [{ id: 'b1', text }] })
      suite.ok(`a ${label} change is sent to the model, not reused`, fake2.calls.length === before + 1 && result.fuzzy === 0 && result.translations.b1 === '译:' + text, `${fake2.calls.length - before} call(s), fuzzy ${result.fuzzy}`)
    }

    // Threshold 0 disables fuzzy reuse entirely.
    const strictService = new TranslateService(ctx2, { translateModel: { provider: 'p', model: 'm' }, tmRoot: tmRoot2, tmFuzzyThreshold: 0 })
    const beforeStrict = fake2.calls.length
    const strict = await strictService.ensure({ cacheDir: join(work, 'fd'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: 'A responder shall drop the packet now.' }] })
    suite.ok('threshold 0 turns fuzzy reuse off', strict.fuzzy === 0 && fake2.calls.length === beforeStrict + 1, `${fake2.calls.length - beforeStrict} call(s)`)

    // A different model never fuzzy-matches a row produced by another model.
    const other = await fuzzyService.ensure({ cacheDir: join(work, 'fe'), lang: 'zh', model: { provider: 'p', model: 'other' }, blocks: [{ id: 'b1', text: 'The responder shall drop the packets.' }] })
    suite.ok('a different model does not fuzzy-match', other.fuzzy === 0)

    // The current term base still gates fuzzy hits.
    fuzzyService.terms = {
      activeGlossary: async () => [{ en: 'responder', zh: '应答方' }],
      fingerprint: async () => 'fp-fuzzy',
      lookup: async () => ({}),
    }
    const beforeGated = fake2.calls.length
    const gatedFuzzy = await fuzzyService.ensure({ cacheDir: join(work, 'ff'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: variant }] })
    suite.ok('a fuzzy hit contradicting the term base is rejected', gatedFuzzy.fuzzy === 0 && fake2.calls.length === beforeGated + 1 && gatedFuzzy.translations.b1 === '译:' + variant, `${fake2.calls.length - beforeGated} call(s), ${JSON.stringify(gatedFuzzy.translations.b1)}`)
    fuzzyService.terms = undefined

    // Selection translate uses the fuzzy memory too.
    const beforeSelection = fake2.calls.length
    const selectionFuzzy = await fuzzyService.translateText('A responder shall drop the packet.', 'zh')
    suite.ok('selection translate uses a fuzzy memory hit without calling the model', selectionFuzzy.cached === true && selectionFuzzy.fuzzy === true && fake2.calls.length === beforeSelection, JSON.stringify({ cached: selectionFuzzy.cached, fuzzy: selectionFuzzy.fuzzy, sim: selectionFuzzy.similarity }))
    suite.ok('the fuzzy selection translation is a safe variant wording', ['译:' + baseText, '译:' + variant].includes(selectionFuzzy.text), String(selectionFuzzy.text))

    // tmForget removes the fuzzy index entry as well: a fresh memory with only
    // the base row is fuzzy-reusable until that base row is forgotten.
    const tmRoot3 = join(work, 'tm-forget')
    const fake3 = makeLlm()
    const forgetService = new TranslateService({ get: (name) => (name === 'llm' ? fake3.llm : undefined) }, { translateModel: { provider: 'p', model: 'm' }, tmRoot: tmRoot3 })
    const forgetBase = 'The requester shall process the packet.'
    const forgetVariant = 'A requester shall process a packet.'
    await forgetService.ensure({ cacheDir: join(work, 'ga'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: forgetBase }] })
    const hitBefore = await forgetService.tmFuzzy('zh', 'p/m', forgetVariant)
    suite.ok('the safe variant is fuzzy-matchable before forgetting', hitBefore !== undefined && hitBefore.similarity >= 0.75, JSON.stringify(hitBefore && { similarity: hitBefore.similarity }))
    await forgetService.tmForget('zh', 'p/m', [forgetBase])
    suite.ok('forgetting the base row removes it from the fuzzy index', (await forgetService.tmFuzzy('zh', 'p/m', forgetVariant)) === undefined)
    const beforeForget = fake3.calls.length
    const afterForget = await forgetService.ensure({ cacheDir: join(work, 'gc'), lang: 'zh', model: model2, blocks: [{ id: 'b1', text: forgetVariant }] })
    suite.ok('after forgetting the base row the model is called again', afterForget.fuzzy === 0 && fake3.calls.length === beforeForget + 1, `fuzzy ${afterForget.fuzzy}, ${fake3.calls.length - beforeForget} call(s)`)

    suite.group('selection translation honours the requested language')
    const { languageNameOf, TRANSLATE_LANGUAGE_NAMES } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'translate.js')).href)
    suite.ok('known language codes map to prompt-ready names', languageNameOf('zh') === 'Simplified Chinese' && languageNameOf('ja') === 'Japanese' && languageNameOf('zh-TW') === 'Traditional Chinese', [languageNameOf('zh'), languageNameOf('ja'), languageNameOf('zh-TW')].join(','))
    suite.ok('the mapping covers the supported target languages', ['zh', 'ja', 'ko', 'en'].every(code => typeof TRANSLATE_LANGUAGE_NAMES[code] === 'string'))
    const langFake = makeLlm()
    const langService = new TranslateService({ get: (name) => (name === 'llm' ? langFake.llm : undefined) }, { translateModel: { provider: 'p', model: 'm' }, tmRoot: join(work, 'tm-lang') })
    await langService.translateText('The responder shall drop the packet.', 'ja')
    const jaCall = langFake.calls[langFake.calls.length - 1]
    suite.ok('a Japanese selection is prompted in Japanese', jaCall !== undefined && /into Japanese\./.test(jaCall.system) && /Translate to Japanese:/.test(jaCall.messages[0].content[0].text) && !/Simplified Chinese/.test(jaCall.system) && !/Simplified Chinese/.test(jaCall.messages[0].content[0].text), jaCall && jaCall.messages[0].content[0].text.slice(0, 60))
    suite.ok('a Japanese selection is not served to a Chinese request', (await langService.translateText('The responder shall drop the packet.', 'zh')).text !== undefined && langFake.calls.length === 2, `${langFake.calls.length} call(s)`)
    const zhCall = langFake.calls[langFake.calls.length - 1]
    suite.ok('a Chinese selection still asks for Simplified Chinese', /Translate to Simplified Chinese:/.test(zhCall.messages[0].content[0].text), zhCall.messages[0].content[0].text.slice(0, 55))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
