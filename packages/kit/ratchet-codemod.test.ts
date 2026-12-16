import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { adoptRule, BASELINE_FILE, checkRatchet, countViolations, parseBaseline, planCodemod, readTree, runSync, serializeBaseline, shrinkBaseline, syncFiles, treeDigest, validateRules, writeInside, type Baseline, type Rule } from './ratchet-codemod.ts'

const tmp: string[] = []
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }) })
const mk = (files: Record<string, string>, baseline?: Baseline): string => {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-')); tmp.push(root)
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t) }
  if (baseline) { mkdirSync(join(root, '.siso')); writeFileSync(join(root, BASELINE_FILE), serializeBaseline(baseline)) }
  return root
}
const RULES: Rule[] = [
  { id: 'no-var', pattern: '\\bvar (\\w+)', replace: 'let $1', exts: ['.ts'] },
  { id: 'no-any', pattern: ': any\\b', exts: ['.ts'] },
  { id: 'no-old-import', pattern: "from 'legacy-kit'", replace: "from '@siso/kit'", exts: ['.ts'] },
]
const FILES = { 'a.ts': "var x = 1\nvar y: any = 2\nimport z from 'legacy-kit'\n", 'b.ts': "var q = 3\nconst w: any = 4\n", 'notes.md': 'var not code\n' }
const B = (rules: Record<string, number>): Baseline => ({ version: 1, rules })

test('countViolations honours extensions and is pure; planCodemod edits only files that change and is idempotent', () => {
  assert.deepEqual(countViolations(FILES, RULES), { 'no-var': 3, 'no-any': 2, 'no-old-import': 1 })
  const p = planCodemod(FILES, RULES)
  assert.deepEqual(p.edits.map((e) => [e.path, e.ruleIds]), [['a.ts', ['no-var', 'no-old-import']], ['b.ts', ['no-var']]])
  assert.deepEqual(p.countsAfter, { 'no-var': 0, 'no-any': 2, 'no-old-import': 0 })
  assert.equal(p.after['notes.md'], FILES['notes.md']); assert.deepEqual(planCodemod(p.after, RULES).edits, [])
})

test('syncFiles happy path: counts shrink, zeroed rules are PRUNED from the baseline, others only go down', () => {
  const r = syncFiles({ files: FILES, rules: RULES, baseline: B({ 'no-var': 3, 'no-any': 2, 'no-old-import': 1 }), dryRun: false, adopt: false })
  assert.equal(r.ok, true, r.refused.join('|'))
  assert.deepEqual(r.nextBaseline, B({ 'no-any': 2 })); assert.deepEqual(r.pruned, ['no-old-import', 'no-var'])
  assert.equal(r.writes.length, 2)
  assert.equal(serializeBaseline(r.nextBaseline), '{\n  "version": 1,\n  "rules": {\n    "no-any": 2\n  }\n}\n')
})

test('MUTANT baseline ratchet increase: a repo above its baseline is refused BEFORE anything is touched', () => {
  const r = syncFiles({ files: FILES, rules: RULES, baseline: B({ 'no-var': 2, 'no-any': 2, 'no-old-import': 1 }), dryRun: false, adopt: false })
  assert.equal(r.ok, false); assert.match(r.refused.join('|'), /already regressed.*no-var 3 > 2 \(grew\)/)
  assert.deepEqual(r.writes, []); assert.deepEqual(r.nextBaseline, B({ 'no-var': 2, 'no-any': 2, 'no-old-import': 1 }))
  assert.deepEqual(checkRatchet(B({ x: 1 }), { x: 2 }), [{ ruleId: 'x', baseline: 1, current: 2, reason: 'grew' }])
})

test('MUTANT unbaselined rule: a new rule with violations is refused until adopted; with 0 violations it passes', () => {
  assert.equal(syncFiles({ files: FILES, rules: RULES, baseline: B({}), dryRun: true, adopt: false }).ok, false)
  assert.deepEqual(checkRatchet(B({}), { fresh: 0 }), [])
  assert.equal(checkRatchet(B({}), { fresh: 4 })[0]?.reason, 'unbaselined')
  const adopted = syncFiles({ files: FILES, rules: RULES, baseline: B({}), dryRun: false, adopt: true })
  assert.equal(adopted.ok, true); assert.deepEqual(adopted.nextBaseline, B({ 'no-any': 2 }))
})

