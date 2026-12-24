// lint-owners on a brownfield file: oxlint reports a suppression comment that suppresses nothing as a diagnostic with
// no rule code. That must not abort the whole gates run; the real findings in the same file must still come through.
//   TZ=UTC node --test packages/gates/v2/lint-owners.test.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inChunks, lintOwnersSplit, lintOwnersToolKey, oxSeverity } from './lint-owners.ts'
import { openPacks } from './packs.ts'
import type { Finding } from './types.ts'

// The planted suppression is spelled in two halves so this test file does not itself carry one.
const UNUSED_SUPPRESSION = ['// eslint', 'disable-next-line no-debugger'].join('-')

test('a suppression comment that suppresses nothing (no rule code) is skipped, not fatal; real findings still report', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lint-owners-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  writeFileSync(join(repo, 'legacy.ts'), [
    UNUSED_SUPPRESSION,
    'export const total = 1 + 1;',
    'export function parse(v: any): number { return Number(v); }',
    '',
  ].join('\n'))
  const { v2 } = await lintOwnersSplit(repo, ['legacy.ts'])
  const rules = v2.map((f) => f.rule)
  assert.ok(rules.includes('types/explicit-any'), `the explicit any must still be reported, got ${JSON.stringify(rules)}`)
  assert.ok(v2.every((f) => f.file === 'legacy.ts' && typeof f.rule === 'string' && f.rule.length > 0))
})

// ---- content-addressed cache (Bedrock 2.18.1 B4). Every test plants the defect the cache must not hide.
const ANY = 'export function parse(v: any): number { return Number(v); }\n'
const CLEAN = 'export const total = 1 + 1;\n'
const key = (f: Finding): string => `${f.file}:${f.line}:${f.rule}:${f.message}`
const sorted = (r: { v2: Finding[]; kit: Finding[] }): string[][] => [r.v2.map(key).toSorted(), r.kit.map(key).toSorted()]
function fixture(t: TestContext): { repo: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'lint-owners-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), ANY)
  writeFileSync(join(repo, 'b.ts'), CLEAN)
  return { repo, dir: join(root, 'cache') }
}
const packed = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }) : [])
  .filter((f) => f.endsWith('.pack.json')).map((f) => join(dir, f))
const linesOf = (dir: string): string[] => packed(dir).flatMap((f) => readFileSync(f, 'utf8').split('\n').slice(1))
/** Every kept answer changed by `edit`, in a pack that is itself whole. */
function rewrite(dir: string, edit: (kept: unknown) => unknown): void {
  const lines = linesOf(dir), at = dirname(packed(dir)[0] ?? '')
  for (const f of packed(dir)) rmSync(f)
  openPacks(at).add(new Map(lines.map((l) => [l.slice(0, 64), edit(JSON.parse(l.slice(65)))])))
}
// A planted sentinel in a kept answer proves the warm run was served from the cache and not from a rescan.
const plantSentinel = (dir: string): void => rewrite(dir, (raw) => {
  assert.ok(raw !== null && typeof raw === 'object' && 'v2' in raw && Array.isArray(raw.v2))
  return { ...raw, v2: [...raw.v2, { gate: 'v2/sentinel', rule: 'sentinel/planted', file: 'a.ts', line: 99, message: 'from cache', fix: 'x', see: 'x',
    severity: 'error', kind: 'safety' }] }
})

test('the real tools are identifiable, so the cache engages in this checkout', () => {
  assert.match(lintOwnersToolKey('.') ?? '', /^[0-9a-f]{64}$/)
})

test('warm run is served from the cache, one entry per file, and equals the cold run', async (t) => {
  const { repo, dir } = fixture(t)
  const cold = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  assert.ok(cold.v2.some((f) => f.rule === 'types/explicit-any'))
  assert.equal(linesOf(dir).length, 2)
  assert.deepEqual(sorted(await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })), sorted(cold))
  plantSentinel(dir)
  const warm = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  assert.ok(warm.v2.some((f) => f.rule === 'sentinel/planted'), 'a valid entry is reused without a rescan')
})

