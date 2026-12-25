// The siso-familiar CLI in process: usage, parsing, init and the read-only commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { main } from '../bin/siso-familiar.ts'
import { USAGE } from '../src/familiar-cli-args.ts'
import { emitError, parseFiniteNum, parseIntVal } from '../src/familiar-cli-ops.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { mkTmp } from './helpers.ts'

function capture<T>(fn: () => T): { code: T; out: string; err: string } {
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr)
  let out = '', err = ''
  process.stdout.write = (s: string) => { out += s; return true }
  process.stderr.write = (s: string) => { err += s; return true }
  const log = console.log, error = console.error
  console.log = (s: unknown) => { out += `${String(s)}\n` }
  console.error = (s: unknown) => { err += `${String(s)}\n` }
  try { return { code: fn(), out, err } } finally { process.stdout.write = o; process.stderr.write = e; console.log = log; console.error = error }
}

const run = (...argv: string[]) => capture(() => main(argv))
const json = (...argv: string[]) => { const r = run(...argv, '--json'); return { ...r, body: JSON.parse(r.out) } }
const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const tmp = () => mkTmp('siso-cli-')
const git = (root: string, ...args: string[]) => {
  const r = spawnSync('git', ['-C', root, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

const repo = (files: Record<string, string> = { 'src/a.ts': 'one\n' }) => {
  const root = tmp()
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'chore: init')
  return root
}

const badPolicy = () => { const root = tmp(); put(root, '.familiar/policy.json', '{"schema":"x"}'); return root }
const REFUSED = 'REFUSED policy: schema must be "siso.familiar.policy/1"; baseBranch'

test('number parsing accepts only what it says', () => {
  const p = (fn: typeof parseIntVal, raw?: string) => capture(() => fn(raw, '--n'))
  assert.deepEqual(p(parseFiniteNum), { code: undefined, out: '', err: '' })
  assert.deepEqual(p(parseFiniteNum, '1.5'), { code: 1.5, out: '', err: '' })
  assert.deepEqual(p(parseFiniteNum, 'x'), { code: null, out: '', err: '--n must be a finite number\n' })
  assert.deepEqual(p(parseIntVal), { code: undefined, out: '', err: '' })
  assert.deepEqual(p(parseIntVal, ' -12 '), { code: -12, out: '', err: '' })
  for (const bad of ['1.5', '1x', 'x1', '', '0x10', '1e3']) assert.deepEqual(p(parseIntVal, bad), { code: null, out: '', err: '--n must be an integer\n' })
  assert.deepEqual(p(parseIntVal, '9'.repeat(20)), { code: null, out: '', err: '--n must be a safe integer\n' })
  assert.deepEqual(capture(() => emitError(false, { a: 1 }, 'm')), { code: 1, out: '', err: 'm\n' })
  assert.deepEqual(capture(() => emitError(true, { a: 1 }, 'm')), { code: 1, out: '{\n  "a": 1\n}\n', err: '' })
})

test('usage: parse errors, help, and unknown commands', () => {
  assert.match(run('ship-pr', '--help').out, /ship-pr .*\[--tokens <n>\] \[--json\]$/m)
  assert.deepEqual(run('--nope'), { code: 2, out: '', err: `unknown argument: --nope\n${USAGE}\n` })
  assert.deepEqual(run(), { code: 2, out: '', err: `${USAGE}\n` })
  assert.deepEqual(run('--help'), { code: 2, out: '', err: `${USAGE}\n` })
  for (const flag of ['--help', '-h']) assert.deepEqual(run('radar', flag), { code: 0, out: `${USAGE}\n`, err: '' })
  assert.deepEqual(run('wat'), { code: 2, out: '', err: `unknown command: wat\n${USAGE}\n` })
})

test('every command refuses a missing argument with usage', () => {
  const file = join(tmp(), 'f')
  writeFileSync(file, '{}')
  const s = ['--snapshot', file], ship = ['--repo', 'r', '--run-id', 'i', '--meta', 'm']
  const trace = ['--run', 'r', '--step', 's', '--tool', 't', '--side-effect', 'none', '--exit', '0']
  const bad = [
    ['init'], ['init', 'a', 'b'], ['preflight'], ['radar'], ['snapshot', 'a'], ['snapshot', '--out', file], ['guard-check', 'a'], ['guard-check', ...s],
    ['exec', 'a', '--scratch', 'x', '--', 'true'], ['exec', 'a', ...s, '--', 'true'], ['exec', 'a', ...s, '--scratch', 'x'], ['exec', ...s, '--scratch', 'x',
      '--', 'true'],
    ['ship-pr', ...ship], ['ship-pr', 'w', ...ship.slice(2)], ['ship-pr', 'w', '--repo', 'r', '--meta', 'm'], ['ship-pr', 'w', ...ship.slice(0, 4)],
    ['ship-pr', 'w', ...ship, '--kind', 'x'], ['ship-pr', 'w', ...ship, '--tokens', 'x'],
    ['sync-outcomes'], ['echo', 'a'], ['echo', '--spell', 's'],
    ['trace', ...trace], ...[0, 2, 4, 6, 8].map((i) => ['trace', 'a', ...trace.filter((_, k) => k !== i && k !== i + 1)]),
    ['trace', 'a', ...trace.slice(0, 9), 'x'], ['trace', 'a', ...trace, '--duration-ms', 'x'],
    ['cantrips'], ['tithe-check', 'a'], ['tithe-check', '--tokens', '1'], ['tithe-check', 'a', '--tokens', 'x'],
    ['record-spend', 'a', '--kind', 'work', '--tokens', '1'], ['record-spend', 'a', '--cycle', 'c', '--tokens', '1'],
    ['record-spend', 'a', '--cycle', 'c', '--kind', 'work'], ['record-spend', 'a', '--cycle', 'c', '--kind', 'work', '--tokens', 'x'],
    ['record-spend', '--cycle', 'c', '--kind', 'work', '--tokens', '1'],
    ['record-outcome', 'a', '--category', 'c', '--outcome', 'merged'], ['record-outcome', 'a', '--pr', 'u', '--outcome', 'merged'],
    ['record-outcome', 'a', '--pr', 'u', '--category', 'c'], ['record-outcome', '--pr', 'u', '--category', 'c', '--outcome', 'merged'],
    ['vaccine-check'], ['vaccine-check', join(tmp(), 'none')],
  ]
  for (const argv of bad) {
    const r = run(...argv)
    assert.equal(r.code, 2, argv.join(' '))
    assert.ok(r.err.endsWith(`${USAGE}\n`), argv.join(' '))
    assert.equal(r.out, '', argv.join(' '))
  }
  for (const argv of [['preflight', 'a', '--lane-used-pct', 'x'], ['preflight', 'a', '--open-prs', 'x'], ['radar', 'a', '--min-emv', 'x'],
    ['echo', 'a', '--spell', 's', '--exit-code', 'x'], ['echo', 'a', '--spell', 's', '--metric-delta', 'x'], ['cantrips', 'a', '--min-runs', 'x']]) {
    const r = run(...argv)
    assert.deepEqual([r.code, r.out], [2, ''], argv.join(' '))
    assert.match(r.err, /^--[a-z-]+ must be (a finite number|an integer)\n$/)
  }
  assert.deepEqual(run('install-workflow'), { code: 2, out: '', err: `--repo <path> is required\n${USAGE}\n` })
})

test('init writes the policy with lane overrides and refuses overwrite or same family', () => {
  const root = tmp()
  const dest = join(root, '.familiar/policy.json')
  assert.deepEqual(run('init', root), { code: 0, out: `initialized ${dest} (author=codex/openai, judge=claudeLord/anthropic)\n`, err: '' })
  assert.equal(readFileSync(dest, 'utf8'), `${JSON.stringify(defaultFamiliarPolicy(), null, 2)}\n`)
  assert.deepEqual(run('init', root), { code: 1, out: '', err: `REFUSED: ${dest} already exists (pass --force)\n` })
  const forced = run('init', root, '--force', '--author-instance', 'ai', '--author-model', 'am', '--author-vendor', 'google',
    '--judge-instance', 'ji', '--judge-model', 'jm', '--judge-vendor', 'xai')
  assert.deepEqual(forced, { code: 0, out: `initialized ${dest} (author=ai/google, judge=ji/xai)\n`, err: '' })
  assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')).lanes, {
    author: { instanceId: 'ai', model: 'am', vendor: 'google', maxPercent: 75, reservePercent: 5 },
    judge: { instanceId: 'ji', model: 'jm', vendor: 'xai' },
  })
  const same = run('init', tmp(), '--judge-vendor', 'gpt')
  assert.deepEqual(same, { code: 1, out: '', err: 'REFUSED: SAME_VENDOR_JUDGE: author "openai" (openai) and judge "gpt" (openai) share one vendor family\n' })
})