test('MUTANT bad codemod that raises a count is refused: replace introduces a new violation', () => {
  const evil: Rule[] = [{ id: 'no-var', pattern: '\\bvar (\\w+)', replace: 'var $1: any', exts: ['.ts'] }, { id: 'no-any', pattern: ': any\\b', exts: ['.ts'] }]
  const r = syncFiles({ files: FILES, rules: evil, baseline: B({ 'no-var': 3, 'no-any': 2 }), dryRun: false, adopt: false })
  assert.equal(r.ok, false); assert.match(r.refused.join('|'), /codemod made no-any worse: 2 -> 5/)
  assert.deepEqual(r.writes, [])
})

test('MUTANT non-idempotent codemod is refused even when counts do not rise (TODO -> [TODO] keeps matching, pass 2 rewrites again)', () => {
  const wrap: Rule[] = [{ id: 'todo', pattern: '\\bTODO\\b', replace: '[TODO]', exts: ['.ts'] }]
  const r = syncFiles({ files: { 'x.ts': 'TODO' }, rules: wrap, baseline: B({ todo: 1 }), dryRun: false, adopt: false })
  assert.equal(r.ok, false); assert.match(r.refused.join('|'), /not idempotent/); assert.deepEqual(r.writes, [])
})

test('shrinkBaseline never raises a count and never invents a rule; adoptRule refuses to overwrite', () => {
  assert.deepEqual(shrinkBaseline(B({ a: 3, b: 1, c: 2 }), { a: 5, b: 0, d: 9 }), B({ a: 3, c: 2 }))
  assert.throws(() => adoptRule(B({ a: 3 }), 'a', 1), /only shrinks/)
  assert.deepEqual(adoptRule(B({}), 'n', 0), B({})); assert.deepEqual(adoptRule(B({}), 'n', 4), B({ n: 4 }))
  assert.throws(() => adoptRule(B({}), 'n', -1), /non-negative/)
})

test('MUTANT dry run touches 0 files: tree bytes, mtimes and the baseline file are identical afterwards, and it still previews every edit', () => {
  const root = mk(FILES, B({ 'no-var': 3, 'no-any': 2, 'no-old-import': 1 }))
  const files = ['a.ts', 'b.ts', 'notes.md', BASELINE_FILE]
  const snap = () => files.map((f) => [readFileSync(join(root, f), 'utf8'), statSync(join(root, f)).mtimeMs])
  const before = snap(), digest = treeDigest(readTree(root))
  const r = runSync(root, RULES, { dryRun: true })
  assert.equal(r.ok, true); assert.equal(r.dryRun, true)
  assert.deepEqual(r.edits.map((e) => e.path), ['a.ts', 'b.ts']); assert.equal(r.writes.length, 0)
  assert.deepEqual(snap(), before); assert.equal(treeDigest(readTree(root)), digest)
  assert.equal(existsSync(join(root, 'a.ts.sync-tmp')), false)
})

test('real run: files rewritten, baseline shrunk and pruned on disk, a second run is a no-op that writes nothing', () => {
  const root = mk(FILES, B({ 'no-var': 3, 'no-any': 2, 'no-old-import': 1 }))
  const r = runSync(root, RULES, { dryRun: false })
  assert.equal(r.ok, true)
  assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), "let x = 1\nlet y: any = 2\nimport z from '@siso/kit'\n")
  assert.deepEqual(parseBaseline(readFileSync(join(root, BASELINE_FILE), 'utf8')), B({ 'no-any': 2 }))
  const m = statSync(join(root, 'a.ts')).mtimeMs, mb = statSync(join(root, BASELINE_FILE)).mtimeMs
  const again = runSync(root, RULES, { dryRun: false })
  assert.equal(again.ok, true); assert.equal(again.edits.length, 0)
  assert.equal(statSync(join(root, 'a.ts')).mtimeMs, m); assert.equal(statSync(join(root, BASELINE_FILE)).mtimeMs, mb)
})

