// The pr-preflight and repo-xray buttons, run as the CLIs they are, against a git repository with known contents.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { untimed } from './forge-capture.ts'
import { mkTmp } from './helpers.ts'

const PREFLIGHT = join(import.meta.dirname, '../src/forge/buttons/pr-preflight.ts')
const XRAY = join(import.meta.dirname, '../src/forge/buttons/repo-xray.ts')
const ENV: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: undefined, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@local', GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z' }
const cast = (bin: string, args: string[], cwd: string) => {
  const r = spawnSync(process.execPath, ['--no-warnings', bin, ...args], { cwd, env: ENV, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
const put = (dir: string, rel: string, body: string | Buffer) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body)
}
function repo(branch = 'main'): string {
  const dir = mkTmp('siso-btn-')
  git(dir, 'init', '-q', '-b', branch)
  put(dir, 'README.md', '# Clean\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'base')
  return dir
}
const INPUTS_PR = { repo: { type: 'path', default: '.', allowAbsolute: true, description: 'Target git repository path' },
  base: { type: 'string', default: 'origin/main', description: 'Base git ref for diff comparison' } }
const INPUTS_XRAY = { repo: INPUTS_PR.repo }
const EXIT_CODES = { 0: 'pass', 1: 'domain-fail', 2: 'usage-or-unreadable', 75: 'deopt-bailout' }
const deopt = (scriptId: string, deoptReason: string, received: unknown, expectedSchema: unknown, escalationTier = 'T1-ritual') => ({
  schema: 'siso.deopt-packet/1', ok: false, exitCode: 75, deopt: true, scriptId, deoptReason, escalationTier, received, expectedSchema, tokens: 0,
  costUsd: 0 })

test('both buttons describe themselves', () => {
  const dir = mkTmp('siso-btn-')
  for (const flag of ['--schema', '--help', '-h']) {
    const pr = cast(PREFLIGHT, [flag], dir)
    assert.equal(pr.code, 0)
    assert.deepEqual(JSON.parse(pr.out), { schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'pr-preflight', title: 'Zero-Cost PR Preflight Gate',
      description: 'Single-call PR branch diff, ahead/behind, secret/leak scan, and markdown bullshit-detector gate.', tier: 'T0-cantrip', tokens: 0,
      costUsd: 0, exitCodes: EXIT_CODES, inputs: INPUTS_PR })
    const xr = cast(XRAY, [flag], dir)
    assert.equal(xr.code, 0)
    assert.deepEqual(JSON.parse(xr.out), { schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'repo-xray', title: 'Zero-Cost Repo Orientation X-Ray',
      description: 'Single-call git branch, dirty counts, recent commits, package scripts and AGENTS.md stats.', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
      exitCodes: EXIT_CODES, inputs: INPUTS_XRAY })
  }
})

test('both buttons self-test green', () => {
  const dir = mkTmp('siso-btn-')
  const pr = cast(PREFLIGHT, ['--self-test'], dir)
  assert.equal(pr.code, 0, pr.out)
  assert.deepEqual(untimed(pr.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'pr-preflight', happyOk: true, plantedDefectCaught: true,
    oodDeoptExit75: true, tokens: 0, costUsd: 0 })
  const xr = cast(XRAY, ['--self-test'], dir)
  assert.equal(xr.code, 0, xr.out)
  assert.deepEqual(untimed(xr.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'repo-xray', happyOk: true, plantedDefectCaught: true,
    oodDeoptExit75: true, membraneOk: true, tokens: 0, costUsd: 0 })
})

test('pr-preflight bails out on anything it cannot check', () => {
  const dir = repo(), plain = mkTmp('siso-plain-')
  const unknown = cast(PREFLIGHT, ['--nope'], dir)
  assert.equal(unknown.code, 75)
  assert.equal(unknown.err, '[pr-preflight] deopt (exit 75): unknown argument "--nope"\n')
  assert.deepEqual(untimed(unknown.out), deopt('pr-preflight', 'unknown argument "--nope"', { argv: ['--nope'] }, INPUTS_PR))
  const bad = (args: string[], reason: string, received: unknown, tier?: string) => {
    const r = cast(PREFLIGHT, args, dir)
    assert.equal(r.code, 75, args.join(' '))
    assert.equal(r.err, `[pr-preflight] deopt (exit 75): ${reason}\n`)
    assert.deepEqual(untimed(r.out), deopt('pr-preflight', reason, received, INPUTS_PR, tier))
  }
  bad(['--repo', 'a;b'], 'membrane: unsafe shell metacharacter in "a;b"', { repo: 'a;b' }, 'T2-high')
  bad(['--repo=../x'], 'membrane: path traversal or system path "../x"', { repo: '../x' }, 'T2-high')
  bad(['--base', '/abs'], 'membrane: absolute path forbidden without allowAbsolute: "/abs"', { base: '/abs' }, 'T2-high')
  bad(['--base=a|b'], 'membrane: unsafe shell metacharacter in "a|b"', { base: 'a|b' }, 'T2-high')
  bad(['--repo', plain], `not a git repository: ${plain}`, { repo: plain })
  bad(['--repo', 'missing'], `not a git repository: ${join(dir, 'missing').replace(dir, git(dir, 'rev-parse', '--show-toplevel'))}`, { repo: 'missing' })
  bad(['--base', 'nope'], `requested base ref "nope" not found in ${git(dir, 'rev-parse', '--show-toplevel')}`, { base: 'nope' })
  const empty = mkTmp('siso-empty-')
  git(empty, 'init', '-q')
  bad(['--repo', empty], 'no resolvable base ref (tried origin/main, main, master, HEAD)', { base: 'origin/main' })
})

test('pr-preflight falls back to a local base and plans without running', () => {
  for (const [branch, want] of [['main', 'main'], ['master', 'master'], ['trunk', 'HEAD']] as const) {
    const dir = repo(branch)
    const r = cast(PREFLIGHT, ['--json'], dir)
    assert.equal(r.code, 0, r.out)
    assert.equal(JSON.parse(r.out).resolvedBase, want)
    assert.equal(JSON.parse(r.out).requestedBase, 'origin/main')
    assert.equal(r.err, '')
  }
  const dir = repo(), top = git(dir, 'rev-parse', '--show-toplevel')
  const dry = cast(PREFLIGHT, ['--dry-run', '--repo', top, '--base', 'x'], dir)
  assert.equal(dry.code, 0)
  assert.deepEqual(untimed(dry.out), { schema: 'siso.cast-abi/1', ok: true, dryRun: true, exitCode: 0, scriptId: 'pr-preflight', repo: top,
    requestedBase: 'x', plannedChecks: ['git diff', 'secret-path', 'scanForLeaks', 'scanText(md)'], tokens: 0, costUsd: 0 })
  assert.equal(JSON.parse(cast(PREFLIGHT, ['--dry-run'], dir).out).requestedBase, 'origin/main')
})

test('pr-preflight reports the branch, its changes and every finding', () => {
  const dir = repo()
  git(dir, 'checkout', '-q', '-b', 'topic')
  put(dir, 'b.txt', 'b\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'one')
  put(dir, 'c.txt', 'c\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'two')
  git(dir, 'checkout', '-q', 'main')
  put(dir, 'm.txt', 'm\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'main moved')
  git(dir, 'checkout', '-q', 'topic')
  put(dir, 'staged.txt', 's\n')
  git(dir, 'add', 'staged.txt')
  put(dir, 'README.md', '# Changed\n')
  put(dir, 'untracked.txt', 'u\n')
  const top = git(dir, 'rev-parse', '--show-toplevel')
  const clean = cast(PREFLIGHT, ['--base=main', `--repo=${top}`], dir)
  assert.equal(clean.code, 0, clean.out)
  assert.deepEqual(untimed(clean.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'pr-preflight', repo: top, branch: 'topic',
    requestedBase: 'main', resolvedBase: 'main', ahead: 2, behind: 1, changedCount: 6,
    changedFiles: ['README.md', 'b.txt', 'c.txt', 'm.txt', 'staged.txt', 'untracked.txt'], secretFindingCount: 0, secretFindings: [],
    bullshitFindingCount: 0, bullshitFindings: [], readyForPr: true, tokens: 0, costUsd: 0 })

  const token = ['sk', 'ant', 'planteddefect0123456789abcdef'].join('-'), leak = `k = "${token}"\n`
  put(dir, '.env', 'x\n')
  put(dir, 'leak.ts', leak)
  put(dir, 'bin.dat', Buffer.concat([Buffer.from([0]), Buffer.from(leak)]))
  put(dir, 'big.txt', leak + 'x'.repeat(512 * 1024))
  put(dir, 'SLOP.MD', 'This is a revolutionary 100x speedup proven via mock.\n')
  put(dir, 'slop.txt', 'This is a revolutionary 100x speedup proven via mock.\n')
  const bad = cast(PREFLIGHT, ['--base', 'main'], dir)
  assert.equal(bad.code, 1)
  const rep = JSON.parse(bad.out)
  assert.deepEqual([rep.ok, rep.exitCode, rep.readyForPr], [false, 1, false])
  assert.deepEqual(rep.secretFindings.map((f: Record<string, string>) => [f['file'], f['kind'] === 'path']), [['.env', true], ['leak.ts', false]])
  assert.deepEqual(rep.secretFindings[0], { file: '.env', kind: 'path', rule: 'secret-path', sample: '[protected path]' })
  assert.equal(rep.secretFindingCount, 2)
  assert.equal(bad.out.includes(token), false)
  assert.ok(rep.bullshitFindingCount >= 2)
  assert.equal(rep.bullshitFindings.every((f: { file: string }) => f.file === 'SLOP.MD'), true)
})

test('pr-preflight caps the lists it prints but not the counts', () => {
  const dir = repo()
  for (let i = 0; i < 55; i++) put(dir, `s${String(i).padStart(2, '0')}/.env`, 'x\n')
  put(dir, 'slop.md', 'This is revolutionary.\n'.repeat(25))
  const rep = JSON.parse(cast(PREFLIGHT, [], dir).out)
  assert.deepEqual([rep.changedCount, rep.changedFiles.length, rep.secretFindingCount, rep.secretFindings.length], [56, 50, 55, 20])
  assert.ok(rep.bullshitFindingCount >= 25)
  assert.equal(rep.bullshitFindings.length, 20)
})

test('repo-xray reports the whole orientation of a repo', () => {
  const dir = repo()
  put(dir, 'package.json', JSON.stringify({ scripts: { test: 't', 'test:unit': 'u', 'verify-all': 's', deploy: 'd', build: 4, mytest: 'm',
    'spells:check': 'c', 'familiar:x': 'f', spellsx: 'n' } }))
  put(dir, 'AGENTS.md', '# A\nrule\n')
  put(dir, 'src/a.ts', 'a\n')
  put(dir, 'docs/a.md', 'a\n')
  put(dir, 'node_modules/x/a.js', 'a\n')
  git(dir, 'add', 'package.json', 'AGENTS.md', 'src')
  git(dir, 'commit', '-q', '-m', 'second: with | pipes')
  put(dir, 'staged.txt', 's\n')
  git(dir, 'add', 'staged.txt')
  put(dir, 'src/a.ts', 'changed\n')
  put(dir, 'README.md', 'changed\n')
  git(dir, 'add', 'README.md')
  put(dir, 'README.md', 'again\n')
  const top = git(dir, 'rev-parse', '--show-toplevel')
  const [head, base] = git(dir, 'log', '--format=%h').split('\n')
  const r = cast(XRAY, ['--json', '--repo', top], dir)
  assert.equal(r.code, 0, r.out)
  assert.equal(r.err, '')
  assert.deepEqual(untimed(r.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'repo-xray', repo: top, branch: 'main', headSha: head,
    dirtyCount: 5, stagedCount: 2, untrackedCount: 2, recentCommits: [{ sha: head, date: '2026-01-02', subject: 'second: with | pipes' },
      { sha: base, date: '2026-01-02', subject: 'base' }], topDirs: ['docs', 'src'],
    packageScripts: { test: 't', 'test:unit': 'u', 'verify-all': 's', 'spells:check': 'c', 'familiar:x': 'f' }, allScriptCount: 9,
      agentsMd: { exists: true, bytes: 9, lines: 2 }, tokens: 0,
    costUsd: 0 })
})

test('repo-xray handles bare repos, unborn and tracking branches, and broken files', () => {
  const unborn = mkTmp('siso-unborn-')
  git(unborn, 'init', '-q', '-b', 'fresh')
  for (let i = 0; i < 32; i++) mkdirSync(join(unborn, `d${String(i).padStart(2, '0')}`))
  put(unborn, 'package.json', '{broken')
  put(unborn, 'AGENTS.md', '')
  const r = cast(XRAY, [`--repo=${unborn}`], unborn)
  assert.equal(r.code, 0, r.out)
  const rep = JSON.parse(r.out)
  assert.deepEqual([rep.branch, rep.headSha, rep.recentCommits, rep.packageScripts, rep.allScriptCount], ['fresh', null, [], {}, 0])
  assert.deepEqual(rep.agentsMd, { exists: true, bytes: 0, lines: 0 })
  assert.equal(rep.topDirs.length, 30)
  assert.equal(rep.topDirs[0], 'd00')
  assert.match(r.err, /package\.json unreadable, scripts omitted/)

  const up = repo(), clone = join(mkTmp('siso-clone-'), 'c')
  git(up, 'clone', '-q', up, clone)
  put(clone, 'x', 'x')
  git(clone, 'add', '.')
  git(clone, 'commit', '-q', '-m', 'ahead')
  const tracked = JSON.parse(cast(XRAY, [], clone).out)
  assert.deepEqual([tracked.branch, tracked.dirtyCount, tracked.agentsMd], ['main', 0, { exists: false, bytes: 0, lines: 0 }])
})

test('repo-xray bails out and plans', () => {
  const dir = repo(), plain = mkTmp('siso-plain-')
  const bad = (args: string[], reason: string, received: unknown, tier?: string) => {
    const r = cast(XRAY, args, dir)
    assert.equal(r.code, 75, args.join(' '))
    assert.equal(r.err, `[repo-xray] deopt (exit 75): ${reason}\n`)
    assert.deepEqual(untimed(r.out), deopt('repo-xray', reason, received, INPUTS_XRAY, tier))
  }
  bad(['--nope'], 'unknown argument "--nope"', { argv: ['--nope'] })
  bad(['--repo', 'a;b'], 'membrane: unsafe shell metacharacter in "a;b"', { repo: 'a;b' }, 'T2-high')
  bad(['--repo', join(plain, 'gone')], `repo directory does not exist: ${join(plain, 'gone')}`, { repo: join(plain, 'gone') })
  bad(['--repo', plain], `target path is not a readable git repository: ${plain}`, { repo: plain })
  const dry = cast(XRAY, ['--dry-run', '--repo', plain], dir)
  assert.equal(dry.code, 0)
  assert.deepEqual(untimed(dry.out), { schema: 'siso.cast-abi/1', ok: true, dryRun: true, exitCode: 0, scriptId: 'repo-xray', repo: plain,
    plannedOps: ['git status', 'git log -n 5', 'read package.json', 'stat AGENTS.md'], tokens: 0, costUsd: 0 })
})
