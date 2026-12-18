/**
 * Temporal-dead-zone detector for hook dependency arrays.
 *
 * `React.useCallback(fn, [x])` evaluates `[x]` immediately, when the hook is
 * called during render. If `x` is a `const` declared further down the same
 * function, the render throws "Cannot access 'x' before initialization" — and the
 * error boundary turns the whole reader into an error card.
 *
 * That is a whole-panel outage caused by one misplaced declaration, and the
 * bundle smoke test cannot see it because it never renders. This check reads the
 * sources and flags the hazard directly.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ROOT } from './harness.mjs'

/** Names bound by a `const`/`let` statement at the start of a line. */
function collectDeclarations(lines) {
  /** name -> line number (1-based) of its first declaration. */
  const declarations = new Map()
  lines.forEach((line, index) => {
    const simple = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/.exec(line)
    if (simple !== null) {
      if (!declarations.has(simple[1])) declarations.set(simple[1], index + 1)
      return
    }
    // `const [a, b] = React.useState(...)` binds every name in the pattern.
    const destructured = /^\s*(?:const|let)\s+\[([^\]]+)\]\s*=/.exec(line)
    if (destructured !== null) {
      for (const part of destructured[1].split(',')) {
        const name = part.trim()
        if (/^[A-Za-z_$][\w$]*$/.test(name) && !declarations.has(name)) declarations.set(name, index + 1)
      }
    }
  })
  return declarations
}

/**
 * Find the dependency array of each top-level hook call.
 *
 * For `React.useCallback(fn, deps)` the dependency array is the only array
 * literal at paren depth 1, which makes it distinguishable from literals inside
 * the callback body (those sit at depth ≥ 2).
 * @param text - the module source.
 * @returns `[{ line, names }]`.
 */
function hookDependencyArrays(text) {
  const found = []
  for (const match of text.matchAll(/React\.(?:useCallback|useMemo)\s*\(/g)) {
    const open = match.index + match[0].length - 1
    const line = text.slice(0, match.index).split('\n').length
    let depth = 0
    let index = open
    const arrays = []
    while (index < text.length) {
      const character = text[index]
      if (character === '[' && depth === 1) {
        // A dependency array: read to its matching bracket and skip past it. This
        // case must be tested before the generic opener branch, or the bracket
        // would be counted as depth instead of captured.
        let inner = index + 1
        let innerDepth = 1
        while (inner < text.length) {
          if (text[inner] === '[') innerDepth += 1
          else if (text[inner] === ']') {
            innerDepth -= 1
            if (innerDepth === 0) break
          }
          inner += 1
        }
        arrays.push(text.slice(index + 1, inner))
        index = inner + 1
        continue
      }
      if (character === '(' || character === '[' || character === '{') depth += 1
      else if (character === ')' || character === ']' || character === '}') {
        depth -= 1
        if (depth === 0) break
      }
      index += 1
    }
    const deps = arrays.length > 0 ? arrays[arrays.length - 1] : ''
    const names = deps
      .split(',')
      .map(part => part.trim())
      .filter(part => /^[A-Za-z_$][\w$]*$/.test(part))
    found.push({ line, names })
  }
  return found
}

/** The detector, exposed so a test can prove it catches a known-bad snippet. */
export function findUseBeforeDeclaration(source) {
  const lines = source.split('\n')
  const declarations = collectDeclarations(lines)
  const problems = []
  for (const hook of hookDependencyArrays(source)) {
    for (const name of hook.names) {
      const declaredAt = declarations.get(name)
      if (declaredAt !== undefined && declaredAt > hook.line) {
        problems.push({ name, hookLine: hook.line, declaredLine: declaredAt })
      }
    }
  }
  return problems
}

/** Every client module, recursively. */
function clientFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (name.endsWith('.js')) out.push(path)
    else if (!name.includes('.')) out.push(...clientFiles(path))
  }
  return out
}

export async function runHooksOrder(suite) {
  suite.group('hook dependency order')

  // Prove the detector works before trusting a clean result: a negative test that
  // cannot fail is worthless.
  const knownBad = [
    'function A() {',
    '  const a = React.useCallback(() => {}, [late])',
    '  const late = 1',
    '  return a',
    '}',
  ].join('\n')
  const caught = findUseBeforeDeclaration(knownBad)
  suite.ok('detector flags a dependency declared later', caught.length === 1 && caught[0].name === 'late', JSON.stringify(caught))

  const knownGood = [
    'function A() {',
    '  const late = 1',
    '  const a = React.useCallback(() => {}, [late])',
    '  return a',
    '}',
  ].join('\n')
  suite.ok('detector accepts the correct order', findUseBeforeDeclaration(knownGood).length === 0)

  // A destructured state pair must be understood too, since most dependencies are
  // state values rather than plain consts.
  const destructured = [
    'function A() {',
    '  const a = React.useCallback(() => {}, [page])',
    '  const [page, setPage] = React.useState(1)',
    '  return a',
    '}',
  ].join('\n')
  suite.ok('detector understands destructured state', findUseBeforeDeclaration(destructured).length === 1)

  const files = clientFiles(join(ROOT, 'src/client'))
  let problems = 0
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    for (const problem of findUseBeforeDeclaration(source)) {
      problems += 1
      suite.ok(`${file.replace(ROOT, '').replace(/\\/g, '/')} — ${problem.name} used at line ${problem.hookLine} but declared at ${problem.declaredLine}`, false)
    }
  }
  if (problems === 0) suite.ok(`no hook dependency is used before its declaration (${files.length} modules)`, true)
}