test('editing 1 source byte invalidates that file and catches the new finding', async (t) => {
  const { repo, dir } = fixture(t)
  await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  plantSentinel(dir)
  writeFileSync(join(repo, 'b.ts'), ANY)
  const r = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  assert.ok(r.v2.some((f) => f.file === 'b.ts' && f.rule === 'types/explicit-any'), 'the edited file is rescanned')
  assert.ok(r.v2.some((f) => f.file === 'a.ts' && f.rule === 'sentinel/planted'), 'the unchanged file stays cached')
  writeFileSync(join(repo, 'a.ts'), CLEAN)
  const fixed = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  assert.ok(!fixed.v2.some((f) => f.file === 'a.ts'), 'a fixed file loses its stale findings')
})

test('a tracked-ignored flip is a different entry (kit findings depend on it)', async (t) => {
  const { repo, dir } = fixture(t)
  await lintOwnersSplit(repo, ['a.ts'], new Set(), { dir })
  await lintOwnersSplit(repo, ['a.ts'], new Set(['a.ts']), { dir })
  assert.equal(linesOf(dir).length, 2)
})

test('corrupt, truncated, foreign-id or malformed entries fail closed into a real rescan', async (t) => {
  const { repo, dir } = fixture(t)
  const cold = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  const again = async (what: string): Promise<void> => {
    assert.deepEqual(sorted(await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })), sorted(cold), what)
  }
  for (const bad of ['', '{', '{}', 'null', `${'0'.repeat(64)}\n${'1'.repeat(64)} {"v2":[],"kit":[]}`]) {
    for (const path of packed(dir)) writeFileSync(path, bad)
    await again(bad)
  }
  for (const path of packed(dir)) writeFileSync(path, readFileSync(path, 'utf8').slice(0, -9))
  await again('cut short')
  // Under the right key, but no answer, or a finding with a wrong field type or an extra field: still a miss.
  const finding = { gate: 'x', rule: 'x', file: 'a.ts', line: 1, message: 'm', fix: 'f', see: 's', severity: 'error', kind: 'safety' }
  for (const kept of [null, {}, { v2: [], kit: null }, { v2: null, kit: [] },
    { v2: [{ ...finding, line: '1' }], kit: [] }, { v2: [], kit: [{ ...finding, extra: 1 }] }]) {
    rewrite(dir, () => kept)
    await again(JSON.stringify(kept))
  }
})

test('SISO_GATES_NO_CACHE=1 and noCache bypass the cache cleanly: no read, no write', async (t) => {
  const { repo, dir } = fixture(t)
  const cold = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })
  plantSentinel(dir)
  const before = packed(dir).map((p) => readFileSync(p, 'utf8'))
  const bypassed = await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir, noCache: true })
  assert.deepEqual(sorted(bypassed), sorted(cold))
  const prev = process.env['SISO_GATES_NO_CACHE']
  t.after(() => { if (prev === undefined) delete process.env['SISO_GATES_NO_CACHE']; else process.env['SISO_GATES_NO_CACHE'] = prev })
  process.env['SISO_GATES_NO_CACHE'] = '1'
  assert.deepEqual(sorted(await lintOwnersSplit(repo, ['a.ts', 'b.ts'], new Set(), { dir })), sorted(cold))
  const empty = join(dir, 'never')
  await lintOwnersSplit(repo, ['a.ts'], new Set(), { dir: empty })
  assert.equal(existsSync(empty), false, 'bypass writes nothing')
  assert.deepEqual(packed(dir).map((p) => readFileSync(p, 'utf8')), before)
})

