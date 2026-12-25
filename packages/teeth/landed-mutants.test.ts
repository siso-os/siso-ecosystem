// What the queue did not measure is found, told and, under the bar, written up; the job that writes is played as it stands in its workflow.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { due, landedMain, tell } from './mutants.api.ts'

const at = (f: string): string => readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8')
const SHA = 'a'.repeat(40), STOOD = { sha: SHA, number: 7, head: 'b'.repeat(40), run: 70 }

/** The report of one share: a line of a.ts for each status. */
function share(dir: string, name: string, statuses: readonly string[], from = 1): string {
  const mutants = statuses.map((status, i) => ({ id: `m${i}`, kind: 'line', file: 'a.ts', line: from + i, place: i + 1, original: `x${i}`,
    mutated: `y${i} @cam`, status, killedBy: null, ms: 1 }))
  const plan = { suppressed: {}, changedTsLines: mutants.length, testLines: 0, otherLines: 0, noOperator: 0, deleted: 0, capped: 0, missed: 0,
    seed: '', unsafe: [], stale: 0 }
  put(dir, { [name]: JSON.stringify({ schema: 'siso.diff-mutants/1', mode: 'base', base: 'x', head: 'y', threshold: 80, ok: true, score: 100,
    shard: { index: 1, count: 1, mutants: mutants.length }, plan, counts: {}, baseline: { tests: [], ms: 1 }, mutants }) })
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
    if (sha) return JSON.stringify({ workflow_runs: sha === shas[3] ? [] : [{ id: shas.indexOf(sha) + 1 }] })
    const job = id === 1 ? { name: 'queue-mutants (1/2)', conclusion: 'success' } : { name: 'queue-mutants', conclusion: 'skipped' }
    if (id) return JSON.stringify({ jobs: [job] })
    return null
  }
  const done = new Set([shas[2] ?? ''])
  assert.deepEqual((await due(repo, done, ask)).map((d) => [d.sha, d.number]), [[shas[1], 2]])
  assert.deepEqual([...done], [shas[2], shas[0]])
  asked.length = 0
  await due(repo, done, ask)
  assert.ok(!asked.some((p) => p.includes(shas[0] ?? '?') || p.includes(shas[2] ?? '?')))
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
})

/** `gh api` as far as the job uses it. */
const GH = `const { appendFileSync, readFileSync } = require('node:fs')
const a = process.argv.slice(2), dir = process.env.HUB
if (a[1].includes('/issues?')) process.stdout.write(readFileSync(dir + '/hub.json'))
else if (a[1] === 'repos/me/tool/issues' && a[2] === '--input') appendFileSync(dir + '/opened', readFileSync(a[3], 'utf8') + '\\n')
else process.exit(9)`

async function landed(t: TestContext, statuses: readonly string[]): Promise<{ dir: string; done: string; opened: () => unknown[] }> {
  const dir = makeTmp(t, 'landed'), out: string[] = [], late = { ...STOOD, sha: 'c'.repeat(40), number: 8 }
  put(dir, { 'landed.json': JSON.stringify([STOOD, late]), 'done.json': '["old"]' })
  share(join(dir, 'main', SHA), '0.json', statuses)
  assert.equal(await landedMain(dir, ['--landed', 'tell', dir], { out: (s) => out.push(s), err: () => {} }, async () => null), 0)
  put(dir, { 'told.json': out.join('\n'), 'hub.json': '[]', 'gh.cjs': GH })
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'gh.cjs')}" "$@"\n`, { mode: 0o755 })
  const flow = at('landed-mutants.yml'), job = flow.slice(flow.indexOf('\n  tell:')), mark = '        run: |\n'
  const script = job.slice(job.indexOf(mark) + mark.length).split('\n').map((l) => l.slice(10)).join('\n')
  const opened = (): unknown[] => {
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: `${dir}:${process.env['PATH'] ?? ''}`, HUB: dir,
      GITHUB_REPOSITORY: 'me/tool', GITHUB_SERVER_URL: 'https://hub', GITHUB_RUN_ID: '9' } })
    assert.equal(r.status, 0, r.stderr)
    const file = join(dir, 'opened')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l): unknown => JSON.parse(l)) : []
  }
  return { dir, done: readFileSync(join(dir, 'done.json'), 'utf8'), opened }
}

test('a landing under the bar on main opens one issue, with its lines and its commit; one at the bar opens none', async (t) => {
  const red = await landed(t, ['survived', 'killed']), [issue, ...more] = red.opened() as { title: string; body: string }[]
  assert.equal(more.length, 0)
  assert.equal(issue?.title, 'The mutants of #7 on main')
  assert.match(issue.body, /^https:\/\/hub\/me\/tool\/actions\/runs\/9\n\n1 of 2 caught, 50%[^]*`a\.ts:1` survived/)
  assert.ok(issue.body.includes(SHA))
  assert.equal(red.done, JSON.stringify(['old', SHA]), 'the landing that had no time stays due')
  assert.deepEqual((await landed(t, ['killed', 'killed'])).opened(), [])
})

test('a run that starts again opens no second issue', async (t) => {
  const red = await landed(t, ['survived'])
  assert.equal(red.opened().length, 1)
  put(red.dir, { 'hub.json': JSON.stringify([{ title: 'The mutants of #7 on main' }]) })
  assert.equal(red.opened().length, 1)
})

test('main measures with the tools the queue measures with', () => {
  const parts = (text: string): string[] => [...text.matchAll(/bash \.github\/ci-tools\.sh (\w+)/g)].map((m) => m[1] ?? '')
  const queue = /^ {2}queue-mutants:\n(?:(?: {4}.*)?\n)+/m.exec(at('verify.yml'))?.[0] ?? '', steps = [...queue.matchAll(/- \*(\w+-tools)$/gm)].map((m) => m[1])
  const named = steps.flatMap((s) => parts(new RegExp(`- &${s}\\n(?: {8}.*\\n)+`).exec(at('verify.yml'))?.[0] ?? ''))
  assert.ok(named.length > 1)
  assert.deepEqual(parts(at('landed-mutants.yml')), named)
})
