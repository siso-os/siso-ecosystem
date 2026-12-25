// siso-oss-check where it needs git or a process of its own: the tree and the history of a real repo, the history cache, the list of
// accepted findings, the command itself, and a copy of this kit. Every rule by itself, on plain folders, is in siso-oss-check.test.ts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import * as oss from './siso-oss-check.ts'
import { fastCloneSync } from '../packages/truth/index.ts'
import { git, makeTmp, put, ROOT, runTs } from '../test-support/harness.ts'

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const alnum = (n: number): string => {
  let s = ''
  while (s.length < n) s += randomBytes(n).toString('base64').replace(/[^A-Za-z0-9]/g, '')
  return `${s.slice(0, n - 2)}7q`
}
const fakeToken = (): string => ['ghp', '_', alnum(36)].join('')
const at = (local: string, domain: string): string => [local, domain].join('@')
const home = (name: string): string => ['', 'Users', name, 'project'].join('/')

const BASE = { LICENSE: 'MIT License\n\nCopyright (c) the authors\n', 'README.md': '# demo\n\nA demo package.\n', 'src/index.ts': 'export const answer = 42\n' }

function repo(t: TestContext, label: string, files: Record<string, string>): string {
  const dir = makeTmp(t, `oss-${label}`)
  git(dir, 'init', '-q')
  put(dir, { ...BASE, ...files })
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', `fixture ${label}`)
  return dir
}

const run = (dir: string, ...args: string[]): { status: number; out: string; report: oss.Report } => {
  let stdout = ''
  let stderr = ''
  const status = oss.main([dir, '--json', ...args], { out: (s) => { stdout += s }, err: (s) => { stderr += s } })
  assert.ok(status === 0 || status === 1, `oss-check crashed (exit ${status}): ${stderr}`)
  return { status, out: stdout + stderr, report: JSON.parse(stdout) as oss.Report }
}

test('a git repo is read from its commit: clean, then with one violation of each kind, every one a finding and none echoed', (t) => {
  const dir = repo(t, 'tree', { 'docs/contacts.md': 'Commits: t@localhost.invalid, noreply@anthropic.com\n' })
  put(dir, { 'untracked.md': `Write to ${at('jane.doe', 'gmail.com')}\n` })
  const clean = run(dir)
  assert.deepEqual([clean.status, clean.report.findings, clean.report.mode, clean.report.commitsScanned], [0, [], 'git', 1])
  assert.equal(clean.report.head, git(dir, 'rev-parse', 'HEAD').trim())
  rmSync(join(dir, 'untracked.md'))
  const token = fakeToken(), email = at('jane.doe', 'gmail.com'), account = hex(16)
  put(dir, { 'docs/contact.md': `Write to ${email} for access\n`, 'scripts/run.sh': `cd ${home('alice')} && make\n`,
    'src/client.ts': `const auth = '${token}'\n`,
    'deploy.env': `S3_ENDPOINT=https://${account}.r2.cloudflarestorage.com\n`, 'data/blob.json': `"${'x'.repeat(2 * 1024 * 1024 + 1024)}"\n`,
    '.gitmodules': '[submodule "vendor/x"]\n\tpath = vendor/x\n\turl = https://example.com/x.git\n' })
  for (const name of ['LICENSE', 'README.md']) rmSync(join(dir, name))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'one of each')
  const r = run(dir)
  assert.equal(r.status, 1)
  assert.deepEqual(r.report.findings.map((f) => `${f.rule} ${f.where}:${f.line}`).toSorted(), ['email docs/contact.md:1', 'gitmodules .gitmodules:0',
    'large-file data/blob.json:0', 'missing-license .:0', 'missing-readme .:0', 'personal-path scripts/run.sh:1',
    'r2-id deploy.env:1', 'secret src/client.ts:1'])
  for (const x of [token, email, account, 'alice']) assert.ok(!r.out.includes(x), 'the report must not echo a planted value')
})