// Rule and config edits run in a copied kit (fresh process) so the real rules are never touched.
function kitCopy(t: TestContext): { kit: string; repo: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'lint-owners-kit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const kit = join(root, 'kit')
  for (const p of ['package.json', 'packages/gates', 'packages/lint', 'packages/contract', 'packages/scan', 'packages/engine']) {
    // dereference: a symlinked source must become a real copy, or a planted rule would write through into the real kit.
    cpSync(new URL('../../../' + p, import.meta.url), join(kit, p), { recursive: true, dereference: true })
  }
  for (const p of ['packages/lint', 'packages/lint/ast-grep/rules', 'packages/lint/oxlint.json', 'packages/gates/v2/sgconfig.yml']) {
    assert.ok(!lstatSync(join(kit, p)).isSymbolicLink(), `${p} must be a private copy`)
  }
  symlinkSync(fileURLToPath(new URL('../../../node_modules', import.meta.url)), join(kit, 'node_modules'))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), 'export function go(): void { console.log(1) }\n')
  return { kit, repo, dir: join(root, 'cache') }
}
function kitRun(kit: string, repo: string, dir: string): { key: string; rules: string[] } {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { lintOwnersSplit, lintOwnersToolKey } from './packages/gates/v2/lint-owners.ts';
    const r = await lintOwnersSplit(process.argv[1], ['a.ts'], new Set(), { dir: process.argv[2] });
    console.log(JSON.stringify({ key: lintOwnersToolKey(process.argv[1]), rules: r.kit.map((f) => f.rule).toSorted() }));
  `, repo, dir], { cwd: kit, encoding: 'utf8', env: { ...process.env, SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0' } })
  return JSON.parse(out)
}

/** The message a copied kit without the real tools fails with; `stubs` stand in for them, by name. */
async function toolError(t: TestContext, stubs: Readonly<Record<string, string>>): Promise<{ kit: string; message: string }> {
  const { kit, repo } = kitCopy(t)
  rmSync(join(kit, 'node_modules'))
  mkdirSync(join(kit, 'node_modules/.bin'), { recursive: true })
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(kit, 'node_modules/.bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const message = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { lintOwnersSplit } from './packages/gates/v2/lint-owners.ts';
    await lintOwnersSplit(process.argv[1], ['a.ts'], new Set(), { noCache: true }).then(() => console.log('no error'), (e) => console.log(e.message));
  `, repo], { cwd: kit, encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } }).trim()
  return { kit: realpathSync(kit), message }
}

test('a kit whose tools were never installed says which one, and where to run npm ci', async (t) => {
  const { kit, message } = await toolError(t, { 'ast-grep': 'echo "[]"' })
  assert.match(message, /^oxlint did not start \(spawn oxlint ENOENT\)\. Run `npm ci` in the kit checkout, /)
  assert.ok(message.includes(kit), message)
})

test('a tool that crashes reports its exit code and its own words', async (t) => {
  const { message } = await toolError(t, { 'ast-grep': 'echo "[]"', oxlint: 'echo "no native binding" >&2; exit 2' })
  assert.equal(message, 'oxlint failed (exit 2): no native binding')
})

test('editing 1 rule or config byte invalidates every entry; a new rule fires on a warm cache', (t) => {
  const { kit, repo, dir } = kitCopy(t)
  const first = kitRun(kit, repo, dir)
  assert.ok(!first.rules.includes('ast-grep/b4-planted'))
  assert.deepEqual(kitRun(kit, repo, dir), first, 'warm and cold agree')
  writeFileSync(join(kit, 'packages/lint/ast-grep/rules/b4-planted.yml'),
    'id: b4-planted\nlanguage: typescript\nseverity: error\nmessage: planted\nrule:\n  pattern: console.log($A)\n')
  const planted = kitRun(kit, repo, dir)
  assert.notEqual(planted.key, first.key)
  assert.ok(planted.rules.includes('ast-grep/b4-planted'), `a new rule must not be hidden by the cache, got ${planted.rules.join(', ')}`)
  const ox = join(kit, 'packages/lint/oxlint.json')
  writeFileSync(ox, readFileSync(ox, 'utf8') + ' ')
  assert.notEqual(kitRun(kit, repo, dir).key, planted.key, 'a 1-byte oxlint config edit changes the key')
  const sg = join(kit, 'packages/gates/v2/sgconfig.yml')
  const beforeSg = kitRun(kit, repo, dir).key
  writeFileSync(sg, readFileSync(sg, 'utf8') + '\n')
  assert.notEqual(kitRun(kit, repo, dir).key, beforeSg, 'a 1-byte sgconfig edit changes the key')
  const pin = join(kit, 'packages/engine/pin.json')
  const beforePin = kitRun(kit, repo, dir).key
  writeFileSync(pin, readFileSync(pin, 'utf8') + '\n')
  assert.notEqual(kitRun(kit, repo, dir).key, beforePin, 'another engine changes the key')
})

test('an unidentifiable native tool (NAPI override) disables the cache instead of guessing', (t) => {
  const prev = process.env['NAPI_RS_NATIVE_LIBRARY_PATH']
  t.after(() => { if (prev === undefined) delete process.env['NAPI_RS_NATIVE_LIBRARY_PATH']; else process.env['NAPI_RS_NATIVE_LIBRARY_PATH'] = prev })
  process.env['NAPI_RS_NATIVE_LIBRARY_PATH'] = join(tmpdir(), 'x.node')
  assert.equal(lintOwnersToolKey('.'), null)
})

