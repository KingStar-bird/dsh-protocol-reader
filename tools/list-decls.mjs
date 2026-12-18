// List every top-level declaration in client.js, in physical order, with the
// banner comment above it. Used to plan the module split.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const lines = readFileSync(join(ROOT, 'client.js'), 'utf8').split('\n')

const declarations = []
for (let index = 0; index < lines.length; index += 1) {
  const match = /^    (?:(?:async )?function|const|let|class) ([A-Za-z_$][\w$]*)/.exec(lines[index])
  if (match === null) continue
  let banner = index
  while (banner > 0 && /^\s{4}(\/\/|\*|\/\*)/.test(lines[banner - 1])) banner -= 1
  declarations.push({ name: match[1], line: index + 1, banner: banner + 1 })
}

console.log(`${declarations.length} top-level declarations\n`)
for (let index = 0; index < declarations.length; index += 1) {
  const current = declarations[index]
  const next = declarations[index + 1]
  const end = next === undefined ? lines.length : next.banner - 1
  const kind = /^    (?:(?:async )?function|const|let|class) /.exec(lines[current.line - 1])[0].trim().split(' ')[0]
  console.log(`${String(current.banner).padStart(5)}..${String(end).padStart(5)}  ${String(end - current.banner + 1).padStart(4)}  ${kind.padEnd(8)} ${current.name}`)
}
