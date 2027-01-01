// What the queue did not measure is found, told and, under the bar, written up; the job that writes is played as it stands in its workflow.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fakeBin, git, makeTmp, put, ROOT } from '../../test-support/harness.ts'
import { due, landedMain, tell } from './mutants.api.ts'

const at = (f: string): string => readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8')
const SHA = 'a'.repeat(40), STOOD = { sha: SHA, number: 7, head: 'b'.repeat(40), run: 70 }

/** The report of one share: a line of a.ts for each status. */
function share(dir: string, name: string, statuses: readonly string[], from = 1, [index, count, whole] = [1, 1, statuses.length]): string {
  const mutants = statuses.map((status, i) => ({ id: `m${from + i}`, kind: 'line', file: 'a.ts', line: from + i, place: i + 1, original: `x${i}`,
    mutated: `y${i} @cam`, status, killedBy: null, ms: 1 }))
  const plan = { suppressed: {}, changedTsLines: mutants.length, testLines: 0, otherLines: 0, noOperator: 0, deleted: 0, capped: 0, missed: 0,
    seed: '', unsafe: [], stale: 0 }
  put(dir, { [name]: JSON.stringify({ schema: 'siso.diff-mutants/1', mode: 'base', base: 'x', head: 'y', threshold: 80, ok: true, score: 100,
    shard: { index, count, mutants: whole }, plan, counts: {}, baseline: { tests: [], ms: 1 }, mutants }) })
  return join(dir, name)
}

test('what landed is due until it is measured, and what the queue measured is asked about once', async (t) => {
  const repo = makeTmp(t, 'due'), run = (...a: string[]): string => git(repo, ...a).trim(), asked: string[] = []
  run('init', '-q', '-b', 'main', '.')
  const shas = ['a (#1)', 'b (#2)', 'c (#3)', 'd (#4)'].map((title) => {
    run('commit', '-q', '--allow-empty', '-m', title)
    return run('rev-parse', 'HEAD')
  })
  // #1 the queue measured, #2 and #3 it did not, #4 has no run.
  const ask = async (path: string): Promise<string | null> => {
    asked.push(path)
    const sha = /merge_group&head_sha=(\w+)/.exec(path)?.[1], id = Number(/^actions\/runs\/(\d+)/.exec(path)?.[1])
    if (sha) return JSON.stringify({ workflow_runs: sha === shas[3] ? [] : [{ id: shas.indexOf(sha) + 1, conclusion: 'success' }] })
    const job = id === 1 ? { name: 'queue-mutants (1/1)', conclusion: 'success' } : { name: 'queue-mutants', conclusion: 'skipped' }
    if (id) return JSON.stringify({ jobs: [job] })
    return null
  }
  const done = new Set([shas[2] ?? ''])
  assert.deepEqual((await due(repo, done, ask)).map((d) => [d.sha, d.number]), [[shas[1], 2]])
  assert.deepEqual([...done], [shas[2], shas[0]])
  asked.length = 0
  await due(repo, done, ask)
  assert.ok(!asked.some((p) => p.includes(shas[0] ?? '?') || p.includes(shas[2] ?? '?')))
  for (const conclusion of ['failure', null]) {
    const pending = new Set<string>()
    await due(repo, pending, async (path) => path.includes('/jobs?')
      ? JSON.stringify({ jobs: [{ name: 'queue-mutants (1/2)', conclusion: 'success' }, { name: 'queue-mutants (2/2)', conclusion }] })
      : ask(path))
    assert.equal(pending.size, 0)
  }
  await assert.rejects(due(repo, new Set(), async () => null), /no answer/)
})

test('a landing is told beside what its pull request saw: under the bar as an issue, another verdict on a line as a note', (t) => {
  const dir = makeTmp(t, 'tell'), killed = ['killed', 'killed', 'killed', 'killed', 'killed']
  const good = tell(STOOD, [share(dir, 'm.json', ['survived', ...killed.slice(1)])], [share(dir, 'r.json', killed, 40)])
  assert.deepEqual([good.state, good.body, good.description], ['success', '', '4 of 5 caught, 80%; 1 line(s) other than on its pull request'])
  assert.deepEqual(good.differ, ['- `a.ts:1` killed on the pull request, survived on main'])
  const bad = tell(STOOD, [share(dir, 'm.json', ['survived', 'survived', 'killed'])], [])
  assert.deepEqual([bad.state, bad.title], ['failure', 'The mutants of #7 on main'])
  for (const part of [SHA, 'run 70', '`a.ts:1` survived: `y0 @cam`', '`a.ts:2`', 'under the bar of 80%', '`ONCE`']) assert.ok(bad.body.includes(part), part)
  assert.ok(!bad.body.includes('a.ts:3'))
  const none = tell({ ...STOOD, run: 0 }, [], [])
  assert.equal(none.state, 'error')
  assert.match(none.body, /^not measured: /)
  const routine = tell({ ...STOOD, run: 0 }, [share(dir, 'n.json', Array.from({ length: 30 }, () => 'survived'))], [])
  assert.match(routine.body, /neither its pull request nor the queue measured it/)
  assert.deepEqual([routine.body.match(/survived: /g)?.length, routine.unnoticed?.length], [25, 30])
  assert.match(routine.body, /and 5 more, in told\.json/)
})

