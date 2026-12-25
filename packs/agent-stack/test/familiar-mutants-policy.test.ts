// Policy, path globs, vendor folding and the validator, pinned value by value.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertCrossVendor, DEFAULT_FROZEN_PATTERNS, defaultFamiliarPolicy, isAppendOnlyTestPath, isFrozenPath, knownVendorFamily,
  normalizeRelPath, vendorFamily,
} from '../src/familiar-policy.ts'
import { loadFamiliarPolicy, validateFamiliarPolicy } from '../src/familiar-policy-validate.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const FROZEN = [
  '.familiar/**', '.siso/**', '.agents/hooks/**', '.github/workflows/**',
  'CODEOWNERS', '.github/CODEOWNERS', 'SCARS.json', 'shape-budget.json', 'agent-kit.lock', 'package.json',
  '**/evals/**', '**/guard/**', '**/*guard*', '**/*tithe*', '**/familiar*.ts', '**/prove-anti-forge*', '**/enforcement-locks*',
  '**/test/**', '**/tests/**', '**/*.test.*', '**/*.spec.*',
]

test('the default policy is exactly this', () => {
  assert.deepEqual(defaultFamiliarPolicy(), {
    schema: 'siso.familiar.policy/1', baseBranch: 'main', maxOpenPrs: 3, maxDiffFiles: 25, maxDiffLoc: 1000, minEmv: 0.15,
    requireApproval: true, allowNewTests: true,
    lanes: {
      author: { instanceId: 'codex', model: 'gpt-6.3-astra', vendor: 'openai', maxPercent: 75, reservePercent: 5 },
      judge: { instanceId: 'claudeLord', model: 'claude-sonnet-5-5', vendor: 'anthropic' },
    },
    tithe: { enabled: true, mode: 'subtractive-only', maxSharePct: 5, hardCeilingPct: 10, maxSelfPrsPerWeek: 1, minEchoes: 3, cooldownHours: 24 },
    headroom: { maxRepoBytes: 26_214_400, maxFileBytes: 262_144, bootMaxBytes: 4096, skillMaxLines: 120, warnPct: 80, failPct: 95 },
    frozenPaths: FROZEN, verifyCmds: ['npm test'],
  })
  assert.deepEqual(DEFAULT_FROZEN_PATTERNS, FROZEN)
})

test('every override wins over its default, including false', () => {
  const d = defaultFamiliarPolicy()
  const over = {
    baseBranch: 'dev', maxOpenPrs: 1, maxDiffFiles: 2, maxDiffLoc: 3, minEmv: 0, requireApproval: false, allowNewTests: false,
    lanes: { author: { ...d.lanes.author, model: 'm' }, judge: { ...d.lanes.judge, model: 'n' } },
    tithe: { ...d.tithe, enabled: false }, headroom: { ...d.headroom, warnPct: 1 }, frozenPaths: ['x'], verifyCmds: ['y'],
  }
  assert.deepEqual(defaultFamiliarPolicy(over), { schema: d.schema, ...over })
})

test('vendor names fold to one family, by whole name first and then by token', () => {
  const families: Record<string, string> = {
    anthropic: 'anthropic', claude: 'anthropic', claudeagent: 'anthropic', opus: 'anthropic', sonnet: 'anthropic', haiku: 'anthropic',
    fable: 'anthropic', openai: 'openai', gpt: 'openai', codex: 'openai', chatgpt: 'openai', o1: 'openai', o3: 'openai', o4: 'openai',
    astra: 'openai', google: 'google', gemini: 'google', deepmind: 'google', antigravity: 'google', agy: 'google', meta: 'meta',
    llama: 'meta', mistral: 'mistral', xai: 'xai', grok: 'xai', deepseek: 'deepseek', alibaba: 'alibaba', qwen: 'alibaba',
    moonshot: 'moonshot', kimi: 'moonshot', zhipu: 'zhipu', glm: 'zhipu',
  }
  for (const [name, family] of Object.entries(families)) {
    assert.equal(vendorFamily(` ${name.toUpperCase()} `), family, name)
    assert.equal(knownVendorFamily(` ${name.toUpperCase()} `), family, name)
    for (const sep of [' ', ':', '/', '_', '.', '@', '-']) {
      assert.equal(vendorFamily(`router${sep}${name}`), family, `router${sep}${name}`)
      assert.equal(knownVendorFamily(`router${sep}${name}`), family, `router${sep}${name}`)
    }
  }
  assert.equal(vendorFamily('  '), '')
  assert.equal(vendorFamily('/Acme-labs'), 'acme')
  assert.equal(vendorFamily('---'), '')
  assert.equal(knownVendorFamily('  '), null)
  assert.equal(knownVendorFamily('acme-labs'), null)
})

