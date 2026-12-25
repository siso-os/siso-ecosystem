// Exact results of the CI-stall detector, its runner probe, the hook installer and the CLI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  detectGitHubRepo, detectLocalVerifiers, evaluateCiStall, isPassiveCiWait, probeRunners, REPO_RE, runPreToolHook, type RunnerFetcher,
} from '../src/ci-stall-guard.ts'
import { capture, timeless, tmp } from './rest-capture.ts'

const none = { matched: false, repoHint: null, reason: null }
const runner = (status: string, labels: string[] = [], busy = false) => ({ name: 'r', status, busy, labels })
const fetch = (...runners: ReturnType<typeof runner>[]): RunnerFetcher => () => ({ ok: true, runners })
const down: RunnerFetcher = () => ({ ok: false, error: 'gh down' })

test('isPassiveCiWait classifies each tool and command exactly', () => {
  const watch = (repoHint: string | null) => ({ matched: true, repoHint, reason: 'watch_pull_request' })
  assert.deepEqual(isPassiveCiWait('watch_pull_request', {}), watch(null))
  assert.deepEqual(isPassiveCiWait('x__watch_pull_request', { repository: 'a/b' }), watch('a/b'))
  assert.deepEqual(isPassiveCiWait('watch_pull_request', { url: 'https://github.com/c/d/pull/2', repository: 'a/b' }), watch('c/d'))
  assert.deepEqual(isPassiveCiWait('watch_pull_request', { url: 7, repository: 'not a repo' }), watch(null))
  assert.deepEqual(isPassiveCiWait('watch_pull_request', { repository: ['a/b'] }), watch(null))
  assert.deepEqual(isPassiveCiWait('unwatch_pull_request', {}), none)
  const gh = (repoHint: string | null, reason = 'gh-watch') => ({ matched: true, repoHint, reason })
  assert.deepEqual(isPassiveCiWait('run_command', { CommandLine: 'gh run watch 3 --repo="a/b"' }), gh('a/b'))
  assert.deepEqual(isPassiveCiWait('Bash', { command: "gh pr checks --watch -R 'a/b'" }), gh('a/b'))
  assert.deepEqual(isPassiveCiWait('Bash', { command: 'sleep 1; gh pr checks 2' }), gh(null, 'sleep-poll'))
  assert.deepEqual(isPassiveCiWait('Bash', { command: 'sleep 1; gh run list' }), gh(null, 'sleep-poll'))
  assert.deepEqual(isPassiveCiWait('Bash', { command: 7, CommandLine: 'gh run watch' }), gh(null))
  for (const command of ['', 'gh pr checks 2', 'sleep 5', 'gh run view 1', 'gh pr checks 2\n--watch', 5]) {
    assert.deepEqual(isPassiveCiWait('Bash', { command }), none, String(command))
  }
  assert.deepEqual(isPassiveCiWait('Edit', { command: 'gh run watch' }), none)
})

test('detectGitHubRepo reads the origin remote of a checkout', () => {
  const dir = tmp()
  assert.equal(detectGitHubRepo(dir), null)
  spawnSync('git', ['init', '-q', dir])
  assert.equal(detectGitHubRepo(dir), null)
  spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme/app.git'])
  assert.equal(detectGitHubRepo(dir), 'acme/app')
  for (const [url, want] of [['git@github.com:a.b/c-d', 'a.b/c-d'], ['https://gitlab.com/a/b.git', null], ['https://github.com/a/b/c', null]] as const) {
    spawnSync('git', ['-C', dir, 'remote', 'set-url', 'origin', url])
    assert.equal(detectGitHubRepo(dir), want, url)
  }
})