test('a folder inside a repo is a plain folder; a folder whose repo is named by GIT_DIR is a git repo', (t) => {
  const dir = repo(t, 'inside', { 'docs/a.md': 'one\n' }), before = process.env['GIT_DIR']
  t.after(() => { if (before === undefined) delete process.env['GIT_DIR']; else process.env['GIT_DIR'] = before })
  assert.deepEqual([run(join(dir, 'docs'), '--content-only').report.mode, run(dir).report.mode], ['dir', 'git'])
  const work = makeTmp(t, 'oss-git-dir')
  put(work, BASE)
  process.env['GIT_DIR'] = join(dir, '.git')
  assert.equal(run(work).report.mode, 'git')
})

test('the command itself: exit 1 and the reason when the private list is asked for and there is none', (t) => {
  const none = runTs('bin/siso-oss-check.ts', [repo(t, 'command', {}), '--require-deny'], { env: { SISO_OSS_DENY_FILE: '' } })
  assert.equal(none.status, 1, none.stdout + none.stderr)
  assert.match(none.stderr, /no deny term loaded/)
})

test('history is published too: a token deleted from the tree, a personal commit address and a symlink to a home dir fail', (t) => {
  const token = fakeToken()
  const dir = repo(t, 'history', { 'src/config.ts': `export const key = '${token}'\n` })
  git(dir, 'rm', '-q', 'src/config.ts')
  git(dir, 'commit', '-q', '-m', 'remove the key (it is still in history)')
  const r = run(dir)
  assert.equal(r.status, 1)
  const hist = r.report.findings.filter((f) => f.rule === 'secret')
  assert.equal(hist.length, 1)
  assert.match(hist[0]?.where ?? '', /^history [0-9a-f]{12} src\/config\.ts$/)
  assert.equal(hist[0]?.line, 1)
  assert.ok(!r.out.includes(token))
  assert.equal(run(dir, '--no-history').status, 0, 'the tree alone is clean: only history catches it')
  // the library is as strict as the CLI: a caller that passes no options still gets the history scan
  assert.deepEqual(oss.check(dir).findings.filter((f) => f.rule === 'secret').map((f) => f.where.replace(/[0-9a-f]{12}/, 'C')), ['history C src/config.ts'])

  const who = makeTmp(t, 'oss-author')
  spawnSync('git', ['-C', who, 'init', '-q'])
  put(who, BASE)
  spawnSync('git', ['-C', who, 'add', '-A'])
  const as = ['-c', 'user.name=Dev', '-c', `user.email=${at('dev', 'acme-corp.io')}`, '-c', 'commit.gpgsign=false']
  const c = spawnSync('git', ['-C', who, ...as, 'commit', '-q', '-m', 'init'], { encoding: 'utf8' })
  assert.equal(c.status, 0, c.stderr)
  const ra = run(who)
  assert.ok(ra.report.findings.some((f) => f.rule === 'email' && f.where.endsWith(' author')), JSON.stringify(ra.report.findings))

  const link = repo(t, 'symlink', {})
  symlinkSync(home('carol'), join(link, 'workspace'))
  git(link, 'add', '-A')
  git(link, 'commit', '-q', '-m', 'link')
  const rl = run(link)
  assert.ok(rl.report.findings.some((f) => f.rule === 'personal-path' && f.where === 'workspace (symlink target)'), JSON.stringify(rl.report.findings))
})

test('a private word in the author or the committer name of a commit is a finding, and a clean name is not', (t) => {
  const dir = repo(t, 'names', {}), deny = ['globex', 'oster dam']
  const commit = (author: string, committer: string): string => {
    git(dir, '-c', `author.name=${author}`, '-c', `committer.name=${committer}`, 'commit', '-q', '--allow-empty', '-m', 'a step')
    return git(dir, 'rev-parse', '--short=12', 'HEAD').trim()
  }
  const found = (): string[] => oss.check(dir, { deny, cache: false }).findings.map((f) => `${f.rule} ${f.where}:${f.line} ${f.hint}`)
  commit('Dev', 'Builder')
  assert.deepEqual(found(), [])
  const sha = commit('GLOBEX', 'Oster-Dam')
  assert.deepEqual(found(), [`private-term commit ${sha} author:0 term#1`, `private-term commit ${sha} committer:0 term#2`])
})