/** `gh api` as far as the job uses it. */
const GH = `const { appendFileSync, readFileSync } = require('node:fs')
const a = process.argv.slice(2), dir = process.env.HUB
if (a[1].includes('/issues?')) process.stdout.write(readFileSync(dir + '/hub.json'))
else if (a[1].startsWith('repos/me/tool/issues/5/comments?')) process.stdout.write(readFileSync(dir + '/comments.json'))
else if (/^repos.me.tool.issues(.5.comments)?$/.test(a[1]) && a[2] === '--input') {
  appendFileSync(dir + '/opened', JSON.stringify({ to: a[1].slice(14), ...JSON.parse(readFileSync(a[3], 'utf8')) }) + '\\n')
}
else process.exit(9)`

async function landed(t: TestContext, statuses: readonly string[], expectedExit: number, tells = 0):
  Promise<{ dir: string; done: string; opened: () => unknown[] }> {
  const dir = makeTmp(t, 'landed'), out: string[] = [], late = { ...STOOD, sha: 'c'.repeat(40), number: 8 }
  put(dir, { 'landed.json': JSON.stringify([STOOD, late]), 'done.json': '["old"]' })
  share(join(dir, 'main', SHA), '0.json', statuses)
  assert.equal(await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null), expectedExit)
  put(dir, { 'told.json': out.join('\n'), 'hub.json': '[]', 'comments.json': '[]', 'gh.cjs': GH })
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'gh.cjs')}" "$@"\n`, { mode: 0o755 })
  const flow = at('landed-mutants.yml'), job = flow.slice(flow.indexOf('\n  tell:')), mark = '        run: |\n'
  const script = job.slice(job.indexOf(mark) + mark.length).split('\n').map((l) => l.slice(10)).join('\n')
  const opened = (): unknown[] => {
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { TZ: 'UTC', PATH: `${dir}:${process.env['PATH'] ?? ''}`, HUB: dir,
      GITHUB_REPOSITORY: 'me/tool', GITHUB_SERVER_URL: 'https://hub', GITHUB_RUN_ID: '9' } })
    assert.equal(r.status, tells, r.stderr)
    const file = join(dir, 'opened')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l): unknown => JSON.parse(l)) : []
  }
  return { dir, done: readFileSync(join(dir, 'done.json'), 'utf8'), opened }
}

const ISSUE = { number: 5, title: 'Changes on main whose tests notice too little', body: 'Run: https://hub/me/tool/actions/runs/8' }
interface Said { to: string; title?: string; body: string }

