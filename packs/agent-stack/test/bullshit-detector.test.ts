import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { RULES, scanText } from '../src/bullshit-detector.ts'
import { main } from '../bin/siso-bullshit-detector.ts'
import { mkTmp } from './helpers.ts'
import { ALL_SPELLS, quiet } from './spells-helpers.ts'

const rules = (text: string, opts?: { diff?: boolean }) => scanText(text, 'f.md', opts).map((f) => `${f.line}:${f.rule}`)

test('rule a: a bare 10x, 100x or 1000x is flagged; a MEASURED or DERIVED tag on its line or paragraph clears it', () => {
  assert.deepEqual(rules('We are 10x faster.'), ['1:unsourced-multiplier'])
  assert.deepEqual(rules('A 100x gain and a 1000x gain.').length, 2)
  assert.deepEqual(rules('10x faster [MEASURED: bench/run-4]'), [])
  assert.deepEqual(rules('Latency is 50x lower.\nSee [DERIVED: 120ms / 2.4ms].'), [], 'same paragraph')
  assert.deepEqual(rules('Latency is 50x lower.\n\n[DERIVED: 120ms / 2.4ms]'), ['1:unsourced-multiplier'], 'a tag in another paragraph does not count')
  assert.deepEqual(rules('about 10,000x cheaper'), ['1:unsourced-multiplier'])
})

test('rule a ignores small ratios, resolutions, hex, identifiers, inline code and fenced code', () => {
  assert.deepEqual(rules('2x and 3x are fine; 1920x1080 and 0x10 too.'), [])
  assert.deepEqual(rules('name: 100x-roi\n# 100x-roi'), [])
  assert.deepEqual(rules('The `100x` token and `1000x architecture` stay quiet.'), [])
  assert.deepEqual(rules('```sh\necho 100x faster\n```'), [])
})

test('rule b: hype words and slop tells are flagged', () => {
  for (const t of ['A revolutionary approach.', 'It is important to note that.', "It's worth noting this.", 'In conclusion, done.', 'We delve into it.',
    'A rich tapestry of tools.', 'Seamlessly integrates.']) {
    assert.deepEqual(rules(t), ['1:slop'], t)
  }
  assert.deepEqual(rules('A plain sentence with numbers 3 and 4.'), [])
})

test('rule c: phrases that freeze an autonomous agent are flagged', () => {
  for (const t of ['Wait for approval before merging.', 'Ask the user before editing.', 'Get sign-off before shipping.',
    'Get explicit signoff before shipping.', 'wait for the user\'s confirmation']) {
    assert.deepEqual(rules(t), ['1:stop-word'], t)
  }
  assert.deepEqual(rules('Merge on green; name the one real gate.'), [])
})

test('rule d: proof claimed on a mock or fake is flagged', () => {
  for (const t of ['The flow is proven via mock.', 'Verified with fakeDb.', 'Tested against a stubbed client.', 'validated using an in-memory store']) {
    assert.deepEqual(rules(t), ['1:fake-tier'], t)
  }
  assert.deepEqual(rules('Verified on a real Postgres 16 instance.'), [])
})

test('clean pass: the same fact stated plainly, with a quoted phrase in code, scans clean', () => {
  const doc = '# Notes\n\nThe build went from 12 s to 3 s [MEASURED: 5 runs].\n\nRun `wait for approval` is a banned phrase.\n\n```sh\nnode --test\n```\n'
  assert.deepEqual(scanText(doc, 'f.md'), [])
})

test('diff mode scans only added lines and keeps input line numbers', () => {
  const diff = ['--- a/x.md', '+++ b/x.md', '@@', '-old 100x line', ' context 100x', '+new 100x line', '+fine line'].join('\n')
  assert.deepEqual(rules(diff, { diff: true }), ['6:unsourced-multiplier'])
  assert.deepEqual(rules(diff.replace('+new 100x line', '+clean'), { diff: true }), [])
})

test('every rule id is covered by a planted case', () => {
  const planted = '100x.\n\nIt is important to note.\n\nWait for approval.\n\nProven via mock.\n'
  assert.deepEqual([...new Set(scanText(planted).map((f) => f.rule))].toSorted(), [...RULES].toSorted())
})

test('CLI exit codes: 0 clean, 1 findings, 2 usage or missing path; --json shape; directories recurse', () => {
  const dir = mkTmp('siso-bs-')
  const ok = join(dir, 'ok.md'), bad = join(dir, 'bad.md')
  writeFileSync(ok, 'Plain text.\n'); writeFileSync(bad, 'Ten times is 10x faster.\n')
  assert.equal(quiet(() => main([ok])), 0)
  assert.equal(quiet(() => main([ok, bad])), 1)
  assert.equal(quiet(() => main([])), 2)
  assert.equal(quiet(() => main([join(dir, 'nope.md')])), 2)
  assert.equal(quiet(() => main([ok, '--frob'])), 2)
  mkdirSync(join(dir, 'sub')); writeFileSync(join(dir, 'sub', 'deep.md'), 'In conclusion, yes.\n')
  const lines: string[] = []
  const log = console.log
  console.log = (s: string) => { lines.push(s) }
  try { assert.equal(main([dir, '--json']), 1) } finally { console.log = log }
  const out = JSON.parse(lines.join('\n'))
  assert.equal(out.ok, false)
  assert.deepEqual(out.findings.map((f: { rule: string }) => f.rule).toSorted(), ['slop', 'unsourced-multiplier'])
  assert.ok(out.findings.every((f: { file: string; line: number }) => f.file.startsWith(dir) && f.line === 1))
})

test('the shipped spells and the cantrip itself scan clean, and a scan is far under 50 ms', () => {
  const texts = readdirSync(join(ROOT, 'spells'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(ROOT, 'spells', e.name, 'SPELL.md'))
  assert.equal(texts.length, ALL_SPELLS.length)
  const docs = texts.map((f) => [f, readFileSync(f, 'utf8')] as const)
  for (const [f, text] of docs) assert.deepEqual(scanText(text, f), [], f)
  // The fastest of five scans: a busy machine (the engine runs every suite at once) delays a run, it cannot make the scan slower.
  let fastest = Infinity
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    for (const [f, text] of docs) scanText(text, f)
    fastest = Math.min(fastest, performance.now() - t0)
  }
  assert.ok(fastest < 50, `all ${ALL_SPELLS.length} spells scan in under 50 ms (fastest of 5: ${fastest.toFixed(1)} ms)`)
  assert.equal(quiet(() => main([join(ROOT, 'spells/superintelligence/SPELL.md')])), 0)
})
