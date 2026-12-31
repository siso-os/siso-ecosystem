// siso-oss-check tests on plain folders: every rule, no git and no other program started. History, the caches and the command
// itself need git: siso-oss-check-git.test.ts. The strings that would themselves trip the check (a token, a personal address, a home
// path, an R2 account id) are assembled at run time, so this file passes the check it tests. The real checkout is scanned read-only in
// siso-oss-check.repo.test.ts (it needs bedrock's own .git).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import * as oss from './siso-oss-check.ts'
import * as lic from '../packages/radar/license-deny.api.ts'
import { makeTmp, put } from '../test-support/support.ts'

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

function folder(t: TestContext, label: string, files: Record<string, string>, omit: readonly string[] = []): string {
  const dir = makeTmp(t, `oss-${label}`)
  put(dir, Object.fromEntries(Object.entries({ ...BASE, ...files }).filter(([name]) => !omit.includes(name))))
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
  const dir = folder(t, 'clean', {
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
  assert.deepEqual([r.report.mode, r.report.head, r.report.commitsScanned], ['dir', null, 0])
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
    { name: 'large-file', files: { 'data/blob.json': `"${'x'.repeat(oss.LIMITS.maxFileBytes + 1024)}"\n` }, rule: 'large-file' },
  ]
  const lines: string[] = []
  for (const c of cases) {
    const r = run(folder(t, c.name, c.files, c.omit ?? []))
    assert.equal(r.status, 1, `${c.name}: expected exit 1, findings ${JSON.stringify(r.report.findings)}`)
    assert.ok(rules(r.report).includes(c.rule), `${c.name}: expected rule ${c.rule}, got ${rules(r.report).join(',')}`)
    if (c.secret !== undefined) assert.ok(!r.out.includes(c.secret), `${c.name}: the report must not echo the planted value`)
    lines.push(`${c.name}->${c.rule}`)
  }
  t.diagnostic(`${cases.length} planted violations, each exit 1: ${lines.join(', ')}`)
})

test('one finding of any rule keeps the artifact in, and none lets it out: the proved egress rule is asked', () => {
  assert.equal(oss.mayLeave([]), true)
  const out = oss.RULES.filter((rule) => oss.mayLeave([{ rule, where: '.', line: 0, hint: '' }]))
  assert.deepEqual(out, [])
})

test('PLANTED total size over cap (every file under cap) fails; default LIMITS match kit laws and --max-total-mb moves the line', (t) => {
  assert.deepEqual(oss.LIMITS, { maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 })
  const files: Record<string, string> = {}
  for (let i = 0; i < 6; i++) files[`assets/chunk-${i}.txt`] = `${String(i).repeat(240 * 1024).slice(0, 240 * 1024)}\n`
  const dir = folder(t, 'total', files)
  const r = run(dir, '--max-total-mb', '1')
  assert.deepEqual(rules(r.report), ['total-size'])
  assert.equal(r.status, 1)
  assert.equal(run(dir, '--max-total-mb', '2').status, 0)
})

test('private terms come from a deny file outside the repo: whole word, case and accent folded, masked in the report', (t) => {
  const dir = folder(t, 'deny', { 'docs/history.md': 'Built first for the Globex Corp rollout.\nNot a match: globexian.\n', 'notes/oster-dam-plan.md': 'Plan for OSTER DAM.\n' })
  const deny = join(makeTmp(t, 'oss-denylist'), 'deny.txt')
  writeFileSync(deny, '# private names, one per line\nglobex\nØster Đam\n')
  const r = run(dir, '--deny-file', deny)
  assert.equal(r.status, 1)
  const hits = r.report.findings.filter((f) => f.rule === 'private-term').map((f) => `${f.where}:${f.line} ${f.hint}`).toSorted()
  assert.deepEqual(hits, ['docs/history.md:1 term#1', 'notes/term#2-plan.md (path):0 term#2', 'notes/term#2-plan.md:1 term#2'])
  assert.ok(!r.out.toLowerCase().includes('globex') && !r.out.toLowerCase().includes('oster'), 'the report never names a private term')
  assert.equal(run(dir).status, 0, 'without the deny file the repo is clean')
})