test('a refused policy is reported by each command that loads it', () => {
  const root = badPolicy()
  const pre = json('preflight', root)
  assert.equal(pre.code, 1)
  assert.deepEqual([pre.body.ok, pre.body.warnings, pre.body.scratchDir, pre.body.blockers[0]], [false, [], null, 'schema must be "siso.familiar.policy/1"'])
  const radar = json('radar', root)
  assert.deepEqual([radar.code, radar.body.status, radar.body.objective, radar.body.candidates], [1, 'quiet-settle', null, []])
  assert.ok(radar.body.quietReason.startsWith('policy refused: schema must be "siso.familiar.policy/1"; baseBranch'))
  const tithe = json('tithe-check', root, '--tokens', '1')
  assert.deepEqual([tithe.code, tithe.body.ok, tithe.body.budget.ok, tithe.body.budget.remainingTitheTokens, tithe.body.steward],
    [1, false, false, 0, { wake: false, echoes: 0 }])
  assert.ok(tithe.body.budget.reason.startsWith('policy refused: schema must be "siso.familiar.policy/1"; baseBranch'))
  for (const argv of [['preflight', root], ['radar', root], ['tithe-check', root, '--tokens', '1'], ['snapshot', root, '--out', join(root, 's')],
    ['install-workflow', '--repo', root], ['guard-check', root, '--snapshot', join(root, '.familiar/policy.json')]]) {
    const r = run(...argv)
    assert.deepEqual([r.code, r.out], [1, ''], argv[0])
    assert.ok(r.err.startsWith(REFUSED), argv[0])
  }
  const guard = json('guard-check', root, '--snapshot', join(root, '.familiar/policy.json'))
  assert.deepEqual(guard.body.violations[0], { code: 'SELF_GUARD_TAMPER', path: '.familiar/policy.json', detail: 'schema must be "siso.familiar.policy/1"' })
  const ship = json('ship-pr', tmp(), '--repo', root, '--run-id', 'r', '--meta', join(root, '.familiar/policy.json'))
  assert.equal(ship.body.ok, false)
  assert.ok(ship.body.error.startsWith('schema must be'))
  assert.ok(run('ship-pr', tmp(), '--repo', root, '--run-id', 'r', '--meta', join(root, '.familiar/policy.json')).err.startsWith(REFUSED))
})