test('cross-vendor assertion returns the exact verdict for each case', () => {
  assert.deepEqual(assertCrossVendor('gpt', 'claude'), { ok: true, authorFamily: 'openai', judgeFamily: 'anthropic', error: null })
  assert.deepEqual(assertCrossVendor('', 'claude'), { ok: false, authorFamily: '', judgeFamily: 'anthropic', error: 'author vendor is required' })
  assert.deepEqual(assertCrossVendor('gpt', ''), { ok: false, authorFamily: 'openai', judgeFamily: '', error: 'judge vendor is required' })
  assert.deepEqual(assertCrossVendor('opus', 'claude'), {
    ok: false, authorFamily: 'anthropic', judgeFamily: 'anthropic',
    error: 'SAME_VENDOR_JUDGE: author "opus" (anthropic) and judge "claude" (anthropic) share one vendor family',
  })
})

test('paths normalize to POSIX or are refused', () => {
  const cases: [string, string | null][] = [
    ['a/b', 'a/b'], [' a\\b// ', 'a/b'], ['./a', 'a'], ['a/./b/', 'a/b'], ['a/../b', 'b'], ['a..b', 'a..b'], ['..a', '..a'],
    ['', null], ['  ', null], ['/a', null], ['C:/x', null], ['c:\\x', null], ['.', null], ['./', null], ['..', null], ['../a', null],
    ['a/..', null], ['a/../..', null],
  ]
  for (const [raw, want] of cases) assert.equal(normalizeRelPath(raw), want, JSON.stringify(raw))
  assert.equal(normalizeRelPath('x/C:/y'), 'x/C:/y')
})

test('glob semantics: ** spans folders, * and ? stay in one, dots are literal, case is ignored, the match is anchored', () => {
  const hit = (pattern: string, path: string) => isFrozenPath(path, [pattern])
  assert.equal(hit('a/**/z', 'a/z'), true)
  assert.equal(hit('a/**/z', 'a/b/c/z'), true)
  assert.equal(hit('a/**/z', 'a/bz'), false)
  assert.equal(hit('a/**', 'a/b/c'), true)
  assert.equal(hit('a/**.md', 'a/b/c.md'), true)
  assert.equal(hit('a/*.md', 'a/b.md'), true)
  assert.equal(hit('a/*.md', 'a/b/c.md'), false)
  assert.equal(hit('a/?.md', 'a/b.md'), true)
  assert.equal(hit('a/?.md', 'a/bb.md'), false)
  assert.equal(hit('a?b', 'a/b'), false)
  assert.equal(hit('src/file?', 'src/file1'), true)
  assert.equal(hit('src/file?', 'src/file12'), false)
  assert.equal(hit('a.b', 'axb'), false)
  assert.equal(hit('a+(1){2}^$|[x]', 'a+(1){2}^$|[x]'), true)
  assert.equal(hit('./lock/', 'LOCK'), true)
  assert.equal(hit('dir\\f', 'dir/f'), true)
  assert.equal(hit('ock', 'lock'), false)
  assert.equal(hit('loc', 'lock'), false)
  assert.equal(isFrozenPath('src/app.ts'), false)
  assert.equal(isFrozenPath('../x'), true)
  assert.equal(isFrozenPath('CODEOWNERS', []), true)
})

test('append-only test paths exclude hard-frozen and custom frozen ones', () => {
  for (const p of ['test/a.ts', 'x/tests/a.ts', 'src/a.test.ts', 'src/a.spec.ts']) assert.equal(isAppendOnlyTestPath(p), true, p)
  for (const p of ['src/a.ts', '../test/a.ts', 'test/guard/a.ts', 'evals/test/a.ts', 'test/my-tithe.ts']) assert.equal(isAppendOnlyTestPath(p), false, p)
  assert.equal(isAppendOnlyTestPath('test/locked/a.ts', ['test/locked/**']), false)
  assert.equal(isAppendOnlyTestPath('test/open/a.ts', [...DEFAULT_FROZEN_PATTERNS]), true)
})

