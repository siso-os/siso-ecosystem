// Shadow only. Compare the full public report, including order and redaction.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { isRecord, parseJson } from '../packages/contract/contract.api.ts'
import { KIT_ROOT, makeTmp, put } from '../test-support/support.ts'
import { formatFinding, RULES, type Report } from './siso-oss-check.ts'

let ownTarget: string | null = null
const target = process.env['CARGO_TARGET_DIR'] ?? (ownTarget = mkdtempSync(join(tmpdir(), 'siso-leak-scan-')))
const binary = process.env['SISO_LEAK_SCAN_BIN'] ?? join(target, 'release', 'siso-leak-scan')
after(() => { if (ownTarget) rmSync(ownTarget, { recursive: true, force: true }) })
const env = { ...process.env, PATH: join(homedir(), '.cargo', 'bin') + ':' + (process.env['PATH'] ?? ''),
  TZ: 'UTC', CARGO_TARGET_DIR: target, SISO_OSS_DENY_FILE: '' }
const run = (cmd: string, args: string[], cwd = KIT_ROOT) => {
  const start = performance.now()
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' })
  if (r.error) throw r.error
  return { status: r.status, out: r.stdout, err: r.stderr, ms: performance.now() - start }
}
before(() => {
  if (process.env['SISO_LEAK_SCAN_BIN']) return
  const r = run('cargo', ['build', '--offline', '--locked', '--release'], join(KIT_ROOT, 'crates', 'siso-leak-scan'))
  assert.equal(r.status, 0, r.err)
})
function git(cwd: string, ...args: string[]): string {
  const r = run('git', ['-c', 'user.name=siso-ecosystem', '-c', 'user.email=ecosystem@localhost.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], cwd)
  assert.equal(r.status, 0, r.err)
  return r.out.trim()
}
function isReport(r: unknown): r is Report {
  if (!isRecord(r) || r['schema'] !== 'siso.oss-check/1' || !Array.isArray(r['findings']) || !isRecord(r['counts'])) return false
  const rule = (v: unknown) => RULES.some(name => name === v)
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  return (r['mode'] === 'git' || r['mode'] === 'dir') && (r['head'] === null || typeof r['head'] === 'string') &&
    typeof r['ok'] === 'boolean' && Array.isArray(r['notes']) && r['notes'].every((v: unknown) => typeof v === 'string') &&
    ['files', 'bytes', 'commitsScanned', 'commitsCached', 'manifests', 'accepted'].every(k => count(r[k])) &&
    Object.entries(r['counts']).every(([k, n]) => rule(k) && count(n)) &&
    r['findings'].every((f: unknown) => isRecord(f) && rule(f['rule']) && count(f['line']) &&
      typeof f['where'] === 'string' && typeof f['hint'] === 'string')
}
function scan(native: boolean, args: string[]) {
  const r = native ? run(binary, [...args, '--json']) :
    run(process.execPath, ['bin/siso-oss-check.ts', ...args, '--json'])
  assert.ok(r.status === 0 || r.status === 1, r.err)
  const report = parseJson(r.out)
  assert.ok(isReport(report), r.err)
  assert.equal(r.status, report.ok ? 0 : 1)
  return { ms: r.ms, report }
}
function parity(dir: string, history: boolean, ...args: string[]): Report {
  const reference = scan(false, [dir, '--no-cache', ...(history ? [] : ['--no-history']), ...args])
  const shadow = scan(true, [history ? '--git-history' : '--tree', dir, ...args])
  assert.deepEqual(shadow.report, reference.report)
  return reference.report
}

const docs = { LICENSE: 'MIT', 'README.md': '# fixture' }
const sample = 'aBcD37FhIjK5mN9qRst8WXYZ'
const token = ['ghp', '_', sample, sample.slice(0, 12)].join('')
const addr = ['probe', ['fixture', 'org'].join('.')].join('@')
const privatePath = ['', 'Users', 'fixture-42', 'src'].join('/')
const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64')

test('native shadow agrees on credential shapes, private data, caps, bindings and manifest traps', t => {
  const dir = makeTmp(t)
  const id = '1234abcd'.repeat(4)
  const jwt = ['eyJ' + sample, 'eyJ' + sample, sample].join('.')
  const shapes = [
    token, 'github_pat_' + sample.repeat(3), 'AKIA' + 'Q3EB'.repeat(4), 'xoxb-' + sample,
    'sk_live_' + sample, 'AIza' + sample + sample.slice(0, 11), 'npm_' + sample + sample.slice(0, 12),
    'sk-ant-' + sample, ['sk-proj-', sample, 'T3BlbkFJ', sample].join(''), jwt,
    'CF_API_TOKEN=' + sample.repeat(2), ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' '),
    'client_secret = "' + sample + '"',
  ]
  put(dir, {
    'credentials.txt': [...shapes, 'x'.repeat(20001) + ' ' + token].join('\n'),
    'contacts.md': [addr, addr.replace('@', '%40'), addr.replace('@', ' [at] ').replace('.', ' (dot) '),
      [100, 64, 0, 1].join('.'), ['+49', '30', '9876', '5432'].join(' '), privatePath,
      ['C:', 'Users', 'fixture-42'].join('\\')].join('\n'),
    'bindings': [[id + '.r2.cloudflarestorage.com', 'probe-data'].join('/'), 'pub-' + id + '.r2.dev', 'account_id=' + id,
      '[[r2_buckets]]', ['bucket_name =', '"probe-data"'].join(' ')].join('\n'),
    'controls': 'https://example.org/home/index icon@2x.png 192.0.2.4 100.64.0.0 (212) 555-0100',
    '.gitmodules': '', 'package.json': { devDependencies: { evalite: '0' } },
    'package-lock.json': { packages: { 'node_modules/probe': { license: 'AGPL-3.0' } } },
    'pipeline.yml': 'image: getsentry/sentry:24\n- uses: gitleaks/gitleaks-action@v2',
    'go.mod': 'require go.k6.io/k6 v0.1.0', 'Dockerfile': 'FROM hashicorp/vault:1', 'requirements.txt': 'skyvern==1',
  })
  symlinkSync(privatePath, join(dir, 'target'))
  writeFileSync(join(dir, 'large'), Buffer.alloc(1 << 20))
  const r = parity(dir, false, '--max-file-kb', '1', '--max-total-mb', '1')
  assert.deepEqual(r.counts, { secret: shapes.length + 1, email: 3, 'ip-address': 1, phone: 1, 'personal-path': 3,
    'r2-id': 5, gitmodules: 1, 'large-file': 2, 'total-size': 1, 'missing-license': 1, 'missing-readme': 1, license: 7 })
  for (const value of [token, addr, privatePath, id]) assert.ok(!JSON.stringify(r).includes(value))
})

test('native shadow agrees on hidden deny terms, binary strings, regexes and path masking', t => {
  const dir = makeTmp(t)
  const deny = join(dir, 'deny.txt')
  const term = 'quartz'
  const forms = ['quаrtz', 'quártz', 'qu\u200bartz', 'ｑｕａｒｔｚ', 'quartzClient', 'ztrauq', 'dhnegm',
    'q u a r t z', 'q.u.a.r.t.z', 'qua-rtz', 'qu4r7z', 'qu%61rtz', '\\x71u\\u0061rtz', '&#113;uartz',
    "'qua' + 'rtz'", b64(term), b64(b64(term)), b64(gzipSync(term)), Buffer.from(term).toString('hex')]
  put(dir, { ...docs, 'deny.txt': term + '\nØrbital Đust\n/(?:violet|cyan)[-_]ops/\n\\bprobe[0-9]?\\b',
    'cases': forms.join('\n'), 'masked/cyan-ops.txt': 'probe7', 'split': '// orbital\n// dust', 'control': 'quartzes' })
  writeFileSync(join(dir, 'data'), Buffer.from('\0\0' + term + '\0'))
  const r = parity(dir, false, '--deny-file', deny)
  assert.equal(r.counts['private-term'], forms.length + 4)
  assert.ok(r.findings.some(f => f.hint.includes('split across lines')))
  assert.ok(!JSON.stringify(r).includes('cyan-ops'))
  for (const bad of ['', '# comment', '(?:probe)*', '[broken']) {
    writeFileSync(deny, bad)
    assert.equal(run(binary, ['--tree', dir, '--deny-file', deny]).status, 2)
  }
  rmSync(deny)
  assert.equal(run(binary, ['--tree', dir, '--deny-file', deny]).status, 2)
})

test('history, range, private paths, acceptance, stale entries and cache invalidation', t => {
  const dir = makeTmp(t)
  const tmp = makeTmp(t)
  const deny = join(tmp, 'deny')
  const accept = join(tmp, 'accepted')
  const args = ['--deny-file', deny]
  const cached = ['--git-history', dir, '--cache-dir', tmp, ...args]
  writeFileSync(deny, 'quartz\nviolet\n')
  git(dir, 'init', '-q')
  put(dir, { ...docs, 'a': 'cobalt' })
  const commit = (msg: string) => {
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', msg)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const base = commit('init')
  assert.equal(scan(true, cached).report.commitsCached, 0)
  assert.equal(scan(true, cached).report.commitsCached, 1)
  writeFileSync(deny, 'cobalt')
  assert.equal(scan(true, cached).report.counts['private-term'], 1)
  writeFileSync(deny, 'quartz\nviolet\n')
  put(dir, { 'quartz.txt': '\n++' + token + '\n' + addr })
  git(dir, 'add', '-A')
  git(dir, '-c', 'author.name=Violet', '-c', 'author.email=' + addr, 'commit', '-qm', 'quartz')
  rmSync(join(dir, 'quartz.txt'))
  const head = commit('remove')
  const r = parity(dir, true, ...args)
  assert.equal(r.counts.secret, 1)
  assert.equal(r.counts.email, 1)
  assert.equal(r.counts['private-term'], 2)
  assert.equal(scan(true, cached).report.commitsCached, 0)
  const range = [base, head].join('..')
  assert.deepEqual(scan(true, ['--repo', dir, '--git-range', range, ...args]).report.findings, r.findings)
  assert.equal(scan(true, ['--repo', dir, '--private-paths', range, ...args]).report.counts['private-term'], 1)
  writeFileSync(accept, r.findings.map(formatFinding).join('\n'))
  assert.equal(parity(dir, true, ...args, '--accept', accept).ok, true)
  writeFileSync(accept, 'obsolete')
  assert.equal(parity(dir, true, ...args, '--accept', accept).counts['stale-accept'], 1)
})

test('matched cold and warm check of the real committed tree and reachable history', t => {
  // A disposable clone lets Node populate its own default cache without writing to the checkout.
  const tmp = makeTmp(t)
  const dir = join(tmp, 'snapshot')
  git(tmp, 'clone', '--quiet', '--shared', '--no-checkout', KIT_ROOT, dir)
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(KIT_ROOT, 'rev-parse', 'HEAD'))
  for (const history of [false, true]) {
    const mode = history ? 'history' : 'tree'
    const node = [dir, ...(history ? [] : ['--no-history'])]
    const rust = [history ? '--git-history' : '--tree', dir, '--cache-dir', join(tmp, mode)]
    const cold = scan(false, node)
    const native = scan(true, rust)
    assert.deepEqual(native.report, cold.report)
    const warmMedian = (isNative: boolean, args: string[]) => {
      const samples = Array.from({ length: 3 }, () => {
        const warm = scan(isNative, args)
        assert.deepEqual({ ...warm.report, commitsCached: 0 }, cold.report)
        if (isNative) assert.equal(warm.report.commitsCached, cold.report.commitsScanned)
        return warm.ms
      })
      return samples.toSorted((a, b) => a - b)[1] ?? 0
    }
    const nodeWarm = warmMedian(false, node)
    const rustWarm = warmMedian(true, rust)
    assert.ok(cold.ms > 0 && native.ms > 0 && nodeWarm > 0 && rustWarm > 0)
    t.diagnostic(JSON.stringify({ mode, files: cold.report.files, commits: cold.report.commitsScanned, counts: cold.report.counts,
      node_ms: cold.ms, rust_ms: native.ms, node_warm_ms: nodeWarm, rust_warm_ms: rustWarm, speedup: cold.ms / native.ms }))
    rmSync(join(dir, '.out'), { recursive: true, force: true })
  }
})