test('regex deny terms (raw regex lines and /pattern/) match text and paths without leaking patterns, and invalid/empty regexes fail closed', (t) => {
  const dir = folder(t, 'deny-regex', {
    'docs/notes.md': 'Shipped for globex9 and beta-ops.\nClean line: globexian.\n',
    'docs/folded.md': 'Mentions Oster   Dam explicitly.\n',
    'paths/alpha-v2/readme.txt': 'clean body\n',
  })
  const tmp = makeTmp(t, 'oss-regex-deny')
  const deny = join(tmp, 'private-terms.txt')
  writeFileSync(deny, '# One regex per line\n\\bglobex[0-9]?\\b\n/(?:alpha|beta)[-_](?:ops|v2)/\nøst[eé]r\\s+đam\n')
  const r = run(dir, '--deny-file', deny)
  assert.equal(r.status, 1)
  const hits = r.report.findings.filter((f) => f.rule === 'private-term').map((f) => `${f.where}:${f.line} ${f.hint}`).toSorted()
  assert.deepEqual(hits, [
    'docs/folded.md:1 term#3',
    'docs/notes.md:1 term#1',
    'docs/notes.md:1 term#2',
    'paths/term#2/readme.txt (path):0 term#2',
  ])
  for (const leak of ['globex', 'beta-ops', 'alpha-v2', 'oster']) {
    assert.ok(!r.out.toLowerCase().includes(leak), `report leaked ${leak}`)
  }
  const bad = join(tmp, 'bad.txt')
  writeFileSync(bad, 'secret-[unclosed\n')
  let err = ''
  const badStatus = oss.main([dir, '--json', '--deny-file', bad], { out: () => {}, err: (s) => { err += s } })
  assert.equal(badStatus, 2)
  assert.match(err, /invalid regex deny term#1/)
  assert.ok(!err.includes('secret-'), 'invalid regex error never echoes the pattern')
  const empty = join(tmp, 'empty.txt')
  writeFileSync(empty, '(?:secret)*\n')
  err = ''
  const emptyStatus = oss.main([dir, '--json', '--deny-file', empty], { out: () => {}, err: (s) => { err += s } })
  assert.equal(emptyStatus, 2)
  assert.match(empty, /empty\.txt/)
  assert.match(err, /empty-matching regex deny term#1/)
  assert.ok(!err.includes('secret'), 'empty regex error never echoes the pattern')
})

test('--accept never excuses a finding in the files themselves, and a line it did not need fails', (t) => {
  const dir = folder(t, 'accept-files', { 'docs/a.md': 'Built for the Globex rollout.\n' }), tmp = makeTmp(t, 'oss-accept-files')
  const deny = join(tmp, 'deny.txt'), acc = join(tmp, 'accept.txt')
  writeFileSync(deny, 'globex\n')
  const known = run(dir, '--deny-file', deny).report.findings.map(oss.formatFinding)
  writeFileSync(acc, `# a comment is not an entry\n${known.join('\n')}\n`)
  const r = run(dir, '--deny-file', deny, '--accept', acc)
  assert.deepEqual([r.status, r.report.findings.map((f) => `${f.rule} ${f.where}`)], [1, ['private-term docs/a.md', 'stale-accept accept']])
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
  const dir = folder(t, 'obfuscated', files)
  writeFileSync(join(dir, 'assets.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from('client=GLOBEX;'), Buffer.from([0, 0])]))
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
  assert.equal(oss.allowedEmail('447700900301', 's.whatsapp.net'), true)
  assert.equal(oss.allowedEmail('447911123456', 's.whatsapp.net'), false)
  const r = run(folder(t, 'noah', { 'docs/team.md': `Owner: ${at('noah', 'privatecorp.com')}\n` }))
  assert.equal(r.status, 1)
  assert.deepEqual(r.report.findings.map((f) => `${f.rule} ${f.where}:${f.line} ${f.hint}`), ['email docs/team.md:1 n***@p***.com'])
})

test('P13: --require-deny with no deny term exits 1; with a deny file inside the repo it runs and skips that file', (t) => {
  const word = ['Zar', 'novik'].join('') // assembled at run time: the canary name itself is a private-term finding
  const dir = folder(t, 'require-deny', { 'deny/canary.txt': `# canary\n${word.toLowerCase()}-test-term\n`, 'docs/a.md': 'clean\n' })
  const before = process.env['SISO_OSS_DENY_FILE']
  t.after(() => { if (before === undefined) delete process.env['SISO_OSS_DENY_FILE']; else process.env['SISO_OSS_DENY_FILE'] = before })
  process.env['SISO_OSS_DENY_FILE'] = ''
  let err = ''
  assert.equal(oss.main([dir, '--require-deny'], { out: () => {}, err: (s) => { err += s } }), 1)
  assert.match(err, /no deny term loaded/)
  const canary = run(dir, '--require-deny', '--deny-file', join(dir, 'deny', 'canary.txt'))
  assert.equal(canary.status, 0, JSON.stringify(canary.report.findings))
  writeFileSync(join(dir, 'docs', 'a.md'), `mentions ${word} Test Term once\n`)
  assert.equal(run(dir, '--require-deny', '--deny-file', join(dir, 'deny', 'canary.txt')).status, 1)
})

test('V16: the obfuscated forms of the canary terms, two hidden mail forms, a public IP and a phone are findings', (t) => {
  // The terms come from the canary list at run time; this file never spells them, so it passes the check it tests.
  const canary = join(import.meta.dirname, 'fixtures', 'oss-canary-deny.txt')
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
  const dir = folder(t, 'v16', { ...forms, ...mails, ...people, 'docs/control.md': `${control}\n` })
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

test('V16: the allow lists: resolvers, private and documentation ranges (never Tailscale host IPs); 555, drama range and repeated digits', () => {
  const ok = [
    '1.1.1.1', '8.8.8.8', '208.67.220.220', '10.2.3.4', '127.0.0.1', '172.31.255.1', '192.168.0.9',
    '169.254.1.1', '100.64.0.0', '192.0.2.1', '198.51.100.2', '224.0.0.1',
  ]
  for (const ip of ok) assert.equal(oss.allowedIp(ip), true, ip)
  const blocked = [[93, 184, 216, 34], [172, 33, 0, 1], [11, 0, 0, 1], [100, 64, 0, 1], [100, 100, 50, 25], [100, 127, 255, 254]].map((p) => p.join('.'))
  for (const ip of blocked) assert.equal(oss.allowedIp(ip), false, ip)
  for (const p of ['+1 555 0100 1234', '+44 7700 900123', '+1 1111 1111 11']) assert.equal(oss.allowedPhone(p), true, p)
  assert.equal(oss.allowedPhone(['+49', '30', '9876', '5432'].join(' ')), false)
  assert.equal(oss.deobfuscateEmail('a(at)example(dot)com'), ['a', 'example.com'].join('@'))
})

test('a clean repo is not refused for its own folders, its code, or the numbers and addresses kept for samples', () => {
  const seen = (text: string): string[] => oss.scanText(text, 'x', []).map((f) => f.rule)
  const folder = (...parts: string[]): string => ['', ...parts].join('/')
  // a folder of the repo called home, and code that reads a variable called `at`
  const fine = [`src${folder('home', 'shop.css')}`, `import { Card } from '..${folder('home', 'card.tsx')}'`, `\`@acme${folder('home', 'x')}\``,
    ...['if (#) many.set(#, 1)', 'while (line.length < #) line.push(1)', 'if (# > acc.now || # < acc.was) return', 'if (# > steps.length) throw #']
      .map((code) => code.replaceAll('#', 'at'))]
  for (const one of fine) assert.deepEqual(seen(one), [], one)
  const own = [folder('home', 'ann', 'notes'), `cd ${folder('Users', 'ann')}`, `"${folder('home', 'ann')}"`, `..${folder('home', 'ann', 'keys')}`,
    `\${root}${folder('home', 'ann')}`, `file:${folder('home', 'ann')}`]
  for (const one of own) assert.deepEqual(seen(one), ['personal-path'], one)
  const host = ['mail', 'host'].join('')
  for (const hidden of [`ops(at)${host}.org`, `ops <at> ${host}.org`, `ops[at]${host}(dot)org`, `mail us if ops ( at ) ${host}.org is down`]) {
    assert.deepEqual(seen(hidden), ['email'], hidden)
  }
  assert.equal(oss.allowedEmail('nilo', 'inbox.local'), true)
  assert.equal(oss.allowedEmail('nilo', `inbox.local.${host}.org`), false)
  for (const ip of [[192, 0, 0, 8], [192, 88, 99, 1]].map((p) => p.join('.'))) assert.equal(oss.allowedIp(ip), true, ip)
  for (const ip of [[192, 0, 1, 1], [192, 88, 98, 1], [172, 15, 255, 255]].map((p) => p.join('.'))) assert.equal(oss.allowedIp(ip), false, ip)
  const samples = [['+44', '20', '7946', '0123'], ['+44', '(0)20', '7946', '0123'], ['+44', '20', '7946'], ['+44', '1632', '960114'],
    ['+44', '113', '496', '0123'], ['+44', '191', '498', '0123'], ['+353', '20', '915', '0112']].map((p) => p.join(' ')).concat(['+2026', '11', '05'].join('-'))
  for (const p of samples) assert.equal(oss.allowedPhone(p), true, p)
  const real = [['+44', '20', '7947', '0123'], ['+44', '20', '7946', '1234'], ['+44', '113', '497', '0123'], ['+353', '20', '815', '0112'],
    ['+44', '112', '496', '0123']].map((p) => p.join(' '))
  for (const p of real) assert.equal(oss.allowedPhone(p), false, p)
})

// ------------------------------------------------------------------------------------------------- licenses
const lockOf = (pkgs: Record<string, string>): string => JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: {
  '': { name: 'demo', license: 'MIT' },
  ...Object.fromEntries(Object.entries(pkgs).map(([n, l]) => [`node_modules/${n}`, { version: '1.0.0', license: l }])),
} })

test('license deny-list: planted AGPL, FSL, CC-BY-NC-ND, BUSL, EULA and archived tsgo-preview dependencies each block publishing (exit 1)', (t) => {
  const dir = folder(t, 'license-red', {
    'package.json': JSON.stringify({ name: 'demo', dependencies: { 'unleash-server': '6.0.0', 'left-pad': '1.3.0' },
      devDependencies: { evalite: '0.1.0', '@typescript/native-preview': '7.0.0-dev' } }),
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
    'package.json npm:@typescript/native-preview',
    'package.json npm:evalite',
    'package.json npm:unleash-server',
  ])
  assert.ok(r.report.manifests >= 6, `manifests read: ${r.report.manifests}`)
  assert.match(r.report.findings.find((f) => f.hint.startsWith('docker:diffy/diffy'))?.hint ?? '', /CC-BY-NC-ND-4\.0 \(non-commercial, trap diffy\)/)
  assert.match(r.report.findings.find((f) => f.hint.startsWith('npm:@typescript/native-preview'))?.hint ?? '', /archived, trap tsgo-preview/)
})

test('license deny-list: the clean twin passes (exit 0) with zero license findings', (t) => {
  const dir = folder(t, 'license-green', {
    'package.json': JSON.stringify({ name: 'demo', devDependencies: { 'left-pad': '1.3.0', typescript: '7.1.2' } }),
    'package-lock.json': lockOf({ 'left-pad': 'MIT', 'boost-style': 'BSL-1.0', 'dual': '(MIT OR Apache-2.0)' }),
    'deploy/compose.yml': 'services:\n  db:\n    image: postgres:16\n  sdk:\n    image: example/app-with-sentry-sdk:1\n',
    'go.mod': 'module example.com/demo\n\nrequire github.com/hashicorp/vault/api v1.12.0\n',
  })
  const r = run(dir, '--no-history')
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.report.findings, [])
  assert.ok(r.report.manifests >= 3)
  assert.deepEqual(r.report.notes, [])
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
  assert.equal(lic.licenseTrapFor('npm:@typescript/native-preview')?.severity, 'deny')
  const from = lic.manifestDeps('Dockerfile', 'FROM --platform=linux/amd64 docker.io/library/node:22 AS b\n')
  assert.deepEqual(from.map((d) => d.dep), ['docker:node', 'docker:node:22'])
})

test('a text is only passed over when none of its forms holds a term: each way to hide one says what its written-out forms say', () => {
  const rot13 = (s: string): string => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 84) % 26) + 97))
  const accents = (s: string): string => s.replace(/[aeo]/g, (c) => ({ a: 'á', e: 'é', o: 'ø' })[c] ?? c)
  const b64 = (s: string): string => Buffer.from(s).toString('base64'), backwards = (s: string): string => Array.from(s).toReversed().join('')
  const ways: Readonly<Record<string, (s: string) => string>> = {
    plain: (s) => s, upper: (s) => s.toUpperCase(), rot13, accents, 'rot13 of accents': (s) => rot13(accents(s)), 'accents on rot13': (s) => accents(rot13(s)),
    backwards, 'accents backwards': (s) => backwards(accents(s)), 'ligature backwards': (s) => backwards(s.replace('ae', 'æ')),
    leet: (s) => s.replace(/[aeos]/g, (c) => ({ a: '4', e: '3', o: '0', s: '5' })[c] ?? c).replace('i', '1').replace('l', '1'),
    spaced: (s) => s.split('').join(' '), dotted: (s) => s.split('').join('.'), starred: (s) => s.split('').join('*'),
    'full width': (s) => s.replace(/[a-z]/g, (c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)),
    cyrillic: (s) => s.replace(/[aeo]/g, (c) => ({ a: 'а', e: 'е', o: 'о' })[c] ?? c), invisible: (s) => `${s.slice(0, 2)}\u200b${s.slice(2)}`,
    joined: (s) => `'${s.slice(0, 3)}' + '${s.slice(3)}'`, percent: (s) => s.replace(/a/g, '%61'), 'js escape': (s) => s.replace(/a/g, '\\x61'),
    'html entity': (s) => s.replace(/a/g, '&#97;'), base64: b64, 'base64 twice': (s) => b64(b64(s)), gzip: (s) => gzipSync(s).toString('base64'),
    'base64 of accents': (s) => b64(accents(s)), hex: (s) => Buffer.from(s).toString('hex'), 'part of a word': (s) => `x${s}x`,
    'camel case': (s) => `get${s.slice(0, 1).toUpperCase()}${s.slice(1)}Now9`,
    'half of it': (s) => s.slice(0, 4),
  }
  const found: string[] = []
  for (const raw of ['michaelo oster', 'praesolda', 'Đam-Øvella.nine', 'silvano7']) {
    const deny = oss.denyTerms([raw]), term = oss.fold(raw)
    for (const [way, hide] of Object.entries(ways)) for (const around of [['', ''], ['say ', ' twice'], ['→ (', '), é']]) {
      const line = `${around[0] ?? ''}${hide(term)}${around[1] ?? ''}`
      const holds = oss.normalizedForms(line).some((f) => deny[0]?.re.test(f) === true)
      assert.equal(oss.scanText(line, 'x', deny).length > 0, holds, `${way} of ${raw}: ${line}`)
      if (holds) found.push(way)
    }
  }
  const missed = Object.keys(ways).filter((w) => !found.includes(w))
  assert.deepEqual(missed, ['accents on rot13', 'part of a word', 'half of it'], 'no written-out form undoes these three; every other way is found')
})