test('accept.txt beside the private list excuses a private word in an old commit message, and nothing newer', (t) => {
  const dir = repo(t, 'old-words', {}), priv = makeTmp(t, 'oss-private'), deny = join(priv, 'deny.txt'), accept = join(priv, 'accept.txt')
  writeFileSync(deny, 'globex\n')
  const commit = (...lines: string[]): string => {
    git(dir, 'commit', '-q', '--allow-empty', '-m', lines.join('\n'))
    return git(dir, 'rev-parse', 'HEAD').trim()
  }
  const old = commit('fix: a typo', '', 'Seen at Globex.')
  const before = process.env['SISO_OSS_DENY_FILE']
  t.after(() => { if (before === undefined) delete process.env['SISO_OSS_DENY_FILE']; else process.env['SISO_OSS_DENY_FILE'] = before })
  process.env['SISO_OSS_DENY_FILE'] = deny
  const where = (): string[] => run(dir).report.findings.map((f) => `${f.rule} ${f.where}:${f.line}`)
  assert.deepEqual(where(), [`private-term commit ${old.slice(0, 12)} message:3`])
  writeFileSync(accept, `# settled\n${old}:3\n${'0'.repeat(12)}:1\n`)
  const ok = run(dir)
  assert.deepEqual([ok.status, ok.report.accepted, ok.report.findings], [0, 1, []], 'an entry for another repo is not stale')
  writeFileSync(accept, `${old.slice(0, 12)}:1\n`)
  assert.equal(where().length, 1, 'another line of the same commit is not excused')
  writeFileSync(accept, `${old.slice(0, 12)}:3\n`)
  const later = commit('fix: another', '', 'Seen at Globex.')
  assert.deepEqual(where(), [`private-term commit ${later.slice(0, 12)} message:3`], 'a new commit with the same private word is red')
  git(dir, 'reset', '-q', '--hard', old)
  put(dir, { 'docs/a.md': 'one\ntwo\nGlobex\n' })
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'docs')
  assert.deepEqual(where(), ['private-term docs/a.md:3'], 'and so is the word in a file')
  writeFileSync(accept, 'everything\n')
  assert.equal(oss.main([dir], { out: () => {}, err: () => {} }), 2, 'a line it cannot read excuses nothing')
})