test('preflight prints the verdict and passes its flags through', () => {
  const root = repo()
  const scratchBase = tmp()
  const flags = ['--allow-local-head', '--allow-deflation-only', '--scratch-base', scratchBase, '--run-id', 'rid', '--worker-id', 'wid']
  const ok = json('preflight', root, ...flags)
  assert.equal(ok.code, 0, ok.out)
  assert.equal(ok.body.scratchDir.startsWith(scratchBase) && /rid.*wid/.test(ok.body.scratchDir), true, ok.body.scratchDir)
  assert.equal(json('preflight', root, ...flags).code, 1)
  assert.equal(json('preflight', root, ...flags, '--idempotent-scratch').code, 0)
  const plain = run('preflight', root, ...flags, '--idempotent-scratch')
  assert.deepEqual(plain, { code: 0, out: `preflight: OK (${ok.body.warnings.length} warning(s))\n`, err: '' })
  const busy = [...flags, '--idempotent-scratch', '--open-prs', '99', '--lane-used-pct', '99']
  const blocked = json('preflight', root, ...busy)
  assert.equal(blocked.code, 1)
  assert.match(blocked.body.blockers.join('\n'), /99/)
  assert.ok(blocked.body.blockers.length >= 2, blocked.out)
  assert.deepEqual(run('preflight', root, ...busy), { code: 1, out: `preflight: BLOCKED (${blocked.body.blockers.join('; ')})\n`, err: '' })
})

