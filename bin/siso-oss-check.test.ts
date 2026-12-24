// siso-oss-check tests. Every planted violation lives in its own throwaway git repo under /tmp/bedrock-*; the strings
// that would themselves trip the check (a token, a personal address, a home path, an R2 account id) are assembled at
// run time, so this file passes the check it tests. The real checkout is scanned read-only in
// siso-oss-check.repo.test.ts (it needs bedrock's own .git).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import * as oss from './siso-oss-check.ts'
import * as lic from '../packages/radar/license-deny.api.ts'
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
/** Split at run time so the scanner never sees this file hold a Windows home path or a named bucket. */
const WIN_USER = ['b', 'ob'].join('')
const BUCKET = ['acme', 'private', 'media'].join('-')

const BASE = { LICENSE: 'MIT License\n\nCopyright (c) the authors\n', 'README.md': '# demo\n\nA demo package.\n', 'src/index.ts': 'export const answer = 42\n' }

function repo(t: TestContext, label: string, files: Record<string, string>, omit: readonly string[] = []): string {
  const dir = makeTmp(t, `oss-${label}`)
  git(dir, 'init', '-q')
  const all: Record<string, string> = { ...BASE, ...files }
  for (const o of omit) delete all[o]
  put(dir, all)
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
const rules = (r: oss.Report): string[] => [...new Set(r.findings.map((f) => f.rule))].toSorted()

test('clean repo passes; reserved, noreply, VCS, placeholder and URL look-alikes are not findings (no false positives)', (t) => {
  const dir = repo(t, 'clean', {
    'docs/contacts.md': [
      'Commits: t@localhost.invalid, ci@build.test, noreply@anthropic.com, no-reply@example.org, 1+bot@users.noreply.github.com',
      'Clone: git@github.com:acme/web.git; retina: icon@2x.png; basic auth example https://user:pw@example.com/x',
      'Paths: /home/runner/work, /home/user/app, $HOME/x, ~/x, https://example.com/home/index',
      `R2 placeholders: ${'0'.repeat(32)}.r2.cloudflarestorage.com and <ACCOUNT_ID>.r2.cloudflarestorage.com`,
      'A token placeholder: GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}; api_key = "changeme-changeme-changeme-123"',
    ].join('\n'),
  })
  const r = run(dir)
  assert.deepEqual(r.report.findings, [], JSON.stringify(r.report.findings))
  assert.equal(r.status, 0)
  assert.equal(r.report.mode, 'git')
  assert.equal(r.report.commitsScanned, 1)
})

test('PLANTED violations each fail closed (exit 1) with the right rule, and no secret or address is echoed', (t) => {
  const token = fakeToken()
  const email = at('jane.doe', 'gmail.com')
  const account = hex(16)
  const cases: readonly { name: string; files: Record<string, string>; omit?: readonly string[]; rule: oss.Rule; secret?: string }[] = [
    { name: 'email', files: { 'docs/contact.md': `Write to ${email} for access\n` }, rule: 'email', secret: email },
    { name: 'personal-path', files: { 'scripts/run.sh': `cd ${home('alice')} && make\n` }, rule: 'personal-path', secret: 'alice' },
    { name: 'windows-path', files: { 'notes.txt': `C:\\Users\\${WIN_USER}\\Desktop\\keys.txt\n` }, rule: 'personal-path' },
    { name: 'r2-account', files: { 'deploy.env': `S3_ENDPOINT=https://${account}.r2.cloudflarestorage.com\n` }, rule: 'r2-id', secret: account },
    { name: 'r2-public-bucket', files: { 'site.md': `![img](https://pub-${hex(16)}.r2.dev/logo.png)\n` }, rule: 'r2-id' },
    { name: 'cf-account-id', files: { 'wrangler.toml': `account_id = "${hex(16)}"\n` }, rule: 'r2-id' },
    { name: 'r2-binding', files: { 'wrangler.toml': `[[r2_buckets]]\nbinding = "MEDIA"\nbucket_name = "${BUCKET}"\n` }, rule: 'r2-id', secret: 'acme-private-media' },
    { name: 'gitmodules', files: { '.gitmodules': '[submodule "vendor/x"]\n\tpath = vendor/x\n\turl = https://example.com/x.git\n' }, rule: 'gitmodules' },
    { name: 'token', files: { 'src/client.ts': `const auth = '${token}'\n` }, rule: 'secret', secret: token },
    { name: 'aws-key', files: { 'ci.yml': `aws_access_key_id: ${['AKIA', 'Q3EGRKZ7', 'XH2W4N5P'].join('')}\n` }, rule: 'secret' },
    { name: 'private-key', files: { 'id_ed25519': `${['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ')}\nb3Blbn\n` }, rule: 'secret' },
    { name: 'no-license', files: {}, omit: ['LICENSE'], rule: 'missing-license' },
    { name: 'no-readme', files: {}, omit: ['README.md'], rule: 'missing-readme' },
    { name: 'large-file', files: { 'data/blob.json': `"${'x'.repeat(300 * 1024)}"\n` }, rule: 'large-file' },
  ]
  const lines: string[] = []
  for (const c of cases) {
    const r = run(repo(t, c.name, c.files, c.omit ?? []))
    assert.equal(r.status, 1, `${c.name}: expected exit 1, findings ${JSON.stringify(r.report.findings)}`)
    assert.ok(rules(r.report).includes(c.rule), `${c.name}: expected rule ${c.rule}, got ${rules(r.report).join(',')}`)
    if (c.secret !== undefined) assert.ok(!r.out.includes(c.secret), `${c.name}: the report must not echo the planted value`)
    lines.push(`${c.name}->${c.rule}`)
  }
  t.diagnostic(`${cases.length} planted violations, each exit 1: ${lines.join(', ')}`)
})

test('PLANTED total size over cap (every file under 256 KB) fails; --max-total-mb moves the line', (t) => {
  const files: Record<string, string> = {}
  const chunks = Math.ceil(oss.LIMITS.maxTotalBytes / (240 * 1024)) + 2
  for (let i = 0; i < chunks; i++) files[`assets/chunk-${i}.txt`] = `${String(i).repeat(240 * 1024).slice(0, 240 * 1024)}\n`
  const dir = repo(t, 'total', files)
  const r = run(dir)
  assert.deepEqual(rules(r.report), ['total-size'])
  assert.equal(r.status, 1)
  const higherMb = String(Math.ceil((chunks * 240) / 1024) + 5)
  assert.equal(run(dir, '--max-total-mb', higherMb).status, 0)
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
  const c = spawnSync('git', ['-C', who, '-c', 'user.name=Dev', '-c', `user.email=${at('dev', 'acme-corp.io')}`, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { encoding: 'utf8' })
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

test('private terms come from a deny file outside the repo: whole word, case and accent folded, masked in the report', (t) => {
  const dir = repo(t, 'deny', { 'docs/history.md': 'Built first for the Globex Corp rollout.\nNot a match: globexian.\n', 'notes/oster-dam-plan.md': 'Plan for OSTER DAM.\n' })
  const deny = join(makeTmp(t, 'oss-denylist'), 'deny.txt')
  writeFileSync(deny, '# private names, one per line\nglobex\nØster Đam\n')
  const r = run(dir, '--deny-file', deny)
  assert.equal(r.status, 1)
  const hits = r.report.findings.filter((f) => f.rule === 'private-term').map((f) => `${f.where}:${f.line} ${f.hint}`).toSorted()
  assert.deepEqual(hits, ['docs/history.md:1 term#1', 'notes/term#2-plan.md (path):0 term#2', 'notes/term#2-plan.md:1 term#2'])
  assert.ok(!r.out.toLowerCase().includes('globex') && !r.out.toLowerCase().includes('oster'), 'the report never names a private term')
  assert.equal(run(dir).status, 0, 'without the deny file the repo is clean')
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


test('P13: eight obfuscations of a private term and a binary file are findings; the plain-word control still holds', (t) => {
  const zw = String.fromCodePoint(0x200b)
  const cyrO = String.fromCodePoint(0x043e)
  const files: Record<string, string> = {
    'src/camel.ts': 'export const globexClient = 1\n',
    'src/zero-width.ts': `export const owner = 'glo${zw}bex'\n`,
    'docs/base64.md': `blob: ${Buffer.from('Built first for Globex Corp').toString('base64')}\n`,
    'docs/reversed.md': 'signed: proc xebolg\n',
    'src/concat.ts': "export const who = 'Glo' + 'bex'\n",
    'src/escapes.ts': "export const who = '\\x67lo\\u0062ex'\n",
    'docs/url.md': 'see https://partner.example.com/%67%6Cobex/plan\n',
    'docs/homoglyph.md': `Prepared for Gl${cyrO}bex.\n`,
    'docs/control.md': 'Not a match: globexian.\n',
  }
  const dir = repo(t, 'obfuscated', files)
  writeFileSync(join(dir, 'assets.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from('client=GLOBEX;'), Buffer.from([0, 0])]))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'binary')
  const deny = join(makeTmp(t, 'oss-obf-deny'), 'deny.txt')
  writeFileSync(deny, 'globex\n')
  const r = run(dir, '--deny-file', deny)
  const hit = new Set(r.report.findings.filter((f) => f.rule === 'private-term').map((f) => f.where.replace(/ \((?:path|binary strings)\)$/, '')))
  for (const f of [...Object.keys(files).filter((k) => k !== 'docs/control.md'), 'assets.bin']) assert.ok(hit.has(f), `${f} hides the term and must be a finding; got ${[...hit].join(', ')}`)
  assert.ok(!hit.has('docs/control.md'), 'a longer word that starts with the term is not a whole-word match')
  assert.equal(r.status, 1)
  assert.ok(!r.out.toLowerCase().includes('globex'), 'the report never names the term')
})

test('X2: noah@ is a real mailbox; only noreply@ and no-reply@ are allowed local parts', (t) => {
  assert.equal(oss.allowedEmail('noah', 'privatecorp.com'), false)
  assert.equal(oss.allowedEmail('nobody', 'privatecorp.com'), false)
  assert.equal(oss.allowedEmail('no', 'privatecorp.com'), false)
  assert.equal(oss.allowedEmail('noreply', 'privatecorp.com'), true)
  assert.equal(oss.allowedEmail('No-Reply', 'privatecorp.com'), true)
  const r = run(repo(t, 'noah', { 'docs/team.md': `Owner: ${at('noah', 'privatecorp.com')}\n` }))
  assert.equal(r.status, 1)
  assert.deepEqual(r.report.findings.map((f) => `${f.rule} ${f.where}:${f.line} ${f.hint}`), ['email docs/team.md:1 n***@p***.com'])
})

test('P13: --require-deny with no deny term exits 1; with a deny file inside the repo it runs and skips that file', (t) => {
  const word = ['Zar', 'novik'].join('') // assembled at run time: the canary name itself is a private-term finding
  const dir = repo(t, 'require-deny', { 'deny/canary.txt': `# canary\n${word.toLowerCase()}-test-term\n`, 'docs/a.md': 'clean\n' })
  const none = runTs('bin/siso-oss-check.ts', [dir, '--require-deny'], { env: { SISO_OSS_DENY_FILE: '' } })
  assert.equal(none.status, 1, none.stdout + none.stderr)
  assert.match(none.stderr, /no deny term loaded/)
  const canary = run(dir, '--require-deny', '--deny-file', join(dir, 'deny', 'canary.txt'))
  assert.equal(canary.status, 0, JSON.stringify(canary.report.findings))
  writeFileSync(join(dir, 'docs', 'a.md'), `mentions ${word} Test Term once\n`)
  git(dir, 'commit', '-q', '-am', 'leak')
  assert.equal(run(dir, '--require-deny', '--deny-file', join(dir, 'deny', 'canary.txt')).status, 1)
})

test('V16: the obfuscated forms of the canary terms, two hidden mail forms, a public IP and a phone are findings', (t) => {
  // The terms come from the canary list at run time; this file never spells them, so it passes the check it tests.
  const canary = join(ROOT, 'bin', 'fixtures', 'oss-canary-deny.txt')
  const terms = readFileSync(canary, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  const one = terms.find((x) => !x.includes(' ')) ?? '', two = terms.find((x) => x.split(' ').length === 2) ?? '', three = terms.find((x) => x.split(' ').length === 3) ?? ''
  assert.ok(one !== '' && two !== '' && three !== '', 'the canary list holds a one-, a two- and a three-word term')
  const [w1 = '', w2 = ''] = two.split(' ')
  const leet = (s: string): string => s.replace(/a/g, '4').replace(/o/g, '0').replace(/i/g, '1').replace(/e/g, '3').replace(/s/g, '5').replace(/t/g, '7')
  const rot = (s: string): string => s.replace(/[A-Za-z]/g, (c) => { const b = c <= 'Z' ? 65 : 97; return String.fromCodePoint(((c.charCodeAt(0) - b + 13) % 26) + b) })
  const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64')
  const half = Math.ceil(three.length / 2)
  const forms: Record<string, string> = {
    'docs/spaced.md': `owner: ${one.split('').join(' ')}\n`,
    'docs/dotted.md': `owner: ${one.split('').join('.')}\n`,
    'docs/hyphenated.md': `owner: ${(one.match(/.{1,3}/g) ?? []).join('-')}\n`,
    'docs/leet.md': `owner: ${leet(one)}\n`,
    'docs/hex.md': `blob 0x${Buffer.from(one).toString('hex')}\n`,
    'docs/base64-short.md': `id: ${b64(one)}\n`,
    'docs/base64-double.md': `id: ${b64(b64(two))}\n`,
    'docs/gzip.md': `blob: ${b64(gzipSync(three))}\n`,
    'docs/rot13.md': `signed: ${rot(two)}\n`,
    'src/split.ts': `// built first for ${w1}\n// ${w2}, under contract\nexport const x = 1\n`,
    'src/template.ts': `export const who = \`\${'${three.slice(0, half)}'}\${'${three.slice(half)}'}\`\n`,
  }
  const host = ['mail', 'host'].join('')
  const mails: Record<string, string> = {
    'docs/mail-brackets.md': `write to ops[at]${host}[dot]org\n`,
    'docs/mail-percent.md': `mailto: ops%40${host}.org\n`,
  }
  const ip = [93, 184, 216, 34].join('.'), phone = ['+49', '30', '9876', '5432'].join(' ')
  const people: Record<string, string> = { 'docs/ip.md': `origin ${ip}:443\n`, 'docs/phone.md': `call ${phone}\n` }
  const control = [
    'resolvers 1.1.1.1 and 8.8.8.8; private 10.0.0.1, 172.16.5.4, 192.168.1.1; docs 203.0.113.7; version 1.2.3 and 22.23.5.1.2',
    'fiction (212) 555-0142 and +1 555 0100 1234; a b c d e; use-case; well-known; sha 4b8f708018558438c3cc322d56b56f71cbc9ccda',
    `base64 ${b64('hello world')}; hex 0x1f8b; uuid 3f2504e0-4f89-41d3-9a0c-0305e82c3301; at [at] home; ${one.toLowerCase()}ian`,
  ].join('\n')
  const dir = repo(t, 'v16', { ...forms, ...mails, ...people, 'docs/control.md': `${control}\n` })
  const r = run(dir, '--deny-file', canary)
  const where = (rule: string): Set<string> => new Set(r.report.findings.filter((f) => f.rule === rule).map((f) => f.where))
  const terms16 = where('private-term')
  const missed = Object.keys(forms).filter((f) => !terms16.has(f))
  assert.deepEqual(missed, [], `forms that hid a canary term: ${missed.join(', ')}`)
  assert.equal(r.report.findings.find((f) => f.where === 'src/split.ts')?.hint.endsWith('(split across lines)'), true)
  assert.deepEqual([...where('email')].toSorted(), Object.keys(mails).toSorted())
  assert.deepEqual([...where('ip-address')], ['docs/ip.md'])
  assert.deepEqual([...where('phone')], ['docs/phone.md'])
  assert.deepEqual(r.report.findings.filter((f) => f.where === 'docs/control.md'), [], 'the control line has no finding')
  assert.equal(r.status, 1)
  for (const x of [...terms, ip, phone, host]) assert.ok(!r.out.toLowerCase().includes(x.toLowerCase()), 'the report names nothing it found')
})

test('V16: the allow lists: resolvers, private and documentation ranges; 555, the drama range and repeated digits', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '10.2.3.4', '127.0.0.1', '172.31.255.1', '192.168.0.9', '169.254.1.1', '100.64.0.1', '192.0.2.1', '198.51.100.2', '224.0.0.1']) {
    assert.equal(oss.allowedIp(ip), true, ip)
  }
  for (const ip of [[93, 184, 216, 34], [172, 33, 0, 1], [11, 0, 0, 1]].map((p) => p.join('.'))) assert.equal(oss.allowedIp(ip), false, ip)
  for (const p of ['+1 555 0100 1234', '+44 7700 900123', '+1 1111 1111 11']) assert.equal(oss.allowedPhone(p), true, p)
  assert.equal(oss.allowedPhone(['+49', '30', '9876', '5432'].join(' ')), false)
  assert.equal(oss.deobfuscateEmail('a(at)example(dot)com'), ['a', 'example.com'].join('@'))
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

// ------------------------------------------------------------------------------------------------- licenses
const lockOf = (pkgs: Record<string, string>): string => JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: {
  '': { name: 'demo', license: 'MIT' },
  ...Object.fromEntries(Object.entries(pkgs).map(([n, l]) => [`node_modules/${n}`, { version: '1.0.0', license: l }])),
} })

test('license deny-list: planted AGPL, FSL, CC-BY-NC-ND, BUSL and EULA dependencies each block publishing (exit 1)', (t) => {
  const dir = repo(t, 'license-red', {
    'package.json': JSON.stringify({ name: 'demo', dependencies: { 'unleash-server': '6.0.0', 'left-pad': '1.3.0' },
      devDependencies: { evalite: '0.1.0' } }),
    'package-lock.json': lockOf({ 'left-pad': 'MIT', 'copyleft-net': 'AGPL-3.0-only', 'fair-core': 'FSL-1.1-MIT' }),
    'deploy/compose.yml': 'services:\n  errors:\n    image: getsentry/sentry:24.1.0\n  diff:\n    image: "diffy/diffy:latest"\n  db:\n    image: postgres:16\n',
    'deploy/Dockerfile': 'FROM hashicorp/vault:1.15\n',
    '.github/workflows/ci.yml': 'jobs:\n  scan:\n    steps:\n      - uses: gitleaks/gitleaks-action@v2\n      - uses: actions/checkout@v4\n',
    'go.mod': 'module example.com/demo\n\ngo 1.22\n\nrequire (\n\tgo.k6.io/k6 v0.50.0\n\tgithub.com/hashicorp/vault/api v1.12.0\n)\n',
  })
  const r = run(dir, '--no-history')
  assert.equal(r.status, 1, r.out)
  const hits = r.report.findings.filter((f) => f.rule === 'license').map((f) => `${f.where} ${f.hint.split(' is ')[0] ?? ''}`).toSorted()
  assert.deepEqual(hits, [
    '.github/workflows/ci.yml action:gitleaks/gitleaks-action',
    'deploy/Dockerfile docker:hashicorp/vault',
    'deploy/compose.yml docker:diffy/diffy',
    'deploy/compose.yml docker:getsentry/sentry',
    'go.mod go:go.k6.io/k6',
    'package-lock.json npm:copyleft-net',
    'package-lock.json npm:fair-core',
    'package.json npm:evalite',
    'package.json npm:unleash-server',
  ])
  assert.ok(r.report.manifests >= 6, `manifests read: ${r.report.manifests}`)
  assert.match(r.report.findings.find((f) => f.hint.startsWith('docker:diffy/diffy'))?.hint ?? '', /CC-BY-NC-ND-4\.0 \(non-commercial, trap diffy\)/)
})

test('license deny-list: the clean twin passes (exit 0); an archived preview tool is a note, never a finding', (t) => {
  const dir = repo(t, 'license-green', {
    'package.json': JSON.stringify({ name: 'demo', devDependencies: { 'left-pad': '1.3.0', '@typescript/native-preview': '7.0.0-dev' } }),
    'package-lock.json': lockOf({ 'left-pad': 'MIT', 'boost-style': 'BSL-1.0', 'dual': '(MIT OR Apache-2.0)' }),
    'deploy/compose.yml': 'services:\n  db:\n    image: postgres:16\n  sdk:\n    image: example/app-with-sentry-sdk:1\n',
    'go.mod': 'module example.com/demo\n\nrequire github.com/hashicorp/vault/api v1.12.0\n',
  })
  const r = run(dir, '--no-history')
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.report.findings, [])
  assert.ok(r.report.manifests >= 3)
  assert.deepEqual(r.report.notes.map((n) => n.split(':')[0]), ['package.json'])
})

test('license deny-list: SDKs and sub-modules under a trap vendor are not flagged; every catalogued trap is present once', () => {
  const fine = ['npm:@sentry/node', 'npm:unleash-client', 'go:github.com/hashicorp/vault/api', 'npm:@types/k6', 'docker:grafana/alloy:v1',
    'action:actions/checkout']
  for (const dep of fine) {
    assert.equal(lic.licenseTrapFor(dep), null, dep)
  }
  const want = ['grafana', 'loki', 'pyroscope', 'k6', 'trufflehog', 'unleash', 'skyvern', 'openstatus', 'sentry-self-hosted', 'flipt-v2', 'bugsink',
    'webpagetest', 'immudb', 'vault', 'diffy', 'react-doctor', 'beads-viewer', 'semgrep-rules', 'gitleaks-action', 'tsgo-preview', 'slsa-verifier',
    'optic', 'evalite']
  const ids = lic.LICENSE_TRAPS.map((x) => x.id)
  assert.equal(new Set(ids).size, ids.length, 'trap ids are unique')
  for (const id of want) assert.ok(ids.includes(id), id)
  assert.ok(lic.LICENSE_TRAPS.every((x) => x.match.length > 0 && x.match.every((m) => /^(?:npm|docker|action|go|pip|git):\S+$/.test(m))))
  assert.equal(lic.licenseTrapFor('docker:hashicorp/vault:1.15')?.id, 'vault')
  assert.equal(lic.licenseTrapFor('go:go.flipt.io/flipt/v2')?.id, 'flipt-v2')
  assert.equal(lic.licenseTrapFor('go:go.flipt.io/flipt'), null, 'flipt v1 is GPL-3.0 as an invoked server, not a trap')
  assert.equal(lic.licenseTrapFor('npm:@typescript/native-preview')?.severity, 'note')
  const from = lic.manifestDeps('Dockerfile', 'FROM --platform=linux/amd64 docker.io/library/node:22 AS b\n')
  assert.deepEqual(from.map((d) => d.dep), ['docker:node', 'docker:node:22'])
})