test('detectLocalVerifiers lists every verifier in order', () => {
  const dir = tmp()
  assert.deepEqual(capture(() => detectLocalVerifiers(dir)), { value: [], out: '', err: '' })
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"x"}}')
  assert.deepEqual(detectLocalVerifiers(dir), ['npm test'])
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin/ci-run'), '')
  assert.deepEqual(detectLocalVerifiers(dir), ['bin/ci-run --changed'])
  mkdirSync(join(dir, 'ops/ci'), { recursive: true })
  mkdirSync(join(dir, 'ops/ci-v3'))
  mkdirSync(join(dir, 'ops/warm-ci/adir'), { recursive: true })
  writeFileSync(join(dir, 'ops/ci/local-verify.ts'), '')
  writeFileSync(join(dir, 'ops/ci-v3/verify-all.ts'), '')
  for (const [name, mode] of [['a.sh', 0o755], ['b-plain', 0o644], ['z-run', 0o755], ['m-run', 0o755]] as const) {
    writeFileSync(join(dir, 'ops/warm-ci', name), '#!/bin/sh\n')
    chmodSync(join(dir, 'ops/warm-ci', name), mode)
  }
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"verify":"x","test":"y"}}')
  assert.deepEqual(detectLocalVerifiers(dir), [
    'node ops/ci/local-verify.ts --verify-only', 'ops/warm-ci/m-run --mode focus',
    'TZ=UTC node ops/ci-v3/verify-all.ts --mode pr-fast --base origin/main', 'bin/ci-run --changed', 'TZ=UTC npm run verify',
  ])
  writeFileSync(join(dir, 'package.json'), '{nope')
  assert.match(capture(() => detectLocalVerifiers(dir)).err, /^siso: package\.json unreadable: /)
  const bad = tmp()
  mkdirSync(join(bad, 'ops'))
  writeFileSync(join(bad, 'ops/warm-ci'), 'a file, not a folder')
  assert.equal(capture(() => detectLocalVerifiers(bad)).err, '') // ENOTDIR counts as absent
})