test('real run, hand-fixed violations shrink the baseline on its own; a re-introduced violation is refused with nothing written', () => {
  const root = mk({ 'c.ts': 'const a: any = 1\n' }, B({ 'no-any': 3, 'no-var': 1 }))
  assert.equal(runSync(root, RULES, { dryRun: false }).ok, true)
  assert.deepEqual(parseBaseline(readFileSync(join(root, BASELINE_FILE), 'utf8')), B({ 'no-any': 1 }))
  writeFileSync(join(root, 'c.ts'), 'const a: any = 1\nconst b: any = 2\n')
  const bad = runSync(root, RULES, { dryRun: false })
  assert.equal(bad.ok, false); assert.equal(readFileSync(join(root, 'c.ts'), 'utf8'), 'const a: any = 1\nconst b: any = 2\n')
  assert.deepEqual(parseBaseline(readFileSync(join(root, BASELINE_FILE), 'utf8')), B({ 'no-any': 1 }))
})

test('adopt on a real repo writes the first baseline; no baseline file and no adopt is a refusal', () => {
  const root = mk(FILES)
  assert.equal(runSync(root, RULES, { dryRun: false }).ok, false); assert.equal(existsSync(join(root, BASELINE_FILE)), false)
  assert.equal(runSync(root, RULES, { dryRun: false, adopt: true }).ok, true)
  assert.deepEqual(parseBaseline(readFileSync(join(root, BASELINE_FILE), 'utf8')), B({ 'no-any': 2 }))
  assert.equal(readTree(root).hasOwnProperty('.siso/sync-baseline.json'), false)
})

test('rules and baseline files fail closed: bad id, duplicate, empty-match, uncompilable; malformed baseline JSON', () => {
  assert.match(validateRules([{ id: 'X', pattern: 'a' }]).join('|'), /id must match/)
  assert.match(validateRules([RULES[0] as Rule, RULES[0] as Rule]).join('|'), /duplicate id/)
  assert.match(validateRules([{ id: 'empty', pattern: 'a*' }]).join('|'), /empty string/)
  assert.match(validateRules([{ id: 'broken', pattern: '(' }]).join('|'), /does not compile/)
  assert.throws(() => countViolations({}, [{ id: 'broken', pattern: '(' }]), /invalid rules/)
  for (const bad of ['{', '[]', '{"version":2,"rules":{}}', '{"version":1,"rules":{"a":-1}}', '{"version":1,"rules":{"a":1.5}}', '{"version":1,"rules":[]}']) assert.throws(() => parseBaseline(bad), /sync-baseline/, bad)
})

test('writes cannot escape the repo root: dot-dot and absolute paths are refused, nothing created outside', () => {
  const root = mk({ 'a.ts': 'x\n' })
  for (const bad of ['../escape.ts', '../../escape.ts', 'sub/../../escape.ts', '/etc/siso-escape']) assert.throws(() => writeInside(root, bad, 'x'), /outside the repo/, bad)
  assert.equal(existsSync(join(root, '..', 'escape.ts')), false)
  writeInside(root, 'deep/ok.ts', 'fine'); assert.equal(readFileSync(join(root, 'deep/ok.ts'), 'utf8'), 'fine')
})

test('R2 boundary: a rule the baseline never recorded is refused at exactly 1 finding, and at 0 it is not a regression', () => {
  const empty: Baseline = { version: 1, rules: {} }
  assert.deepEqual(checkRatchet(empty, { 'new-rule': 1 }), [{ ruleId: 'new-rule', baseline: 0, current: 1, reason: 'unbaselined' }])
  assert.deepEqual(checkRatchet(empty, { 'new-rule': 0 }), [])
  assert.deepEqual(checkRatchet({ version: 1, rules: { held: 2 } }, { held: 3 }), [{ ruleId: 'held', baseline: 2, current: 3, reason: 'grew' }])
  assert.deepEqual(checkRatchet({ version: 1, rules: { held: 2 } }, { held: 2 }), [])
})