test('--accept excuses only the history findings it lists: a stale entry, a new leak and a tree finding still fail', (t) => {
  const dir = repo(t, 'accept', { 'docs/a.md': 'Built for the Globex rollout.\n' })
  writeFileSync(join(dir, 'docs', 'a.md'), 'clean\n')
  git(dir, 'commit', '-q', '-am', 'scrub')
  const tmp = makeTmp(t, 'oss-accept')
  const deny = join(tmp, 'deny.txt'), acc = join(tmp, 'accept.txt')
  writeFileSync(deny, 'globex\ninitech\n')
  const known = run(dir, '--deny-file', deny).report.findings.map(oss.formatFinding)
  assert.equal(known.length, 1)
  assert.match(known[0] ?? '', /^FAIL private-term +history [0-9a-f]{12} docs\/a\.md:1 +term#1$/)
  writeFileSync(acc, `# known history, squashed before publishing\n${known.join('\n')}\n`)
  const ok = run(dir, '--deny-file', deny, '--accept', acc)
  assert.deepEqual([ok.status, ok.report.accepted, ok.report.findings], [0, 1, []])
  assert.equal(run(dir, '--deny-file', deny).status, 1, 'a publish run without --accept still fails on the history')
  writeFileSync(acc, `${known.join('\n')}\nprivate-term history 000000000000 gone.md:1 term#2\n`)
  const stale = run(dir, '--deny-file', deny, '--accept', acc)
  assert.deepEqual([stale.status, stale.report.findings.map((f) => f.rule)], [1, ['stale-accept']])
  writeFileSync(join(dir, 'docs', 'b.md'), 'Initech too.\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'tree leak')
  const tree = run(dir, '--deny-file', deny).report.findings.map(oss.formatFinding).filter((l) => l.includes('docs/b.md'))
  assert.equal(tree.length, 1)
  writeFileSync(acc, `${known.join('\n')}\n${tree.join('\n')}\n`)
  const leak = run(dir, '--deny-file', deny, '--accept', acc)
  assert.equal(leak.status, 1)
  assert.deepEqual(leak.report.findings.map((f) => `${f.rule} ${f.where}`).toSorted(), ['private-term docs/b.md', 'stale-accept accept'])
  assert.equal(oss.main([dir, '--accept'], { out: () => {}, err: () => {} }), 2)
})

test('this kit passes its own check: a plain copy of the tree (no git) has zero content findings', (t) => {
  const copy = makeTmp(t, 'oss-self')
  const skip = new Set(['node_modules', '.git', '.out', '.siso', 'scratch'])
  fastCloneSync(ROOT, copy, { skip, hardlink: true })
  let stdout = ''
  const status = oss.main([copy, '--content-only', '--json'], { out: (s) => { stdout += s }, err: () => {} })
  const report = JSON.parse(stdout) as oss.Report
  assert.deepEqual(report.findings, [])
  assert.equal(status, 0)
  assert.equal(report.mode, 'dir')
})

test('history cache skips verified-clean commits, invalidates on deny-list change, and catches new secrets', (t) => {
  const dir = repo(t, 'hist-cache', { 'docs/notes.md': 'Clean release for Cobalt Systems.\n' })
  const deny = join(makeTmp(t, 'oss-cache-deny'), 'deny.txt')
  writeFileSync(deny, 'globex\n')
  const cold = run(dir, '--deny-file', deny)
  assert.equal(cold.status, 0)
  assert.equal(cold.report.commitsScanned, 1)
  assert.equal(cold.report.commitsCached, 0)
  const warm = run(dir, '--deny-file', deny)
  assert.equal(warm.status, 0)
  assert.equal(warm.report.commitsScanned, 1)
  assert.equal(warm.report.commitsCached, 1, 'second run serves verified-clean commit from cache')

  // Changing the deny list invalidates the cache immediately and catches a newly denied term in an old commit.
  writeFileSync(deny, 'globex\ncobalt\n')
  const invalidated = run(dir, '--deny-file', deny)
  assert.equal(invalidated.status, 1)
  assert.equal(invalidated.report.commitsCached, 0, 'deny-list change must invalidate cached commits')
  assert.ok(invalidated.report.findings.some((f) => f.rule === 'private-term'))

  // Restoring original deny list re-caches clean commit 1; a newly committed secret in commit 2 is caught immediately.
  writeFileSync(deny, 'globex\n')
  assert.equal(run(dir, '--deny-file', deny).status, 0)
  const token = fakeToken()
  writeFileSync(join(dir, 'src/leak.ts'), `export const k = '${token}'\n`)
  git(dir, 'add', 'src/leak.ts')
  git(dir, 'commit', '-q', '-m', 'add leak')
  git(dir, 'rm', '-q', 'src/leak.ts')
  git(dir, 'commit', '-q', '-m', 'delete leak')
  const caught = run(dir, '--deny-file', deny)
  assert.equal(caught.status, 1)
  assert.equal(caught.report.commitsCached, 1, 'old clean commit stayed cached while new commits were scanned')
  assert.ok(caught.report.findings.some((f) => f.rule === 'secret' && f.where.includes('src/leak.ts')))
})