test('radar prints the selection or the quiet reason and passes its switches', () => {
  const root = repo()
  put(root, '.familiar/objectives.json', JSON.stringify([{ id: 'x', title: 'Do X', redCmd: 'true' }]))
  const quiet = ['--no-verify-probe', '--no-gh']
  assert.deepEqual(run('radar', root, ...quiet), { code: 0, out: 'radar: SELECTED x (EMV=0.555) — Do X\n', err: '' })
  assert.deepEqual(run('radar', root, ...quiet, '--min-emv', '9'),
    { code: 0, out: 'radar: QUIET-SETTLE — top candidate "x" EMV 0.555 < minEmv 9 (mergeProb=0.333); quiet-settling at $0\n', err: '' })
  const policy = defaultFamiliarPolicy({ verifyCmds: ['false'] })
  put(root, '.familiar/policy.json', JSON.stringify(policy))
  const bin = tmp()
  put(bin, 'gh', `#!/bin/sh\necho '[{"number":3,"title":"t"}]'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  git(root, 'remote', 'add', 'origin', 'https://github.com/example/demo.git')
  const path = process.env['PATH']
  process.env['PATH'] = `${bin}:${path}`
  try {
    const ids = (...argv: string[]) => json('radar', root, ...argv).body.candidates.map((c: { id: string }) => c.id).toSorted()
    assert.deepEqual(ids(), ['gh-issue-3', 'verify-fail-1', 'x'])
    assert.deepEqual(ids('--no-verify-probe'), ['gh-issue-3', 'x'])
    assert.deepEqual(ids('--no-gh'), ['verify-fail-1', 'x'])
  } finally { process.env['PATH'] = path }
})

test('snapshot writes the frozen hashes, creating folders', () => {
  const root = repo({ 'test/a.test.ts': 'x', 'custom.lock': 'y' })
  const policy = defaultFamiliarPolicy()
  put(root, '.familiar/policy.json', JSON.stringify({ ...policy, frozenPaths: ['custom.lock'] }))
  const file = join(tmp(), 'new/dir/snap.json')
  assert.deepEqual(run('snapshot', root, '--out', file), { code: 0, out: `snapshot: 3 frozen oracle file(s) -> ${file}\n`, err: '' })
  const text = readFileSync(file, 'utf8')
  assert.ok(text.endsWith('}\n') && text.includes('\n  "schema"'))
  assert.deepEqual(Object.keys(JSON.parse(text).files), ['.familiar/policy.json', 'custom.lock', 'test/a.test.ts'])
})

test('guard-check combines declared and tracked edits and measures growth from HEAD', () => {
  const root = repo({ 'SKILL.md': 'café\n', 'src/z.ts': 'old\n' })
  const snap = join(tmp(), 'snap.json')
  assert.equal(run('snapshot', root, '--out', snap).code, 0)
  put(root, 'SKILL.md', 'café\nmore\n')
  put(root, 'src/z.ts', 'new\n')
  const args = ['guard-check', root, '--snapshot', snap, '--changed', 'src/z.ts', '--changed', 'src/a.ts']
  const result = json(...args)
  assert.equal(result.code, 1)
  assert.deepEqual(result.body.changedFiles, ['SKILL.md', 'src/a.ts', 'src/z.ts'])
  assert.match(result.body.violations[0].detail, /\(6B -> 11B\)/)
  assert.equal(run(...args).out, 'guard-check: REFUSED (1 violation(s))\n')
})
