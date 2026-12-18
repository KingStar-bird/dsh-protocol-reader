/**
 * Tests for glossary matching and post-translation term coverage.
 *
 * The old injection used a bare substring test and sliced the first 60 rows of the
 * table. On a real 60-page batch that matched 169 rows, dropped 109 of them, and
 * counted 10 false positives such as `AM` inside `parameter`. These tests pin down
 * the fixed behaviour: word-bounded matching, relevance ranking, and a coverage
 * check that reports terms the model failed to use.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT } from './harness.mjs'

export async function runGlossary(suite) {
  const { findGlossaryHits, missingGlossaryTerms, translationKey } = await import(pathToFileURL(join(ROOT, 'src', 'host', 'translate.js')).href)

  suite.group('glossary matching')
  const glossary = [
    { en: 'AM', zh: '原子操作' },
    { en: 'RC', zh: '可靠连接' },
    { en: 'Gb/s', zh: '吉比特每秒' },
    { en: 'Queue Pair', zh: '队列对' },
    { en: 'Remote Direct Memory Access', zh: '远程直接内存访问' },
    { en: 'parameter', zh: '参数' },
  ]
  /** Terms that are also substrings of real identifiers in this domain. */
  const glossaryForIdentifiers = [
    { en: 'Key', zh: '密钥' },
    { en: 'Multicast', zh: '多播' },
  ]

  // The false-positive cases from the audit: a short term must not match inside a
  // longer English word.
  const inside = findGlossaryHits(glossary, 'The parameter value is read from source memory.', { limit: 50 })
  suite.ok('AM does not match inside parameter', inside.every(entry => entry.en !== 'AM'), inside.map(entry => entry.en).join(','))
  suite.ok('RC does not match inside source', inside.every(entry => entry.en !== 'RC'), inside.map(entry => entry.en).join(','))
  suite.ok('the real word parameter still matches', inside.some(entry => entry.en === 'parameter'))

  // A standalone acronym must still match.
  const standalone = findGlossaryHits(glossary, 'The AM state machine; an RC queue pair uses 4 Gb/s links.', { limit: 50 })
  suite.ok('standalone acronyms match', standalone.some(entry => entry.en === 'AM') && standalone.some(entry => entry.en === 'RC'), standalone.map(entry => entry.en).join(','))
  suite.ok('terms with punctuation match', standalone.some(entry => entry.en === 'Gb/s'), standalone.map(entry => entry.en).join(','))

  // Multi-word terms match regardless of case and internal spacing.
  const phrase = findGlossaryHits(glossary, 'A queue   pair talks to another QUEUE PAIR.', { limit: 50 })
  suite.ok('multi-word terms match case-insensitively', phrase.filter(entry => entry.en === 'Queue Pair').length === 1)

  // Ranking: with a cap, what actually appears in the batch must survive, and a
  // long specific term should outrank a short acronym seen the same number of times.
  const filler = Array.from({ length: 100 }, (_, index) => ({ en: `absentTerm${index}`, zh: `缺${index}` }))
  const ranked = findGlossaryHits([...filler, ...glossary], 'Remote Direct Memory Access and AM.', { limit: 2 })
  suite.ok('the cap keeps the terms that occur', ranked.length === 2, ranked.map(entry => entry.en).join(','))
  suite.ok('a long specific term outranks an equal-count acronym', ranked[0] !== undefined && ranked[0].en === 'Remote Direct Memory Access', ranked.map(entry => entry.en).join(','))

  // A term present many times outranks one present once, even if shorter.
  const frequent = findGlossaryHits(glossary, 'AM AM AM AM AM queue pair', { limit: 1 })
  suite.ok('frequency counts toward relevance', frequent.length === 1 && frequent[0].en === 'AM', frequent.map(entry => entry.en).join(','))

  // Duplicate glossary rows (same English, different case) appear once.
  const dupe = findGlossaryHits([{ en: 'Queue Pair', zh: '队列对' }, { en: 'queue pair', zh: '队列对' }], 'queue pair', { limit: 10 })
  suite.ok('duplicate rows collapse to one', dupe.length === 1)

  // Empty / malformed input.
  suite.ok('empty text has no hits', findGlossaryHits(glossary, '', { limit: 10 }).length === 0)
  suite.ok('non-array glossary is tolerated', findGlossaryHits(undefined, 'AM', { limit: 10 }).length === 0)

  // A field name is not the word: `P_Key` and `multicast_check` are identifiers the
  // translator is told to keep verbatim, so the glossary terms `Key` and `Multicast`
  // must not fire on them (and must not be reported as misses).
  const identifier = findGlossaryHits(glossaryForIdentifiers, 'BTH P_Key check; (mcast_pkt*multicast_check=bad); Q_Key error.', { limit: 50 })
  suite.ok('Key does not match inside P_Key', identifier.every(entry => entry.en !== 'Key'), identifier.map(entry => entry.en).join(','))
  suite.ok('Multicast does not match inside multicast_check', identifier.every(entry => entry.en !== 'Multicast'), identifier.map(entry => entry.en).join(','))
  suite.ok('a standalone Key still matches', findGlossaryHits([{ en: 'Key', zh: '密钥' }], 'the Key field', { limit: 10 }).length === 1)

  suite.group('post-translation term coverage')
  suite.ok('a used term is not reported', missingGlossaryTerms([{ en: 'Queue Pair', zh: '队列对' }], 'A Queue Pair', '一个队列对').length === 0)
  const missed = missingGlossaryTerms([{ en: 'Queue Pair', zh: '队列对' }], 'A Queue Pair', '一个队列')
  suite.ok('an omitted term is reported', missed.length === 1 && missed[0].en === 'Queue Pair' && missed[0].zh === '队列对', JSON.stringify(missed))
  suite.ok('a term absent from the source is never reported', missingGlossaryTerms([{ en: 'Queue Pair', zh: '队列对' }], 'A port', '一个端口').length === 0)
  suite.ok('an empty Chinese name is skipped', missingGlossaryTerms([{ en: 'Queue Pair', zh: '' }], 'A Queue Pair', '一个队列').length === 0)
  suite.ok('a false-positive source match is not reported', missingGlossaryTerms([{ en: 'AM', zh: '原子操作' }], 'The parameter', '参数').length === 0)
  // Acronyms and units kept in English are an accepted rendering; plain words are not.
  suite.ok('an acronym kept in English is tolerated', missingGlossaryTerms([{ en: 'IBA', zh: 'InfiniBand体系结构' }], 'IBA Subnet', 'IBA子网').length === 0)
  suite.ok('a punctuated identifier kept in English is tolerated', missingGlossaryTerms([{ en: 'I/O', zh: '输入/输出' }], 'I/O unit', 'I/O单元').length === 0)
  suite.ok('a unit kept in English is tolerated', missingGlossaryTerms([{ en: 'Gb/s', zh: '吉比特每秒' }], '4 Gb/s links', '4 Gb/s 链路').length === 0)
  suite.ok('a plain word left in English is still a miss', missingGlossaryTerms([{ en: 'Host', zh: '主机' }], 'The Host port', 'Host 端口').length === 1)
  suite.ok('a phrase left in English is still a miss', missingGlossaryTerms([{ en: 'Queue Pair', zh: '队列对' }], 'A Queue Pair', 'A Queue Pair').length === 1)

  suite.group('translation key call sites')
  // The cache-key formula gained a glossary-fingerprint component; `ensure` used it
  // but the read paths (docs.js translationsOfPages / liteTranslate) did not, so
  // once a term base existed every cached translation became unreachable. Make the
  // omission impossible to reintroduce.
  const docsSource = readFileSync(join(ROOT, 'src', 'host', 'docs.js'), 'utf8')
  // Line-based so an argument containing its own parentheses (`String(block.text)`)
  // does not truncate the capture.
  const calls = [...docsSource.matchAll(/translationKey\(([^\n]*)\)/g)].map(match => match[1])
  suite.ok('docs.js calls translationKey', calls.length >= 2, `${calls.length} call(s)`)
  const missingFingerprint = calls.filter(args => !/fingerprint/i.test(args))
  suite.ok('every docs.js call passes the glossary fingerprint', missingFingerprint.length === 0, missingFingerprint.join(' | '))
  suite.ok('the key changes with the fingerprint', translationKey('text', 'zh', 'p/m', 'fp1') !== translationKey('text', 'zh', 'p/m', 'fp2'))
  suite.ok('the key is stable for the same fingerprint', translationKey('text', 'zh', 'p/m', 'fp1') === translationKey('text', 'zh', 'p/m', 'fp1'))
}
