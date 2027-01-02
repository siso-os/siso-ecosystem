import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../../test-support/support.ts'
import { timeBudget } from '../../../test-support/time-budget.ts'
import { hookTarget, main } from '../../../bin/siso-heal.ts'
import { CLASS_A, heal, isProtected, syntaxError } from './index.ts'
import { codeMask } from './mask.ts'

const SICK = [
  "import { helper } from './util'",
  "import { Shape, Point } from './types.ts'",
  "import { unused } from './util.ts'",
  "import { helper as h2 } from './util.ts'",
  "import { helper as h2 } from './util.ts'",
  '',
  'export async function load(p: Point, url: string): Promise<Shape> {',
  "  const a = await fetch(url, { method: 'POST' })",
  '  const b = await fetch(url)',
  '  const c = await fetch(url, init())',
  '  return helper(p, a, b, c, h2) as Shape',
  '}',
  'const init = (): RequestInit => ({})',
  'const note = `',
  "import { fake } from './never'",
  'fetch(url) in a template`',
  '// fetch(url) in a comment',
  '',
].join('\n')
const HEALED = [
  "import { helper } from './util.ts'",
  "import type { Shape, Point } from './types.ts'",
  "import { helper as h2 } from './util.ts'",
  '',
  'export async function load(p: Point, url: string): Promise<Shape> {',
  "  const a = await fetch(url, { signal: AbortSignal.timeout(15_000), method: 'POST' })",
  '  const b = await fetch(url, { signal: AbortSignal.timeout(15_000) })',
  '  const c = await fetch(url, init())',
  '  return helper(p, a, b, c, h2) as Shape',
  '}',
  ...SICK.split('\n').slice(12),
].join('\n')
const deps = { 'util.ts': 'export const helper = (...a: unknown[]) => a\n',
  'types.ts': 'export type Shape = 1\nexport type Point = 2\n' }

test('every Class-A fixer heals its violation; strings, comments and ambiguous calls stay untouched', (t) => {
  const dir = makeTmp(t, 'heal')
  put(dir, { ...deps, 'sick.ts': SICK })
  const file = join(dir, 'sick.ts')
  const check = heal(file)
  assert.equal(check.status, 'fixable')
  assert.equal(readFileSync(file, 'utf8'), SICK, 'check never writes')
  const r = heal(file, { write: true })
  assert.deepEqual([r.status, r.applied], ['fixed', ['dead-import', 'ts-extension', 'import-type', 'fetch-signal']])
  assert.equal(readFileSync(file, 'utf8'), HEALED)
  assert.equal(syntaxError(HEALED), null)
  assert.equal(heal(file, { write: true }).status, 'clean', 'a healed file is a fixed point')
})

test('import-type keeps a name used as a value, and ts-extension needs the .ts file on disk', (t) => {
  const dir = makeTmp(t, 'heal-keep')
  const src = "import { Shape, helper } from './util'\nimport { gone } from './missing'\n"
    + 'export const x: Shape = helper(gone)\n'
  put(dir, { 'util.ts': deps['util.ts'], 'a.ts': src })
  assert.equal(heal(join(dir, 'a.ts'), { write: true }).applied.join(), 'ts-extension')
  assert.equal(readFileSync(join(dir, 'a.ts'), 'utf8'), src.replace("'./util'", "'./util.ts'"))
})

test('the fence refuses protected paths, default and caller globs alike', (t) => {
  for (const p of ['src/money.ts', 'a/ledger-core.ts', 'auth/x.ts', 'packages/contract/capability.ts',
    'x/secret-patterns.ts',
    'db/migrations/001.ts', '.github/CODEOWNERS', 'rules.json']) assert.equal(isProtected(p), true, p)
  for (const p of ['src/view.ts', 'payment-ui/x.ts', 'docs/honey.ts']) assert.equal(isProtected(p), false, p)
  assert.equal(isProtected('src/billing/x.ts', ['**/billing/**']), true)
  const dir = makeTmp(t, 'heal-fence')
  put(dir, { ...deps, 'money.ts': SICK })
  const r = heal(join(dir, 'money.ts'), { write: true })
  assert.equal(r.status, 'protected')
  assert.equal(readFileSync(join(dir, 'money.ts'), 'utf8'), SICK)
})

test('a fixer that breaks the parse rolls the whole heal back: the file keeps every byte', (t) => {
  const dir = makeTmp(t, 'heal-rollback')
  put(dir, { ...deps, 'b.ts': SICK })
  const breaker = { id: 'breaker', fix: (s: string): string => s.replace('async function', 'async function (') }
  const r = heal(join(dir, 'b.ts'), { write: true, fixers: [...CLASS_A, breaker] })
  assert.equal(r.status, 'rolled-back')
  assert.match(r.detail, /^breaker broke the parse/)
  assert.equal(readFileSync(join(dir, 'b.ts'), 'utf8'), SICK)
  writeFileSync(join(dir, 'c.ts'), 'const x: = 1\n')
  assert.equal(heal(join(dir, 'c.ts'), { write: true }).status, 'broken', 'an unparseable file is never touched')
  assert.notEqual(syntaxError('export const f = () => { return (1 }'), null, 'V8 catches what stripping lets through')
})

test('heal p95 stays under 50 ms a file once warm', (t) => {
  const dir = makeTmp(t, 'heal-speed')
  put(dir, deps)
  const file = join(dir, 'w.ts')
  const fn = (i: number): string => SICK.replaceAll('load', `load${i}`).split('\n').slice(6, 13).join('\n')
  const body = Array.from({ length: 12 }, (_, i) => fn(i)).join('\n')
  const ms: number[] = []
  for (let i = 0; i < 40; i++) {
    writeFileSync(file, `${SICK.split('\n').slice(0, 6).join('\n')}\n${body}\n`)
    ms.push(heal(file, { write: true }).ms)
  }
  const p95 = ms.toSorted((a, b) => a - b)[Math.floor(ms.length * 0.95)] ?? Infinity
  assert.ok(p95 < timeBudget(50), `p95 ${p95} ms`)
})

test('the code mask blanks comments, strings, templates and regex bodies, keeping offsets', () => {
  const src = "a('x//y') /* c */ + `t${b + '}'}u` / 2 + /re'g/.test(s) // tail"
  const m = codeMask(src)
  assert.equal(m.length, src.length)
  assert.equal(m, "a('    ')         + ` ${b + ' '} ` / 2 + /    /.test(s)        ")
})

test('the CLI checks, fixes and reads a PostToolUse payload', (t) => {
  const dir = makeTmp(t, 'heal-cli')
  put(dir, { ...deps, 's.ts': SICK })
  const file = join(dir, 's.ts')
  assert.equal(main(['--check', file, '--json']), 1)
  assert.equal(main(['--fix', file, '--json']), 0)
  assert.equal(main(['--check', file, '--json']), 0)
  assert.equal(main([]), 2)
  assert.equal(hookTarget(JSON.stringify({ tool_input: { file_path: file } })), file)
  assert.equal(hookTarget(JSON.stringify({ tool_input: { file_path: 'README.md' } })), null)
  writeFileSync(file, SICK)
  assert.equal(main(['--hook'], () => JSON.stringify({ tool_input: { file_path: file } })), 0)
  assert.equal(readFileSync(file, 'utf8'), HEALED)
})
