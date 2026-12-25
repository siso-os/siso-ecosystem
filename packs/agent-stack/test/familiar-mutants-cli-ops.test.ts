// The ledger, tithe, install-workflow, sync-outcomes and ship-pr commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { main } from '../bin/siso-familiar.ts'
import { runSyncOutcomesCli } from '../src/familiar-cli-ops.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { renderFamiliarWorkflow } from '../src/familiar-workflow.ts'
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

const fakeTools = (tools: Record<string, string>) => {
  const bin = tmp()
  for (const [name, body] of Object.entries(tools)) { put(bin, name, `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  return bin
}

function withPath<T>(dir: string, fn: () => T): T {
  const path = process.env['PATH']
  process.env['PATH'] = `${dir}:${path}`
  try { return fn() } finally { process.env['PATH'] = path }
}

test('echo, trace, cantrips, record-spend and record-outcome print the row they wrote', () => {
  const root = tmp()
  const echo = JSON.parse(run('echo', root, '--spell', 'sp', '--severity', 'scar', '--exit-code', '2').out)
  assert.deepEqual([echo.id, echo.severity, echo.exitCode], ['sp', 'scar', 2])
  assert.equal(JSON.parse(run('echo', root, '--spell', 'sp', '--metric-delta', '1.5').out).severity, 'normal')
  assert.equal(JSON.parse(run('echo', root, '--spell', 'sp', '--trace-sha', 'a'.repeat(64)).out).trace_sha, 'a'.repeat(64))
  assert.equal(readFileSync(join(root, '.siso/spell-observations.jsonl'), 'utf8').trim().split('\n').length, 3)
  const none = run('echo', root, '--spell', 'sp')
  assert.equal(none.code, 1)
  assert.ok(none.err.startsWith('FAIL: evidence-only echo requires'))

  const trace = (...extra: string[]) => JSON.parse(run('trace', root, '--run', 'r', '--step', 's', '--tool', 't', '--side-effect', 'none', '--exit', '0',
    ...extra).out)
  assert.deepEqual([trace().durationMs, trace('--duration-ms', '7').durationMs], [0, 7])
  assert.deepEqual(run('cantrips', root), { code: 0, out: 'cantrips: none ready yet\n', err: '' })
  assert.deepEqual(run('cantrips', root, '--min-runs', '1'), { code: 0, out: 'cantrip-ready (1): s:t:none -> s:t:none\n', err: '' })
  for (const runId of ['a', 'b', 'c']) {
    assert.equal(run('trace', root, '--run', runId, '--step', 'one', '--tool', 't', '--side-effect', 'none', '--exit', '0').code, 0)
    assert.equal(run('trace', root, '--run', `z${runId}`, '--step', 'two', '--tool', 't', '--side-effect', 'none', '--exit', '0').code, 0)
  }
  assert.deepEqual(run('cantrips', root), { code: 0, out: 'cantrip-ready (3): one:t:none\ncantrip-ready (3): two:t:none\n', err: '' })
  assert.deepEqual(json('cantrips', root, '--min-runs', '4').body, { candidates: [] })
  assert.equal(json('cantrips', root).body.candidates.length, 2)

  const spend = (...extra: string[]) => JSON.parse(run('record-spend', root, '--cycle', 'c', '--kind', 'work', '--tokens', '5', ...extra).out)
  assert.deepEqual([spend().selfPrOpened, spend('--self-pr').selfPrOpened, spend().tokens], [false, true, 5])
  const outcome = (...extra: string[]) => {
    const result = run('record-outcome', root, '--pr', 'u', '--category', 'c', '--outcome', 'merged', ...extra)
    assert.equal(result.code, 0, result.err)
    return JSON.parse(result.out)
  }
  assert.deepEqual([outcome().dir, outcome('--dir', 'src').dir, outcome().outcome], ['.', 'src', 'merged'])
})

test('tithe-check authorizes only with budget and a woken steward', () => {
  const root = tmp()
  const check = (...argv: string[]) => run('tithe-check', root, '--tokens', '1', ...argv)
  assert.deepEqual(check(), { code: 1, out: 'tithe-check: REFUSED\n', err: '' })
  const policy = defaultFamiliarPolicy()
  put(root, '.familiar/policy.json', JSON.stringify({ ...policy, tithe: { ...policy.tithe, minEchoes: 1, maxSelfPrsPerWeek: 3 } }))
  const echo = (spell: string) => run('echo', root, '--spell', spell, '--exit-code', '1')
  echo('familiar')
  assert.equal(check().code, 1)
  assert.equal(json('tithe-check', root, '--tokens', '1').body.steward.wake, true)
  run('record-spend', root, '--cycle', 'w', '--kind', 'work', '--tokens', '1000')
  const wakes = join(root, '.siso/steward-wakes.jsonl')
  assert.equal(existsSync(wakes), false)
  const ok = json('tithe-check', root, '--tokens', '1')
  assert.deepEqual([ok.code, ok.body.ok, ok.body.budget.remainingTitheTokens], [0, true, 50])
  assert.deepEqual(check(), { code: 0, out: `tithe-check: AUTHORIZED (50 tokens left, ${ok.body.steward.echoes} echo(es))\n`, err: '' })
  assert.equal(json('tithe-check', root, '--tokens', '1', '--spell', 'other').body.ok, false)
  assert.equal(run('tithe-check', root, '--tokens', '999', '--record-wake').code, 1)
  assert.equal(existsSync(wakes), false)
  assert.equal(check('--record-wake').code, 0)
  assert.equal(existsSync(wakes), true)
  assert.equal(check().code, 1)
})

test('vaccine-check reports pass or the errors', () => {
  const file = join(tmp(), 'v.json')
  writeFileSync(file, '{}')
  const r = json('vaccine-check', file)
  assert.equal(r.code, 1)
  assert.deepEqual(run('vaccine-check', file), { code: 1, out: `vaccine-check: FAIL (${r.body.errors.join('; ')})\n`, err: '' })
})

test('install-workflow renders from its flags, and writes only without --dry-run', () => {
  const root = tmp()
  const out = join(tmp(), 'w/familiar.ts')
  const flags = ['--repo', root, '--out', out, '--environment', 'env', '--scratch-base', '/sb', '--nightly-at', '01:00', '--tithe-at', '02:00']
  const dry = run('install-workflow', ...flags, '--dry-run')
  assert.equal(existsSync(out), false)
  const done = run('install-workflow', ...flags)
  const content = readFileSync(out, 'utf8')
  const bytes = Buffer.byteLength(content, 'utf8')
  assert.deepEqual(dry, { code: 0, out: `dry-run: would write ${bytes} bytes to ${out}\n`, err: '' })
  assert.deepEqual(done, { code: 0, out: `installed T3 workflow -> ${out} (${bytes} bytes)\n`, err: '' })
  const stack = join(import.meta.dirname, '..')
  assert.equal(content, renderFamiliarWorkflow({
    familiarBin: join(stack, 'bin/siso-familiar.ts'), spellBin: join(stack, 'bin/siso-spell.ts'), defaultRepo: root,
    environmentId: 'env', scratchBase: '/sb', nightlyAt: '01:00', titheAt: '02:00', policy: defaultFamiliarPolicy(),
  }))
  const home = tmp()
  const before = process.env['HOME']
  process.env['HOME'] = home
  try {
    assert.equal(run('install-workflow', '--repo', root).code, 0)
    const installed = readFileSync(join(home, '.t3/workflows/familiar.ts'), 'utf8')
    assert.ok(installed.includes(`const SCRATCH_BASE = ${JSON.stringify(join(home, '.t3/scratch/familiar'))};`))
  } finally { process.env['HOME'] = before }
})

test('sync-outcomes prints the counts or the warning', () => {
  const ok = fakeTools({ gh: `echo '[{"url":"u","state":"MERGED"}]'` })
  const root = tmp()
  assert.deepEqual(withPath(ok, () => run('sync-outcomes', root)), { code: 0, out: 'sync-outcomes: +1 new (1 total)\n', err: '' })
  assert.deepEqual(withPath(ok, () => json('sync-outcomes', root)).body, { ok: true, added: 0, skipped: 1, total: 1, error: null })
  const fresh = withPath(ok, () => capture(() => runSyncOutcomesCli(tmp(), true)))
  assert.equal(fresh.code, 0)
  assert.deepEqual(JSON.parse(fresh.out), { ok: true, added: 1, skipped: 0, total: 1, error: null })
  const bad = fakeTools({ gh: 'echo nope >&2; exit 1' })
  assert.deepEqual(withPath(bad, () => run('sync-outcomes', root)), { code: 1, out: 'sync-outcomes: WARN (nope)\n', err: '' })
})

test('ship-pr reads the meta file, falls back to git and policy, and prints the result', () => {
  const log = join(tmp(), 'log')
  const bin = fakeTools({
    gh: `if [ "$1 $2" = "pr create" ]; then printf '%s\\n' "$@" > '${log}'; echo https://example.invalid/pr/1; fi`,
  })
  const remote = tmp()
  git(remote, 'init', '-q', '--bare')
  const worktree = () => {
    const wt = repo()
    git(wt, 'config', 'user.email', 't@example.invalid')
    git(wt, 'config', 'user.name', 't')
    git(wt, 'remote', 'add', 'origin', remote)
    put(wt, 'src/a.ts', 'two\nthree\n')
    return wt
  }
  const meta = (body: Record<string, unknown>) => { const f = join(tmp(), 'meta.json'); writeFileSync(f, JSON.stringify(body)); return f }
  const ship = (wt: string, main: string, m: string, run_id: string, ...extra: string[]) =>
    withPath(bin, () => run('ship-pr', wt, '--repo', main, '--run-id', run_id, '--meta', m, ...extra))
  const argv = () => readFileSync(log, 'utf8')

  const main = tmp()
  const first = ship(worktree(), main, meta({}), 'one', '--label', 'extra', '--draft', '--tokens', '77')
  assert.equal(first.code, 0, first.out)
  assert.match(first.out, /^ship-pr: OPENED https:\/\/example\.invalid\/pr\/1 \(familiar\/task-one @ [0-9a-f]{8}\)\n$/)
  for (const part of ['--base\nmain\n', 'cat:custom-objective', '--label\nextra\n', '--draft\n', '(openai)', '(anthropic)', '1 file(s), 3 LOC',
    '`npm test`', 'cross-vendor read-only judge approved (verified clean inside oracle membrane)']) {
    assert.ok(argv().includes(part), part)
  }
  assert.equal(JSON.parse(readFileSync(join(main, '.familiar/tithe-ledger.jsonl'), 'utf8')).tokens, 77)

  const given = meta({
    objectiveId: 'ob', objectiveTitle: 'Title', objectiveCategory: 'cat', authorVendor: 'google', judgeVendor: 'xai', changedFiles: ['src/a.ts', 5],
    diffLoc: 41, verifyCmd: 'make check', verifyOutput: 'out', judgeSummary: 'good', baseBranch: 'trunk',
  })
  const second = ship(worktree(), tmp(), given, 'two', '--kind', 'tithe', '--json')
  const body = JSON.parse(second.out)
  assert.deepEqual([second.code, body.ok, body.kind, body.branch], [0, true, 'tithe', 'familiar/tithe-ob-two'])
  for (const part of ['--base\ntrunk\n', 'chore(familiar-tithe): Title', 'cat:cat', '(google)', '(xai)', '41 LOC', '`make check`', 'good (out)']) {
    assert.ok(argv().includes(part), part)
  }

  const custom = defaultFamiliarPolicy({ baseBranch: 'dev', verifyCmds: ['just ok'] })
  custom.lanes.author = { ...custom.lanes.author, model: 'gemini', vendor: 'google' }
  const main3 = tmp()
  put(main3, '.familiar/policy.json', JSON.stringify(custom))
  assert.equal(ship(worktree(), main3, meta({ changedFiles: [] }), 'three').code, 0)
  assert.ok(argv().includes('**Author lane:** `google` (google)'))
  assert.ok(argv().includes('(verified clean inside oracle membrane)'))
  assert.ok(argv().includes('--base\ndev\n') && argv().includes('`just ok`'))
  const same = worktree()
  assert.deepEqual(ship(same, same, meta({}), 'four'),
    { code: 1, out: 'ship-pr: FAILED (REFUSED: worktreeDir must be an isolated worktree, not mainRepoDir)\n', err: '' })
  const missing = join(tmp(), 'none.json')
  assert.deepEqual(ship(same, main, missing, 'five'), { code: 1, out: '', err: `REFUSED: meta file missing: ${missing}\n` })
  assert.deepEqual(JSON.parse(ship(same, main, missing, 'five', '--json').out), { ok: false, error: `meta file missing: ${missing}` })
})