test('a landing under the bar is told once in one issue, with its lines and its commit, and is done; one at the bar tells nothing', async (t) => {
  const red = await landed(t, ['survived', 'killed'], 1), [issue, ...more] = red.opened() as Said[]
  assert.deepEqual([more.length, issue?.to, issue?.title], [0, 'issues', ISSUE.title])
  assert.match(issue?.body ?? '', /^Run: https:\/\/hub\/me\/tool\/actions\/runs\/9\n\n## The mutants of #7 on main\n\n1 of 2 caught, 50%[^]*`a\.ts:1` survived/)
  assert.ok(issue?.body.includes(SHA))
  assert.equal(red.done, JSON.stringify(['old', SHA]), 'a commit does not change: measured once is enough')
  const green = await landed(t, ['killed', 'killed'], 0)
  assert.equal(green.done, JSON.stringify(['old', SHA]), 'the landing that had no time stays due')
  assert.deepEqual(green.opened(), [])
})

test('an open issue gets a comment, and a run that starts again writes nothing twice', async (t) => {
  const red = await landed(t, ['survived'], 1), pull = { ...ISSUE, number: 4, pull_request: {} }
  put(red.dir, { 'hub.json': JSON.stringify([{ number: 3, title: 'another', body: '' }, pull, ISSUE]) })
  const said = red.opened() as Said[]
  assert.deepEqual(said.map((s) => [s.to, s.title]), [['issues/5/comments', undefined]])
  put(red.dir, { 'comments.json': JSON.stringify([{ body: said[0]?.body }]) })
  assert.equal(red.opened().length, 1)
  put(red.dir, { 'comments.json': '[]', 'hub.json': JSON.stringify([{ ...ISSUE, body: said[0]?.body }]) })
  assert.equal(red.opened().length, 1, 'or when this run opened the issue')
})

test('PLANTED: what could not be measured stays due and turns the run red, without a word in the issue', async (t) => {
  const none = await landed(t, ['killed'], 0, 1)
  put(none.dir, { 'told.json': JSON.stringify([tell(STOOD, [], [])]) })
  assert.deepEqual(none.opened(), [])
})

test('main measures with the tools the queue measures with', () => {
  const parts = (text: string): string[] => [...text.matchAll(/bash \.github\/ci-tools\.sh (\w+)/g)].map((m) => m[1] ?? '')
  const queue = /^ {2}queue-mutants:\n(?:(?: {4}.*)?\n)+/m.exec(at('verify.yml'))?.[0] ?? '', steps = [...queue.matchAll(/- \*(\w+-tools)$/gm)].map((m) => m[1])
  const named = steps.flatMap((s) => parts(new RegExp(`- &${s}\\n(?: {8}.*\\n)+`).exec(at('verify.yml'))?.[0] ?? ''))
  assert.ok(named.length > 1)
  assert.deepEqual(parts(at('landed-mutants.yml')), named)
})

test('each checkout supplies its own changed TypeScript files before invoking grouped tests', (t) => {
  const repo = makeTmp(t, 'landed-files'), tmp = makeTmp(t, 'landed-work')
  git(repo, 'init', '-q')
  const commit = (message: string): string => {
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', message)
    return git(repo, 'rev-parse', 'HEAD').trim()
  }
  put(repo, { 'package-lock.json': {}, 'gone.ts': 'old', 'bin/siso-diff-mutants.ts': `
    import { readFileSync } from 'node:fs'
    const files = readFileSync('.pr-files', 'utf8'), at = process.argv.indexOf('--shard') + 1
    if (files.includes('red.ts')) process.exit(2)
    if (files.includes('slow.ts')) process.exit(124)
    const few = process.argv.indexOf('--max-mutants')
    console.log(files + process.argv[at] + ' ' + process.argv.includes('--test-cmd') + (few < 0 ? '' : ' ' + process.argv[few + 1]))
  ` })
  commit('base')
  git(repo, 'rm', '-q', 'gone.ts')
  put(repo, { 'packages/contract/a.ts': 'change', 'view.tsx': 'view', 'notes.md': 'notes' })
  const first = commit('contract')
  put(repo, { 'other.ts': 'other' })
  const second = commit('other')
  put(repo, { 'red.ts': 'red' })
  const third = commit('red')
  put(repo, { 'slow.ts': 'slow' })
  const fourth = commit('slow')
  put(repo, { 'few.ts': 'few' })
  const fifth = commit('few')
  put(tmp, { 'landed/landed.json': [{ sha: first }, { sha: second }, { sha: third }, { sha: fourth }, { sha: fifth, draw: 100 }] })
  fakeBin(tmp, 'npm', 'exit 0')
  const flow = at('landed-mutants.yml'), start = flow.indexOf('        run: |\n', flow.indexOf('name: Measure this share'))
  const script = flow.slice(start, flow.indexOf('      - uses: ', start)).split('\n').slice(1).join('\n')
  const r = spawnSync('bash', ['-e', '-c', script], { cwd: repo, encoding: 'utf8', env: { TZ: 'UTC', PATH: `${tmp}:${process.env['PATH'] ?? ''}`,
    RUNNER_TEMP: tmp, GITHUB_WORKSPACE: repo, SHARE: '2', SHARES: '6', NM_CACHE_HIT: 'false' } })
  assert.equal(r.status, 0, r.stderr)
  const result = (sha: string): string => readFileSync(join(tmp, 'landed/main', sha, '2-of-6.json'), 'utf8')
  assert.equal(result(first), 'packages/contract/a.ts\nview.tsx\n2/6 true\n')
  assert.equal(result(second), 'other.ts\n2/6 false\n')
  assert.deepEqual(readdirSync(join(tmp, 'landed/main', third)), ['2-of-6.failed'], 'a share that could not be measured is handed over as that')
  const failed = (sha: string): string => readFileSync(join(tmp, 'landed/main', sha, '2-of-6.failed'), 'utf8')
  assert.deepEqual([failed(third), failed(fourth)], ['could not be measured\n', 'out of time\n'], 'timeout(1) exits 124')
  assert.equal(result(fifth), 'few.ts\n2/6 false 100\n', 'what ran out of time before has fewer lines drawn')
})

test('a landing is told when every machine had its share, stays due while one had no time, and is red when one could not measure it', async (t) => {
  const dir = makeTmp(t, 'landed-shares'), out: string[] = [], all = ['a', 'b', 'c'].map((c, i) => ({ ...STOOD, sha: c.repeat(40), number: i + 1 }))
  const [whole, part, broken] = all.map((l) => join(dir, 'main', l.sha))
  put(dir, { 'landed.json': all })
  for (const i of [1, 2, 3]) share(whole ?? '', `${i}-of-3.json`, ['killed'], i, [i, 3, 3])
  for (const i of [1, 3]) for (const at of [part, broken]) share(at ?? '', `${i}-of-3.json`, ['killed'], i, [i, 3, 3])
  put(broken ?? '', { '2-of-3.failed': 'could not be measured' })
  assert.equal(await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null), 1)
  const told = JSON.parse(out.join('')) as { sha: string; state: string; description: string }[]
  assert.deepEqual(told.map((l) => [l.sha[0], l.state]), [['a', 'success'], ['c', 'error']])
  assert.match(told[0]?.description ?? '', /^3 of 3 caught/)
  assert.equal(readFileSync(join(dir, 'done.json'), 'utf8'), JSON.stringify([all[0]?.sha]))
})