test('probeRunners summarises, caches and reports failures', () => {
  assert.deepEqual([REPO_RE.test('a/b'), REPO_RE.test('a/b/c'), REPO_RE.test('x a/b'), REPO_RE.test('a/b ')], [true, false, false, false])
  const zero = { total: 0, online: 0, busy: 0, offline: 0, onlineLabels: [], cached: false }
  assert.deepEqual(probeRunners('bad', { fetcher: down }), { ok: false, repo: 'bad', ...zero, error: 'invalid repo name' })
  const dir = join(tmp(), 'cache')
  const file = join(dir, 'a__b.json')
  assert.deepEqual(probeRunners('a/b', { cacheDir: dir, fetcher: down }), { ok: false, repo: 'a/b', ...zero, error: 'gh down' })
  assert.equal(existsSync(file), false)
  const runners = [runner('online', ['z', 'b'], true), runner('online', ['b', 'a']), runner('offline', ['q'], true)]
  const sum = { ok: true, repo: 'a/b', total: 3, online: 2, busy: 1, offline: 1, onlineLabels: ['a', 'b', 'z'], cached: false }
  assert.deepEqual(probeRunners('a/b', { cacheDir: dir, ttlSec: 0, fetcher: fetch(...runners) }), sum)
  assert.equal(existsSync(file), false)
  assert.deepEqual(probeRunners('a/b', { cacheDir: dir, fetcher: fetch(...runners) }), sum)
  assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify({ repo: 'a/b', runners })}\n`)
  assert.deepEqual(probeRunners('a/b', { cacheDir: dir, fetcher: down }), { ...sum, cached: true })
  assert.equal(probeRunners('a/b', { cacheDir: dir, ttlSec: 0, fetcher: down }).ok, false)
  const age = (sec: number) => { const t = new Date(Date.now() - sec * 1000); utimesSync(file, t, t) }
  age(50)
  assert.equal(probeRunners('a/b', { cacheDir: dir, fetcher: down }).cached, true)
  age(90)
  assert.equal(probeRunners('a/b', { cacheDir: dir, fetcher: down }).ok, false)
  assert.equal(probeRunners('a/b', { cacheDir: dir, ttlSec: 200, fetcher: down }).cached, true)
  age(-100) // a cache stamped well in the future is not trusted
  assert.equal(probeRunners('a/b', { cacheDir: dir, fetcher: down }).ok, false)
})

test('a damaged or unwritable cache is refetched and reported', () => {
  const dir = tmp()
  const file = join(dir, 'a__b.json')
  for (const bad of [{ name: 1 }, { status: 1 }, { busy: 'no' }, { labels: [1] }]) {
    writeFileSync(file, JSON.stringify({ runners: [{ ...runner('online'), ...bad }] }))
    const rep = capture(() => probeRunners('a/b', { cacheDir: dir, fetcher: fetch() }))
    assert.deepEqual([rep.value.cached, rep.value.total, rep.err], [false, 0, ''], JSON.stringify(bad))
  }
  writeFileSync(file, '{nope')
  assert.match(capture(() => probeRunners('a/b', { cacheDir: dir, fetcher: fetch() })).err, /^siso: runner cache unreadable, refetching: /)
  const blocked = join(dir, 'a__b.json', 'sub')
  const rep = capture(() => probeRunners('a/b', { cacheDir: blocked, fetcher: fetch() }))
  assert.equal(rep.value.ok, true)
  assert.match(rep.err, /^siso: runner cache not written: /)
})

test('the default fetcher maps the gh reply', () => {
  const dir = tmp()
  const saved = process.env['PATH']
  const gh = (body: string) => { writeFileSync(join(dir, 'gh'), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, 'gh'), 0o755) }
  const probe = () => probeRunners('a/b', { cacheDir: join(dir, 'c'), ttlSec: 0 })
  const reply = (value: unknown) => gh(`[ "$1 $2" = "api repos/a/b/actions/runners" ] || exit 9\nprintf '%s' '${JSON.stringify(value)}'`)
  try {
    process.env['PATH'] = dir
    reply({ runners: [{ name: 'x', status: 'online', busy: 1, labels: [{ name: 'fast' }, { name: 3 }, 'no'] }, { labels: null }, 'junk'] })
    assert.deepEqual(probe(), { ok: true, repo: 'a/b', total: 2, online: 1, busy: 1, offline: 1, onlineLabels: ['fast'], cached: false })
    const cached = probeRunners('a/b', { cacheDir: join(dir, 'c2') })
    assert.equal(cached.total, 2)
    assert.equal(readFileSync(join(dir, 'c2/a__b.json'), 'utf8'), `${JSON.stringify({ repo: 'a/b', runners: [
      { name: 'x', status: 'online', busy: true, labels: ['fast'] }, { name: '', status: 'offline', busy: false, labels: [] },
    ] })}\n`)
    reply({})
    assert.deepEqual([probe().ok, probe().total], [true, 0])
    reply({ runners: 'many' })
    assert.equal(probe().error, 'gh reply: runners is not a list')
    gh("printf 'not json'")
    assert.equal(probe().ok, false)
    gh('echo "  HTTP 403  " >&2; exit 1')
    assert.equal(probe().error, 'HTTP 403')
    gh(`printf '%s' '${'e'.repeat(200)}' >&2; exit 1`)
    assert.equal(probe().error, 'e'.repeat(160))
    gh('exit 3')
    assert.equal(probe().error, 'gh exit 3')
    process.env['PATH'] = join(dir, 'empty')
    assert.equal(probe().error, 'spawnSync gh ENOENT')
  } finally { process.env['PATH'] = saved }
})

const advisory = (reason: string, hint: string) =>
  `[SISO CI-STALL GUARD] ${reason}. Don't sit idle. Never merge on red; if main is red, fix main first. Green means GitHub's required checks passed on ` +
  `the exact head. Verify locally meanwhile (${hint}); see ~/.siso/SUPERCHARGED.md.`

test('evaluateCiStall gives the whole verdict for each situation', () => {
  const cwd = tmp()
  const ev = (fetcher: RunnerFetcher, label?: string) => evaluateCiStall({ repo: 'a/b', label, cwd, ttlSec: 0, fetcher })
  const stalled = ev(fetch(runner('offline'), runner('offline')))
  const reason = '0/2 self-hosted runners online for a/b'
  assert.deepEqual(timeless(stalled), {
    schema: 'siso.cast-abi/1', ok: false, exitCode: 1, scriptId: 'siso-ci-stall-guard', repo: 'a/b', label: null, stalled: true, reason,
    runnerProbe: { ok: true, repo: 'a/b', total: 2, online: 0, busy: 0, offline: 2, onlineLabels: [], cached: false }, localVerifiers: [],
    advisory: advisory(reason, 'TZ=UTC npm run verify'), tokens: 0, costUsd: 0,
  })
  const pick = (e: ReturnType<typeof ev>) => [e.ok, e.exitCode, e.stalled, e.reason, e.advisory, e.label]
  const fine = [true, 0, false, 'runners-online', null]
  assert.deepEqual(pick(ev(fetch())), [...fine, null])
  assert.deepEqual(pick(ev(fetch(runner('online', ['gpu'])), ' gpu ')), [...fine, 'gpu'])
  assert.deepEqual(pick(ev(fetch(runner('online')), '  ')), [...fine, null])
  assert.deepEqual(pick(ev(down)), [true, 0, false, 'probe-unavailable: gh down', null, null])
  assert.equal(ev(() => ({ ok: false }) as never).reason, 'probe-unavailable: unknown')
  const missing = '0 online runners match label "gpu" for a/b'
  assert.deepEqual(pick(ev(fetch(), 'gpu')), [false, 1, true, missing, advisory(missing, 'TZ=UTC npm run verify'), 'gpu'])
  mkdirSync(join(cwd, 'ops/ci'), { recursive: true })
  mkdirSync(join(cwd, 'bin'))
  writeFileSync(join(cwd, 'ops/ci/local-verify.ts'), '')
  writeFileSync(join(cwd, 'bin/ci-run'), '')
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"verify":"x"}}')
  assert.equal(ev(fetch(), 'gpu').advisory, advisory(missing, 'node ops/ci/local-verify.ts --verify-only | bin/ci-run --changed'))
})

test('runPreToolHook speaks only for a stalled wait on a known repo', () => {
  const cwd = tmp()
  const opts = { cwd, ttlSec: 0, fetcher: fetch(runner('offline')) }
  const call = (payload: unknown, o = opts) => runPreToolHook(JSON.stringify(payload), o)
  const wait = { tool_name: 'Bash', tool_input: { command: 'gh run watch -R a/b' } }
  const reason = '0/1 self-hosted runners online for a/b'
  assert.equal(call(wait), JSON.stringify(
    { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: advisory(reason, 'TZ=UTC npm run verify') } }))
  assert.equal(call(wait, { ...opts, fetcher: fetch(runner('online')) }), null)
  assert.equal(call({ tool_name: 'Bash', tool_input: { command: 'gh run watch' } }), null)
  assert.equal(call({ tool_name: 'watch_pull_request' }), null)
  assert.equal(call({ tool_name: 'watch_pull_request', tool_input: 'x' }), null)
  assert.equal(call({ tool_input: wait.tool_input }), null)
  assert.equal(runPreToolHook('{', opts), null)
  const repo = tmp()
  spawnSync('git', ['init', '-q', repo])
  spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/c/d'])
  assert.match(call({ tool_name: 'watch_pull_request', cwd: repo }) ?? '', /online for c\/d\./)
  assert.match(call({ tool_name: 'watch_pull_request', cwd: '' }, { ...opts, cwd: repo }) ?? '', /online for c\/d\./)
})