test('siso-ecosystem: warm equals cold and SISO_GATES_NO_CACHE=1 on every code file; timings reported', async (t) => {
  const kitDir = fileURLToPath(new URL('../../../', import.meta.url))
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: kitDir, encoding: 'utf8' }).trim()
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' }).split('\0')
    .filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && existsSync(join(repo, f)))
  const dir = mkdtempSync(join(tmpdir(), 'lint-owners-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const time = async (cache: { dir: string; noCache?: boolean }): Promise<[number, { v2: Finding[]; kit: Finding[] }]> => {
    const t0 = performance.now(), r = await lintOwnersSplit(repo, files, new Set(), cache)
    return [performance.now() - t0, r]
  }
  const [bypassMs, bypass] = await time({ dir, noCache: true })
  const [coldMs, cold] = await time({ dir })
  const [warmMs, warm] = await time({ dir })
  assert.deepEqual(sorted(cold), sorted(bypass))
  assert.deepEqual(sorted(warm), sorted(bypass))
  t.diagnostic(`lintOwnersSplit on ${files.length} files: no-cache ${bypassMs.toFixed(0)} ms, cold ${coldMs.toFixed(0)} ms, warm ${warmMs.toFixed(0)} ms`)
})

test('lint-owners: promise/catch-or-return, ./ normalization, includeKitRules isolation, partial-null entry, env cache dir', async (t) => {
  const { repo, dir } = fixture(t)
  writeFileSync(join(repo, 'p.ts'), 'export function run(p: Promise<void>): void { p.then(() => { return; }); }\n')
  const prevDir = process.env['SISO_LINT_OWNERS_CACHE_DIR']
  t.after(() => { if (prevDir === undefined) delete process.env['SISO_LINT_OWNERS_CACHE_DIR']; else process.env['SISO_LINT_OWNERS_CACHE_DIR'] = prevDir })
  process.env['SISO_LINT_OWNERS_CACHE_DIR'] = dir
  // Honors SISO_LINT_OWNERS_CACHE_DIR when cache.dir is omitted, and reports promise/catch-or-return.
  const r = await lintOwnersSplit(repo, ['p.ts'])
  assert.ok(r.v2.some((f) => f.rule === 'async/then-without-catch'), JSON.stringify(r.v2))
  assert.equal(linesOf(dir).length, 1)
  // Leading ./ normalizes identically to bare path, so it reuses the same entry.
  plantSentinel(dir)
  const dot = await lintOwnersSplit(repo, ['./p.ts'], new Set(), { dir })
  assert.ok(dot.v2.some((f) => f.rule === 'sentinel/planted'), './p.ts must share entry with p.ts')
  // One scan serves siso-gates (v2) and doctor (v2 and kit): the second asker reads the first one's entry.
  writeFileSync(join(repo, 'k.ts'), 'export function go(s: string): void { JSON.parse(s); }\n')
  const kDir = join(dir, 'kit-iso')
  const first = await lintOwnersSplit(repo, ['k.ts'], new Set(), { dir: kDir })
  assert.deepEqual(first.kit.map((f) => f.rule), ['ast-grep/ban-floating-json-parse-unvalidated'])
  plantSentinel(kDir)
  const second = await lintOwnersSplit(repo, ['k.ts'], new Set(), { dir: kDir })
  assert.ok(second.v2.some((f) => f.rule === 'sentinel/planted'), 'the second asker must not scan again')
  assert.equal(linesOf(kDir).length, 1)
  // Tool key stamps files under @oxlint (an edit inside @oxlint invalidates lintOwnersToolKey).
  const { kit } = kitCopy(t)
  rmSync(join(kit, 'node_modules'), { force: true })
  for (const d of ['node_modules/.bin', 'node_modules/@ast-grep/cli', 'node_modules/oxlint/bin', 'node_modules/@oxlint/plugin']) {
    mkdirSync(join(kit, d), { recursive: true })
  }
  writeFileSync(join(kit, 'node_modules/@ast-grep/cli/sg'), 'x')
  writeFileSync(join(kit, 'node_modules/oxlint/bin/oxlint'), 'x')
  writeFileSync(join(kit, 'node_modules/@oxlint/plugin/ver.txt'), 'v1')
  symlinkSync('../@ast-grep/cli/sg', join(kit, 'node_modules/.bin/ast-grep'))
  symlinkSync('../oxlint/bin/oxlint', join(kit, 'node_modules/.bin/oxlint'))
  const toolKey = (): string => execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { lintOwnersToolKey } from './packages/gates/v2/lint-owners.ts'; console.log(lintOwnersToolKey('.') ?? '');",
  ], { cwd: kit, encoding: 'utf8' }).trim()
  const k1 = toolKey()
  assert.match(k1, /^[0-9a-f]{64}$/)
  writeFileSync(join(kit, 'node_modules/@oxlint/plugin/ver.txt'), 'v2-changed')
  assert.notEqual(toolKey(), k1, '@oxlint file change must change tool key')
})

