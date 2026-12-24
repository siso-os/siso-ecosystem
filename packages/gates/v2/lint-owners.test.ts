// lint-owners on a brownfield file: oxlint reports a suppression comment that suppresses nothing as a diagnostic with
// no rule code. That must not abort the whole gates run; the real findings in the same file must still come through.
//   TZ=UTC node --test packages/gates/v2/lint-owners.test.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isRecord, parseJson } from '../../contract/contract.api.ts'
import { inChunks, lintOwnersSplit, ownOxConfig, oxSeverity } from './lint-owners.ts'

const everything = (...files: string[]) => ({ astGrep: files, oxlint: files })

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
  const { v2 } = await lintOwnersSplit(repo, everything('legacy.ts'))
  const rules = v2.map((f) => f.rule)
  assert.ok(rules.includes('types/explicit-any'), `the explicit any must still be reported, got ${JSON.stringify(rules)}`)
  assert.ok(v2.every((f) => f.file === 'legacy.ts' && typeof f.rule === 'string' && f.rule.length > 0))
})

// Rule and config edits run in a copied kit (fresh process) so the real rules are never touched.
function kitCopy(t: TestContext): { kit: string; repo: string } {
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
  return { kit, repo }
}
/** The message a copied kit without the real tools fails with; `stubs` stand in for them, by name. */
async function toolError(t: TestContext, stubs: Readonly<Record<string, string>>): Promise<{ kit: string; message: string }> {
  const { kit, repo } = kitCopy(t)
  rmSync(join(kit, 'node_modules'))
  mkdirSync(join(kit, 'node_modules/.bin'), { recursive: true })
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(kit, 'node_modules/.bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const message = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { lintOwnersSplit } from './packages/gates/v2/lint-owners.ts';
    await lintOwnersSplit(process.argv[1], { astGrep: ['a.ts'], oxlint: ['a.ts'] }).then(() => console.log('no error'), (e) => console.log(e.message));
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

test('lint-owners: promise/catch-or-return, and a ./ path is reported without it', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lint-owners-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  writeFileSync(join(repo, 'p.ts'), 'export function run(p: Promise<void>): void { p.then(() => { return; }); }\n')
  writeFileSync(join(repo, 'k.ts'), 'export function go(s: string): void { JSON.parse(s); }\n')
  const { v2, kit } = await lintOwnersSplit(repo, everything('./p.ts', 'k.ts'))
  assert.ok(v2.some((f) => f.rule === 'async/then-without-catch' && f.file === 'p.ts'), JSON.stringify(v2))
  assert.deepEqual(kit.map((f) => f.rule), ['ast-grep/ban-floating-json-parse-unvalidated'])
  assert.deepEqual((await lintOwnersSplit(repo, everything('k.ts'), new Set(['k.ts']))).kit, [], 'a file git ignores is not the kit rules\' business')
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
  const { v2 } = await lintOwnersSplit(repo, everything('owned.ts'))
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

test('oxlint gets only the six rules of these gates, or the whole config when that says more about them', () => {
  const whole = readFileSync(new URL('../../lint/oxlint.json', import.meta.url), 'utf8')
  const own = parseJson(ownOxConfig(whole) ?? 'null')
  assert.ok(isRecord(own) && isRecord(own['rules']))
  assert.deepEqual(Object.keys(own['rules']).toSorted(), ['default-case', 'no-promise-executor-return', 'promise/catch-or-return',
    'typescript/ban-ts-comment', 'typescript/no-explicit-any', 'typescript/no-non-null-assertion'])
  const changed = (more: Record<string, unknown>): string | null => {
    const all = parseJson(whole)
    assert.ok(isRecord(all))
    return ownOxConfig(JSON.stringify({ ...all, ...more }))
  }
  for (const none of ['[]', '{}', '{"rules":[]}']) assert.equal(ownOxConfig(none), null, none)
  assert.notEqual(changed({}), null)
  assert.notEqual(changed({ overrides: [{ files: ['a.ts'], rules: { eqeqeq: 'off' } }] }), null)
  for (const more of [{ settings: {} }, { rules: {} }, { overrides: 'x' }, { overrides: ['x'] }, { overrides: [{ files: ['a.ts'] }] },
    { overrides: [{ files: ['a.ts'], rules: { 'typescript/no-explicit-any': 'off' } }] },
    { overrides: [{ files: ['a.ts'], rules: { 'eslint/default-case': 'off' } }] }]) {
    assert.equal(changed(more), null, JSON.stringify(more))
  }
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
