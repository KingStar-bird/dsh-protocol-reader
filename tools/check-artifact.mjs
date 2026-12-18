// Confirm the newest features actually reached the built artifact.
import { readFileSync } from 'node:fs'

const text = readFileSync('client.js', 'utf8')
const CHECKS = [
  ['Ctrl+F opens search', 'key === "f" || key === "F"'],
  ['n/p jumps a section', 'key === "n" || key === "p"'],
  ['b toggles bilingual', 'key === "b"'],
  ['t/g open terms and KB', 'key === "t" || key === "g"'],
  ['Ctrl+0 fits width', 'key === "0"'],
  ['shortcuts listen on window', 'addEventListener("keydown"'],
  ['diagnostics panel renders', 'onToggle: () => setDiagOpen'],
  ['diagnostics reads the host', '"/api/diag"'],
  ['shortcut list is documented', 'Ctrl+F '],
  ['thumbnails panel registered', 'panels/thumbs.js'],
]

let failures = 0
for (const [label, needle] of CHECKS) {
  const ok = text.includes(needle)
  if (!ok) failures += 1
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${label}`)
}
console.log(failures === 0 ? '\nartifact OK' : `\n${failures} missing`)
process.exitCode = failures === 0 ? 0 : 1