test('one config: the six ox-owned rules fire from packages/lint/oxlint.json at error, and nothing else is reported', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lint-owners-unified-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  // The planted ts suppression is spelled in halves so this test file does not itself carry one.
  const tsSuppress = ['// @ts', 'ignore'].join('-')
  writeFileSync(join(repo, 'owned.ts'), [
    'export function parse(v: any): number { return Number(v); }',
    'export const nn = (m: Map<string, number>): number => m.get("a")!;',
    'export const p = new Promise<number>((resolve) => resolve(1));',
    'export function sw(x: number): number { switch (x) { case 1: return 1; } return 0; }',
    'export function go(): void { p.then(() => 1); }',
    tsSuppress,
    'export const z: number = 1;',
    // Rules the shared config holds but this gate does not own (no-var, eqeqeq, max-lines-per-function) stay npm run lint's.
    'export function own(a: number): boolean { var b = a; return b == 1; }',
    '',
  ].join('\n'))
  const { v2 } = await lintOwnersSplit(repo, ['owned.ts'], new Set(), { noCache: true })
  const got = [...new Set(v2.map((f) => f.rule))].toSorted()
  assert.deepEqual(got, ['async/executor-return', 'async/then-without-catch', 'types/explicit-any', 'types/non-null',
    'types/switch-no-default', 'types/ts-suppression'])
  const fromOx = v2.filter((f) => f.see === 'packages/lint/oxlint.json')
  assert.equal(fromOx.length, 6, JSON.stringify(fromOx.map((f) => f.rule)))
  assert.deepEqual([...new Set(fromOx.map((f) => f.severity))], ['error'])
  // oxlint's help text is the fix; a finding without help falls back to its message, never to nothing.
  const anyHit = fromOx.find((f) => f.rule === 'types/explicit-any')
  assert.ok(anyHit && anyHit.fix !== anyHit.message && anyHit.fix.length > 0, JSON.stringify(anyHit))
  assert.equal(new Set(v2.map((f) => `${f.rule}@${f.line}`)).size, v2.length, 'no duplicate finding per rule and line')
})

test('oxlint JSON severity maps warning to warn; error and anything unknown stay error', () => {
  assert.equal(oxSeverity('warning'), 'warn')
  assert.equal(oxSeverity('error'), 'error')
  assert.equal(oxSeverity(undefined), 'error')
  assert.equal(oxSeverity('advice'), 'error')
})

test('a list of files longer than a command line: every file is given once, in as few runs as fit, two at a time', async () => {
  const files = Array.from({ length: 10 }, (_, i) => `${String(i)}.ts`), runs: string[][] = []
  let now = 0, most = 0
  await inChunks(files, async (paths) => {
    most = Math.max(most, ++now)
    runs.push([...paths])
    await new Promise<void>((done) => { setImmediate(done) })
    now--
  }, 15)
  assert.deepEqual(runs, [files.slice(0, 3), files.slice(3, 6), files.slice(6, 9), files.slice(9)])
  assert.equal(most, 2)
  await inChunks([], () => Promise.reject(new Error('no file, no run')))
  let sizes: number[] = []
  await inChunks(Array.from({ length: 3000 }, () => 'x'.repeat(99)), (paths) => { sizes = [...sizes, paths.length]; return Promise.resolve() })
  assert.deepEqual(sizes, [2622, 378])
})