type Json = ReturnType<typeof JSON.parse>
const errorsFor = (edit: (p: Json) => void): string[] => {
  const p = structuredClone(defaultFamiliarPolicy()) as Json
  edit(p)
  const res = validateFamiliarPolicy(p)
  assert.equal(res.ok, res.errors.length === 0)
  assert.equal(res.policy, res.ok ? p : undefined)
  return res.errors
}
const set = (path: string, value: unknown) => (p: Json) => {
  const keys = path.split('.')
  const last = must(keys.pop(), 'keys.pop()')
  keys.reduce((o, k) => o[k], p)[last] = value
}
const fields = (cases: [string, unknown[], unknown[], string[]][]) => {
  for (const [path, good, bad, errors] of cases) {
    for (const v of good) assert.deepEqual(errorsFor(set(path, v)), [], `${path}=${JSON.stringify(v)}`)
    for (const v of bad) assert.deepEqual(errorsFor(set(path, v)), errors, `${path}=${JSON.stringify(v)}`)
  }
}

test('a non-object is refused outright', () => {
  for (const raw of [null, 1, 'x', [], undefined]) assert.deepEqual(validateFamiliarPolicy(raw), { ok: false, errors: ['policy must be a JSON object'] })
})

test('each top-level field has its exact bounds and message', () => {
  fields([
    ['schema', [], ['x'], ['schema must be "siso.familiar.policy/1"']],
    ['baseBranch', ['release/1.0_a-b'], [1, '', '   ', 'a b', 'a;b', ' main'], ['baseBranch must be a safe branch name']],
    ['maxOpenPrs', [1, 5], [0, 6, 1.5, '2'], ['maxOpenPrs must be an integer in 1..5']],
    ['maxDiffFiles', [1], [0, 1.5, '1'], ['maxDiffFiles must be a positive integer']],
    ['maxDiffLoc', [1], [0, 1.5, '1'], ['maxDiffLoc must be a positive integer']],
    ['minEmv', [0, 2.5], [-0.1, Number.NaN, Infinity, '0'], ['minEmv must be a finite number >= 0']],
    ['requireApproval', [false], ['true', undefined], ['requireApproval must be boolean']],
    ['allowNewTests', [false, undefined], ['true', 0], ['allowNewTests must be boolean']],
    ['frozenPaths', [[], ['a']], ['a', [1], [' '], ['a', '']], ['frozenPaths must be a string array']],
    ['verifyCmds', [['a', 'b']], ['a', [], [1], [' '], ['a', '']], ['verifyCmds must be a non-empty string array']],
  ])
})

test('lanes: shape, identity, vendor agreement and capacity bounds', () => {
  const lanes = ['lanes.author and lanes.judge objects are required']
  fields([['lanes', [], [null, []], lanes], ['lanes.author', [], [null, 'x'], lanes], ['lanes.judge', [], [null, []], lanes]])
  for (const who of ['author', 'judge']) {
    for (const k of ['instanceId', 'model']) {
      fields([[`lanes.${who}.${k}`, [], ['', '  ', 5], [`lanes.${who}.${k} must be non-empty`]]])
    }
    assert.deepEqual(errorsFor(set(`lanes.${who}.vendor`, 5)), [`lanes.${who}.vendor must be non-empty`])
  }
  assert.deepEqual(errorsFor(set('lanes.author.model', 'claude-x')),
    ['VENDOR_MISMATCH: lanes.author.model "claude-x" (anthropic) contradicts lanes.author.vendor "openai" (openai)'])
  assert.deepEqual(errorsFor(set('lanes.author.model', 'house-model')), [])
  assert.deepEqual(errorsFor(set('lanes.judge.instanceId', ' codex ')),
    ['SAME_INSTANCE_JUDGE: lanes.author.instanceId and lanes.judge.instanceId cannot both be "codex"'])
  assert.deepEqual(errorsFor((p) => { p.lanes.judge.vendor = 'gpt'; p.lanes.judge.model = 'house' }),
    ['SAME_VENDOR_JUDGE: author "openai" (openai) and judge "gpt" (openai) share one vendor family'])
  fields([
    ['lanes.author.maxPercent', [0.5, 85], [0, -1, 85.5, '50', Number.NaN], ['lanes.author.maxPercent must be in (0, 85]']],
  ])
  const reserve = ['lanes.author.reservePercent must be in [5, 100)']
  fields([['lanes.author.reservePercent', [5, 25], [4.9, '5', Number.NaN], reserve]])
  const tooMuch = 'lanes.author.maxPercent + reservePercent cannot exceed 100'
  assert.deepEqual(errorsFor(set('lanes.author.reservePercent', 99)), [tooMuch])
  assert.deepEqual(errorsFor(set('lanes.author.reservePercent', 100)), [reserve[0], tooMuch])
  assert.deepEqual(errorsFor(set('lanes.author.reservePercent', 26)), [tooMuch])
})

