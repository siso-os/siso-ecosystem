#!/bin/bash
# lut-core.sh <core>: the proved program's own answer to every question there is, as tables that any machine and any language reads by place.
# KEEP=1 keeps them; without it, the kept ones must be this program's. tables.sha256 names the source, the program and the tables that belong
# together: `shasum -a 256 -c tables.sha256` in the core's folder says so on every machine. That the program is that source's, prove-core.sh says.
#   tables.txt   one a line: file~first bytes of each question~how many values each byte after them has~bytes of one answer
# Red, and nothing is kept: more than 65,536 questions (such a rule goes through wasm-core.sh), or an answer that is missing or too long.
exec node --input-type=module - "${CORES:-$(dirname "$0")}/$1-core" "$1-linux-x64" "${KEEP:-}" <<'JS'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const [core, program, keep] = process.argv.slice(2), numbers = (text = '') => text.split(' ').filter(Boolean).map(Number)
const read = (file) => readFileSync(join(core, file)), red = (why) => { console.error(why); process.exit(1) }
const kept = new Map()
for (const row of read('tables.txt').toString().split('\n').filter(Boolean)) {
  const [file, first, sizes, width] = row.split('~'), head = numbers(first), many = numbers(sizes), n = many.reduce((a, b) => a * b, 1)
  if (many.length === 0 || ![...head.map((b) => b + 1), ...many].every((s) => Number.isInteger(s) && s >= 1 && s <= 256)) red('tables.txt: no such bytes')
  if (n > 65536) red(`${n} questions are more than 65536: wasm-core.sh is for this rule`)
  const asked = Array.from({ length: n }, (_, q) => {
    const bytes = many.toReversed().map((size) => { const at = q % size; q = (q - at) / size; return at })
    return [...head, ...bytes.reverse()]
  })
  const { status, stdout } = spawnSync(resolve(core, program), { input: Uint8Array.from(asked.flat()), maxBuffer: 1 << 26, timeout: 60_000 })
  if (status !== 0 || !(Number(width) >= 1) || stdout.length !== n * width) red(`${file}: ${n} questions did not get ${width} bytes each`)
  kept.set(file, stdout)
  console.log(`${file}: ${n} questions, every one there is`)
}
if (kept.size === 0) red('tables.txt names no table')
const line = (file) => `${createHash('sha256').update(kept.get(file) ?? read(file)).digest('hex')}  ${file}\n`
kept.set('tables.sha256', Buffer.from(['src/main.rt', program, 'tables.txt', ...kept.keys()].map(line).join('')))
for (const [file, bytes] of kept) {
  if (keep) writeFileSync(join(core, file), bytes)
  if (!read(file).equals(bytes)) red(`the kept ${file} is not this program's: KEEP=1 packages/formal/lut-core.sh`)
}
JS