test('a baseline that every machine finds red by one test is told once and done; anything else stays due', async (t) => {
  const repo = makeTmp(t, 'landed-red'), tmp = makeTmp(t, 'landed-red-work'), dir = join(tmp, 'landed')
  git(repo, 'init', '-q')
  put(repo, { 'package-lock.json': {}, 'a.ts': 'a', 'bin/siso-diff-mutants.ts': `
    console.error('diff-mutants: baseline is red (' + process.env.HOW + ') for a.test.ts: fix the tests before measuring mutants\\n' + process.env.NAME)
    process.exit(2)
  `, 'bin/siso-one-pass.ts': 'process.exit(Number(process.env.NO_ENGINE ?? 0))' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  git(repo, 'commit', '-qm', 'landed', '--allow-empty')
  const sha = git(repo, 'rev-parse', 'HEAD').trim()
  fakeBin(tmp, 'npm', 'exit 0')
  const flow = at('landed-mutants.yml'), start = flow.indexOf('        run: |\n', flow.indexOf('name: Measure this share'))
  const script = flow.slice(start, flow.indexOf('      - uses: ', start)).split('\n').slice(1).join('\n')
  const measured = async (machines: readonly Record<string, string>[]): Promise<{ told: string; done: string }> => {
    rmSync(dir, { recursive: true, force: true })
    put(tmp, { 'landed/landed.json': [{ ...STOOD, sha }] })
    for (const [i, env] of machines.entries()) {
      const r = spawnSync('bash', ['-c', script], { cwd: repo, encoding: 'utf8', env: { TZ: 'UTC', PATH: `${tmp}/bin:${process.env['PATH']}`,
        RUNNER_TEMP: tmp, SHARE: String(i + 1), SHARES: '2', NM_CACHE_HIT: 'false', NM_KEY: '', HOW: 'exit 1', NAME: 'a loop stops', ...env } })
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stderr, /baseline is red/, 'the log still says why')
    }
    const out: string[] = []
    await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null)
    return { told: out.join(''), done: readFileSync(join(dir, 'done.json'), 'utf8') }
  }
  const red = await measured([{}, {}])
  assert.match(red.told, /"state":"failure","description":"not measured: its own tests are red at that commit on every machine, first `a loop stops`"/)
  assert.equal(red.done, JSON.stringify([sha]))
  const others: readonly (readonly Record<string, string>[])[] = [[{}, { NAME: 'another test' }], [{ HOW: 'timed out' }, { HOW: 'timed out' }],
    [{ HOW: 'exit signal' }, { HOW: 'exit signal' }], [{ NO_ENGINE: '1' }, { NO_ENGINE: '1' }], [{ NAME: '' }, { NAME: '' }], [{}]]
  for (const machines of others) {
    const due = await measured(machines)
    assert.deepEqual([/"state":"(\w+)"/.exec(due.told)?.[1], due.done], ['error', '[]'], JSON.stringify(machines))
  }
})