test('tithe: every knob has its exact bounds and message', () => {
  fields([
    ['tithe', [], [null, []], ['tithe object is required']],
    ['tithe.enabled', [false], ['yes'], ['tithe.enabled must be boolean']],
    ['tithe.mode', ['gated'], ['other'], ['tithe.mode must be "subtractive-only" | "gated"']],
    ['tithe.hardCeilingPct', [5, 10], [10.5], ['tithe.hardCeilingPct must be in (0, 10]']],
    ['tithe.maxSharePct', [0, 10], [-1, '5'], ['tithe.maxSharePct must be in [0, 10]']],
    ['tithe.maxSelfPrsPerWeek', [0, 3], [-1, 4, 1.5, '1'], ['tithe.maxSelfPrsPerWeek must be an integer in 0..3']],
    ['tithe.minEchoes', [1], [0, 1.5, '1'], ['tithe.minEchoes must be >= 1']],
    ['tithe.cooldownHours', [1, 1.5], [0.5, '2', Number.NaN], ['tithe.cooldownHours must be >= 1']],
  ])
  const ceiling = 'tithe.hardCeilingPct must be in (0, 10]'
  const over = 'tithe.maxSharePct cannot exceed tithe.hardCeilingPct'
  for (const v of [0, -1]) assert.deepEqual(errorsFor((p) => { p.tithe.hardCeilingPct = v; p.tithe.maxSharePct = 0 }),
    v < 0 ? [ceiling, over] : [ceiling])
  assert.deepEqual(errorsFor(set('tithe.hardCeilingPct', '9')), [ceiling])
  assert.deepEqual(errorsFor(set('tithe.maxSharePct', 10.5)), ['tithe.maxSharePct must be in [0, 10]', over])
  assert.deepEqual(errorsFor(set('tithe.hardCeilingPct', 4)), [over])
})

test('headroom: positive integers and 0 < warn < fail <= 100', () => {
  assert.deepEqual(errorsFor(set('headroom', null)), ['headroom object is required'])
  for (const k of ['maxRepoBytes', 'maxFileBytes', 'bootMaxBytes', 'skillMaxLines']) {
    fields([[`headroom.${k}`, [1], [0, -1, 1.5, '1'], [`headroom.${k} must be a positive integer`]]])
  }
  const pct = ['headroom must satisfy 0 < warnPct < failPct <= 100']
  fields([['headroom.warnPct', [0.5, 94], [0, -1, 95, 96, '50'], pct], ['headroom.failPct', [81, 100], [80, 100.5, '99'], pct]])
})

test('loading: defaults when absent, exact refusals for symlinks, folders, bad JSON and bad fields', () => {
  const repo = () => mkTmp('siso-policy-')
  const absent = repo()
  assert.deepEqual(loadFamiliarPolicy(absent), { ok: true, path: null, errors: [], policy: defaultFamiliarPolicy() })

  const linkedDir = repo()
  mkdirSync(join(linkedDir, 'real'))
  symlinkSync(join(linkedDir, 'real'), join(linkedDir, '.familiar'))
  assert.deepEqual(loadFamiliarPolicy(linkedDir), {
    ok: false, path: join(linkedDir, '.familiar/policy.json'), errors: ['SYMLINK_POLICY_REFUSED: .familiar directory cannot be a symlink'],
  })

  const at = (setup: (file: string) => void) => {
    const dir = repo()
    mkdirSync(join(dir, '.familiar'))
    const file = join(dir, '.familiar/policy.json')
    setup(file)
    return { file, res: loadFamiliarPolicy(dir) }
  }
  const refused = 'SYMLINK_POLICY_REFUSED: .familiar/policy.json must be a regular file'
  const folder = at((f) => mkdirSync(f))
  assert.deepEqual(folder.res, { ok: false, path: folder.file, errors: [refused] })
  const link = at((f) => { writeFileSync(`${f}.real`, JSON.stringify(defaultFamiliarPolicy())); symlinkSync(`${f}.real`, f) })
  assert.deepEqual(link.res, { ok: false, path: link.file, errors: [refused] })
  const bad = at((f) => writeFileSync(f, '{'))
  assert.deepEqual([bad.res.ok, bad.res.path, bad.res.errors.length, bad.res.policy], [false, bad.file, 1, undefined])
  assert.ok(must(bad.res.errors[0], 'bad.res.errors[0]').startsWith(`invalid JSON in ${bad.file}: `) &&
    must(bad.res.errors[0], 'bad.res.errors[0]').length > `invalid JSON in ${bad.file}: `.length)
  const good = at((f) => writeFileSync(f, JSON.stringify(defaultFamiliarPolicy({ baseBranch: 'dev' }))))
  assert.deepEqual(good.res, { ok: true, errors: [], policy: defaultFamiliarPolicy({ baseBranch: 'dev' }), path: good.file })
})