test('what ran out of time stays due and red, and each next run draws a quarter of its lines, never fewer than 25', async (t) => {
  const dir = makeTmp(t, 'landed-late'), other = { ...STOOD, sha: 'd'.repeat(40), number: 9 }, waits = { ...STOOD, sha: 'e'.repeat(40), number: 10 }
  put(dir, { 'landed.json': [STOOD, other, waits], 'draws.json': { [waits.sha]: 100, gone: 100 },
    [`main/${SHA}/1-of-2.failed`]: 'out of time\n', [`main/${other.sha}/1-of-2.failed`]: 'could not be measured\n' })
  const tells = async (): Promise<string> => {
    const out: string[] = []
    await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null)
    return out.join('')
  }
  const draws = (): unknown => JSON.parse(readFileSync(join(dir, 'draws.json'), 'utf8'))
  for (const next of [100, 25, 25]) {
    assert.match(await tells(), /"state":"error"/)
    assert.deepEqual(draws(), { [SHA]: next, [waits.sha]: 100 }, 'one that broke is no slower for it, and one that waits keeps its draw')
    assert.equal(readFileSync(join(dir, 'done.json'), 'utf8'), '[]')
  }
  rmSync(join(dir, 'main', SHA), { recursive: true })
  share(join(dir, 'main', SHA), '1-of-1.json', ['killed'])
  await tells()
  assert.deepEqual(draws(), { [waits.sha]: 100 }, 'once measured it is done')
})

test('the list says how many lines to draw of what ran out of time, and forgets a draw that says nonsense', async (t) => {
  const repo = makeTmp(t, 'draw-repo'), dir = makeTmp(t, 'draw-list'), out: string[] = []
  git(repo, 'init', '-q', '-b', 'main', '.')
  const [late, fresh, odd] = ['a (#1)', 'b (#2)', 'c (#3)'].map((title) => {
    git(repo, 'commit', '-q', '--allow-empty', '-m', title)
    return git(repo, 'rev-parse', 'HEAD').trim()
  })
  put(dir, { 'draws.json': { [late ?? '']: 100, [odd ?? '']: '1; true' } })
  const ask = async (path: string): Promise<string> => JSON.stringify(path.includes('merge_group')
    ? { workflow_runs: [{ id: 1, conclusion: 'success' }] } : { jobs: [{ name: 'queue-mutants', conclusion: 'skipped' }] })
  assert.equal(await landedMain(repo, ['--landed', 'list', dir], { out: (s) => out.push(s), err: () => {} }, ask), 0)
  const found = JSON.parse(out.join('')) as { sha: string; draw?: number }[]
  assert.deepEqual(found.map((l) => [l.sha, l.draw]), [[late, 100], [fresh, undefined], [odd, undefined]])
})

test('missing or empty reports fail the gate and only a successful sibling enters done.json', async (t) => {
  const dir = makeTmp(t, 'landed-error'), other = { ...STOOD, sha: 'd'.repeat(40), number: 9 }, out: string[] = []
  put(dir, { 'landed.json': [STOOD, other], [`main/${SHA}/log`]: 'baseline failed' })
  share(join(dir, 'main', other.sha), '0.json', ['killed'])
  const code = await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null)
  assert.equal(code, 1)
  assert.match(out.join(''), /"state":"error","description":"not measured: no report to merge"/)
  assert.equal(readFileSync(join(dir, 'done.json'), 'utf8'), JSON.stringify([other.sha]))
})

test('the grouped runner diagnoses a missing or empty list and propagates a planted test failure', (t) => {
  const dir = makeTmp(t, 'mutation-group'), workspace = makeTmp(t, 'changed-files')
  const run = () => spawnSync('bash', [join(ROOT, '.github/mutation-tests.sh'), join(ROOT, 'packages/teeth/strict-test-assert.ts'), 'a.test.ts'],
    { cwd: dir, encoding: 'utf8', env: { TZ: 'UTC', PATH: process.env['PATH'], GITHUB_WORKSPACE: workspace } })
  const missing = run()
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /missing.*\.pr-files/)
  for (const list of ['', '\n']) {
    put(workspace, { '.pr-files': list })
    const empty = run()
    assert.equal(empty.status, 2)
    assert.match(empty.stderr, /empty.*\.pr-files/)
  }
  put(workspace, { '.pr-files': 'a.ts\n' })
  put(dir, { 'a.test.ts': "import { test } from 'node:test'\ntest('control', () => {})" })
  const control = run()
  assert.equal(control.status, 0, control.stderr)
  put(dir, { 'a.test.ts': "import { test } from 'node:test'\ntest('planted failure', () => { throw new Error('red') })" })
  const planted = run()
  assert.equal(planted.status, 1, planted.stderr)
  assert.match(planted.stdout, /not ok 1 - planted failure/)
})
