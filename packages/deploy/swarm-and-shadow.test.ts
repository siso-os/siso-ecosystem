// Proofs for deploy/swarm-and-shadow.ts. Real where this host allows it: git parses and runs the mergiraf driver stanza
// (a recording stand-in does the merge with git merge-file), PyYAML and tomllib parse the generated YAML and TOML, two
// real Node HTTP servers in /tmp are the primary and the shadow, the generated Worker runs in Node AND in real workerd
// (wrangler dev), and the shadow diff catches a planted 1-cent drift. mergiraf, jj, nginx, OBI, otelcol, Schemathesis
// and Bombadil are not installed here: their MISSING path must fail closed, and fakes prove only the wiring.
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  ALLOWED_KEYS, assertDrillCreator, assertDrillOrigin, BLOCKED_VALUES, classifyOrigin, diffSamples, MERGIRAF_DRIVER, normalizeJson, obiConfig, type ObiConfig,
  type ObiSpec, PII_KEYS, planNightlyFuzz, Refused, renderNginxMirror, renderObi, renderShadowWorker, renderSwarmConfig, type ShadowSpec, swarmPlan, validateNginxMirror,
  validateObi, validateShadowWorker, validateSwarmConfig,
} from './swarm-and-shadow.ts'
import { mapBounded } from '../contract/contract.api.ts'
import { fakeBin, git, loopbackPorts, makeTmp, must, put, requireTool, runTs } from '../../test-support/harness.ts'

const KIT = 'packages/deploy/swarm-and-shadow.ts'
const BASE_PATH = ['/usr/bin', '/bin'].join(':')
const nodeDir = process.execPath.slice(0, process.execPath.lastIndexOf('/'))

// The 31-vector LIVE blocklist (siso-bedrock's dev-fuzz-guard vectors, ported to the neutral apex acme.example).
const REFUSED = [
  'https://app.acme.example', 'https://app.acme.example/board', 'https://streaming.acme.example', 'https://stream.acme.example', 'https://models.acme.example/x',
  'https://acme.example', 'https://APP.ACME.EXAMPLE', 'https://app.acme.example.', 'https://app.acme.example:8443/', 'http://app.acme.example',
  'https://dev.acme.example@app.acme.example/', 'https://dev.acme.example:x@app.acme.example/', 'https://dev.acme.example@127.0.0.1/',
  'https://dev.acme.example.evil.com', 'https://evildev.acme.example.example.org', 'https://notdev.acme.example', 'https://x.acme.example', 'https://devacme.example',
  'https://example.com', 'http://8.8.8.8', 'http://0.0.0.0', 'http://[::]', 'http://10.0.0.5', 'http://192.168.1.2:3000', 'http://127.0.0.1.nip.io', 'file:///etc/passwd',
  'javascript:alert(1)', 'ftp://localhost', 'not a url', '', 'localhost:3000',
]
const ALLOWED = ['http://localhost:3000', 'http://127.0.0.1:5173/board/', 'http://127.1.2.3', 'http://[::1]:8080', 'http://app.localhost:3000', 'https://dev.acme.example',
  'https://dev.acme.example/model/', 'https://DEV.acme.example.', 'https://drill1.dev.acme.example', 'http://2130706433/', 'http://0x7f.1/']

test('LIVE guard: all 31 LIVE, userinfo-trick, lookalike, public, private and non-http vectors are refused; loopback and DEV pass', () => {
  assert.equal(REFUSED.length, 31)
  for (const u of REFUSED) assert.equal(classifyOrigin(u).allowed, false, `${u} must be refused (${classifyOrigin(u).reason})`)
  for (const u of ALLOWED) assert.equal(classifyOrigin(u).allowed, true, `${u}: ${classifyOrigin(u).reason}`)
  assert.deepEqual(['https://app.acme.example', 'https://dev.acme.example', 'http://localhost', 'https://example.com', 'ftp://x'].map((u) => classifyOrigin(u).kind), ['live', 'dev', 'loopback', 'other', 'invalid'])
  assert.throws(() => assertDrillOrigin('https://models.acme.example'), (e: unknown) => e instanceof Refused && /REFUSED .*LIVE/.test(e.message))
  // the policy is data: another apex gets the same protection
  assert.equal(classifyOrigin('https://app.other.test', { apex: 'other.test', devHost: 'dev.other.test' }).kind, 'live')
  for (const ok of ['drill-a', 'drill-night-1']) assertDrillCreator(ok)
  for (const bad of ['alice', 'drill-', 'Drill-x', 'drill-x;rm', 'drill_x', 'real-creator', '', ' drill-a', 'drill-a\n']) assert.throws(() => assertDrillCreator(bad), Refused, bad)
})

// --------------------------------------------------------------------------------------------------- fuzz
const DEV_TARGET = { name: 'api', base: 'https://dev.acme.example', schema: 'https://dev.acme.example/openapi.json', ui: 'https://dev.acme.example/app/' }

test('planNightlyFuzz: exact Schemathesis 4 and Bombadil argv for DEV; any LIVE URL or non-drill creator refuses the whole plan', () => {
  const steps = planNightlyFuzz({ targets: [DEV_TARGET, { name: 'local', base: 'http://127.0.0.1:3000', schema: './openapi.json', ui: null }], creators: ['drill-a'], seed: 7, reportDir: '/r', timeLimit: '15m', maxExamples: 50 })
  assert.deepEqual(steps.map((s) => s.argv.join(' ')), [
    'st run https://dev.acme.example/openapi.json --url https://dev.acme.example --phases examples,coverage,fuzzing,stateful --max-examples 50 --seed 7 --workers 1 --request-timeout 10 --max-response-time 5 --report junit --report-dir /r/api-drill-a --header X-Drill-Creator: drill-a',
    'bombadil browser test --headless --exit-on-violation --time-limit=15m --output-path /r/api-drill-a.trace --header X-Drill-Creator=drill-a https://dev.acme.example/app/',
    'st run ./openapi.json --url http://127.0.0.1:3000 --phases examples,coverage,fuzzing,stateful --max-examples 50 --seed 7 --workers 1 --request-timeout 10 --max-response-time 5 --report junit --report-dir /r/local-drill-a --header X-Drill-Creator: drill-a',
  ])
  let refused = 0
  for (const live of REFUSED) {
    for (const field of ['base', 'schema', 'ui'] as const) {
      if (field === 'schema' && !/^[a-z]+:/i.test(live)) continue // a bare string is a schema file path, judged below
      assert.throws(() => planNightlyFuzz({ targets: [DEV_TARGET, { ...DEV_TARGET, name: 'x', [field]: live }], creators: ['drill-a'], seed: 1, reportDir: '/r' }), Refused, `${field}=${live}`)
      refused++
    }
  }
  assert.ok(refused >= 80, `${refused} refusals`)
  for (const creators of [['drill-a', 'alice'], [], ['real-1']]) assert.throws(() => planNightlyFuzz({ targets: [DEV_TARGET], creators, seed: 1, reportDir: '/r' }), Refused)
  for (const timeLimit of ['3h', '0m', 'soon', '20']) assert.throws(() => planNightlyFuzz({ targets: [DEV_TARGET], creators: ['drill-a'], seed: 1, reportDir: '/r', timeLimit }), Refused, timeLimit)
  assert.throws(() => planNightlyFuzz({ targets: [DEV_TARGET], creators: ['drill-a'], seed: 1, reportDir: '/r', creatorHeader: 'Authorization' }), Refused)
  assert.throws(() => planNightlyFuzz({ targets: [{ ...DEV_TARGET, schema: '--url=https://app.acme.example' }], creators: ['drill-a'], seed: 1, reportDir: '/r' }), Refused)
})

test('fuzz CLI --run: nothing launches for LIVE; a MISSING tool is never green; fakes on PATH launch only for DEV', (t) => {
  const dir = makeTmp(t, 'fuzz')
  const bin = join(dir, 'bin')
  const marks = join(dir, 'marks')
  mkdirSync(marks)
  fakeBin(bin, 'st', `if [ "$1" = "--version" ]; then echo "st 4.1.0"; exit 0; fi\necho "$@" > '${marks}/st'\nexit 0`)
  fakeBin(bin, 'bombadil', `if [ "$1" = "--version" ]; then echo "bombadil 0.8.1"; exit 0; fi\necho "$@" > '${marks}/bombadil'\nexit 0`)
  const run = (target: string, path: string, ...extra: string[]): ReturnType<typeof runTs> =>
    runTs(KIT, ['fuzz', 'plan', '--target', target, '--creator', 'drill-a', '--seed', '3', '--report-dir', join(dir, 'reports'), '--run', ...extra], { env: { PATH: path } })
  for (const live of ['https://app.acme.example', 'https://dev.acme.example@app.acme.example/', 'https://streaming.acme.example']) {
    const r = run(`name=api,base=${live},schema=${live}/openapi.json,ui=${live}`, `${bin}:${nodeDir}:${BASE_PATH}`)
    assert.equal(r.status, 2, live)
    assert.match(r.stderr, /REFUSED/)
    assert.deepEqual(readdirSync(marks), [], `${live}: nothing may launch`)
  }
  const dev = 'name=api,base=http://127.0.0.1:9,schema=http://127.0.0.1:9/openapi.json,ui=http://127.0.0.1:9/'
  const noSt = join(dir, 'only-bombadil')
  // This bombadil leaves a mark when it runs, so "nothing was run" is observed rather than assumed.
  fakeBin(noSt, 'bombadil', `if [ "$1" = "--version" ]; then echo "bombadil 0.8.1"; exit 0; fi\necho "$@" > '${marks}/bombadil-alone'\nexit 0`)
  const missing = run(dev, `${noSt}:${nodeDir}:${BASE_PATH}`)
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /st is MISSING: st is not on PATH \(nothing was run; the nightly fuzz is NOT green\)/)
  assert.deepEqual(readdirSync(marks), [], 'a MISSING tool means no step launches, not even the tools that are present')
  assert.doesNotMatch(missing.stdout, /^(PASS|FAIL) /m)
  assert.equal(existsSync(join(dir, 'reports')), false, 'no report dir is made when nothing runs')
  const ok = run(dev, `${bin}:${nodeDir}:${BASE_PATH}`)
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(readFileSync(join(marks, 'st'), 'utf8'), /^run http:\/\/127\.0\.0\.1:9\/openapi\.json --url http:\/\/127\.0\.0\.1:9 .*--header X-Drill-Creator: drill-a$/m)
  assert.match(readFileSync(join(marks, 'bombadil'), 'utf8'), /^browser test --headless --exit-on-violation --time-limit=20m .* http:\/\/127\.0\.0\.1:9\/$/m)
  fakeBin(bin, 'st', 'if [ "$1" = "--version" ]; then echo "st 4.1.0"; exit 0; fi\nexit 1')
  const red = run(dev, `${bin}:${nodeDir}:${BASE_PATH}`)
  assert.equal(red.status, 1)
  assert.match(red.stdout, /FAIL schemathesis api as drill-a \(exit 1\)/)
  const bad = runTs(KIT, ['fuzz', 'plan', '--target', dev, '--creator', 'alice', '--seed', '3', '--run'], { env: { PATH: `${bin}:${nodeDir}:${BASE_PATH}` } })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /REFUSED creator "alice"/)
})

// -------------------------------------------------------------------------------------------------- swarm
test('swarm doctor: INSTALLED vs MISSING vs BROKEN is explicit; a required tool that does not run exits 1', (t) => {
  const dir = makeTmp(t, 'swarm-doctor')
  const gitDir = join(dir, 'gitonly')
  fakeBin(gitDir, 'git', `exec ${requireTool('git')} "$@"`)
  const plain = runTs(KIT, ['swarm', 'doctor'], { env: { PATH: `${gitDir}:${nodeDir}` } })
  assert.equal(plain.status, 0, 'nothing required: the report is informational')
  assert.match(plain.stdout, /^git +INSTALLED +git version \d/m)
  assert.match(plain.stdout, /^mergiraf +MISSING +mergiraf is not on PATH$/m)
  assert.match(plain.stdout, /^jj +MISSING +jj is not on PATH$/m)
  const req = runTs(KIT, ['swarm', 'doctor', '--require', 'mergiraf,jj'], { env: { PATH: `${gitDir}:${nodeDir}` } })
  assert.equal(req.status, 1)
  assert.match(req.stdout, /PROBLEM mergiraf is required but MISSING/)
  assert.match(req.stdout, /PROBLEM jj is required but MISSING/)
  assert.match(req.stdout, /swarm: NOT ready/)
  const tools = join(dir, 'tools')
  fakeBin(tools, 'mergiraf', 'echo "mergiraf 0.16.1"')
  fakeBin(tools, 'jj', 'echo "jj 0.36.0"')
  const ready = runTs(KIT, ['swarm', 'doctor', '--require', 'git,mergiraf,jj', '--json'], { env: { PATH: `${tools}:${gitDir}:${nodeDir}` } })
  assert.equal(ready.status, 0, ready.stdout)
  assert.deepEqual((JSON.parse(ready.stdout) as { rows: { tool: string; status: string }[] }).rows.map((r) => `${r.tool} ${r.status}`), ['git INSTALLED', 'mergiraf INSTALLED', 'jj INSTALLED'])
  fakeBin(tools, 'jj', 'echo "jj: no config" >&2\nexit 1')
  const broken = runTs(KIT, ['swarm', 'doctor', '--require', 'jj'], { env: { PATH: `${tools}:${gitDir}:${nodeDir}` } })
  assert.equal(broken.status, 1)
  assert.match(broken.stdout, /^jj +BROKEN /m)
  fakeBin(gitDir, 'git', 'echo "git version 2.39.5"')
  const old = runTs(KIT, ['swarm', 'doctor', '--require', 'mergiraf'], { env: { PATH: `${tools}:${gitDir}:${nodeDir}` } })
  assert.equal(old.status, 1)
  assert.match(old.stdout, /git 2\.39\.5 is older than 2\.44\.0/)
})

test('swarm config: real git parses the driver stanza and runs it on a real merge; tomllib parses the jj config', (t) => {
  const out = join(makeTmp(t, 'swarm-cfg'), 'cfg')
  const r = runTs(KIT, ['swarm', 'config', '--out', out], { env: { PATH: `${nodeDir}:${BASE_PATH}` } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /mergiraf MISSING: the catch-all gitattributes line was written; run `swarm doctor --require mergiraf`/)
  assert.equal(runTs(KIT, ['swarm', 'config', '--out', out]).status, 2, 'a non-empty output dir is refused')
  const cfg = join(out, 'swarm', 'gitconfig')
  const gitGet = (key: string): string => spawnSync('git', ['config', '--file', cfg, '--get', key], { encoding: 'utf8' }).stdout.trim()
  assert.equal(gitGet('merge.mergiraf.driver'), MERGIRAF_DRIVER)
  assert.equal(gitGet('merge.mergiraf.name'), 'mergiraf')
  assert.equal(gitGet('merge.conflictstyle'), 'diff3')
  const toml = spawnSync(requireTool('python3'), ['-I', '-c', 'import sys,json,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: readFileSync(join(out, 'swarm', 'jj-config.toml'), 'utf8'), encoding: 'utf8' })
  assert.equal(toml.status, 0, toml.stderr)
  assert.deepEqual(JSON.parse(toml.stdout), { ui: { 'conflict-marker-style': 'git', 'merge-editor': 'mergiraf' } })

  // a real two-branch merge through the driver: git expands every placeholder and the stand-in merges with merge-file
  const repo = makeTmp(t, 'swarm-repo')
  const rec = join(makeTmp(t, 'swarm-rec'), 'argv')
  const stand = join(makeTmp(t, 'swarm-bin'), 'bin')
  fakeBin(stand, 'mergiraf', `printf '%s\\n' "$@" > '${rec}'\nexec git merge-file -L ours -L base -L theirs "$4" "$3" "$5"`)
  git(repo, 'init', '-q', '.')
  put(repo, { '.gitattributes': readFileSync(join(out, 'swarm', 'gitattributes'), 'utf8'), 'src/a.ts': 'export const a = 1\n\nexport const b = 2\n\nexport const c = 3\n' })
  git(repo, 'config', 'include.path', cfg)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  assert.equal(git(repo, 'check-attr', 'merge', '--', 'src/a.ts').trim(), 'src/a.ts: merge: mergiraf')
  git(repo, 'checkout', '-qb', 'agent-1')
  put(repo, { 'src/a.ts': 'export const a = 10\n\nexport const b = 2\n\nexport const c = 3\n' })
  git(repo, 'commit', '-qam', 'agent 1')
  git(repo, 'checkout', '-q', 'main')
  put(repo, { 'src/a.ts': 'export const a = 1\n\nexport const b = 2\n\nexport const c = 30\n' })
  git(repo, 'commit', '-qam', 'agent 2')
  const merge = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', 'merge', '--no-edit', 'agent-1'], { encoding: 'utf8', env: { ...process.env, PATH: `${stand}:${process.env['PATH'] ?? ''}` } })
  assert.equal(merge.status, 0, merge.stderr)
  assert.equal(readFileSync(join(repo, 'src/a.ts'), 'utf8'), 'export const a = 10\n\nexport const b = 2\n\nexport const c = 30\n')
  const argv = readFileSync(rec, 'utf8').trim().split('\n')
  assert.deepEqual([argv[0], argv[1], argv[5], argv[7], argv[9], argv[11], argv[12], argv[13], argv[14]], ['merge', '--git', '-s', '-x', '-y', '-p', 'src/a.ts', '-l', '7'])

  // planted weakenings are caught
  const files = renderSwarmConfig()
  assert.deepEqual(validateSwarmConfig(files), [])
  const bad = (k: string, from: string, to: string): string[] => validateSwarmConfig({ ...files, [k]: must(files[k]).replace(from, to) })
  assert.match(bad('swarm/gitconfig', ' -l %L', '').join(), /driver line/)
  assert.match(bad('swarm/gitconfig', 'diff3', 'zdiff3').join(), /diff3/)
  assert.match(bad('swarm/jj-config.toml', '"git"', '"diff"').join(), /conflict-marker-style/)
  assert.match(bad('swarm/gitattributes', 'merge=mergiraf', 'merge=union').join(), /no merge=mergiraf/)
  assert.throws(() => renderSwarmConfig('*.ts merge=mergiraf\n$(rm -rf ~)'), Refused)
  assert.deepEqual(swarmPlan(2, 'jj', 'shop', 'main').map((c) => c.join(' ')), ['jj workspace add --name agent-1 -r main ../shop-agent-1', 'jj workspace add --name agent-2 -r main ../shop-agent-2'])
  assert.deepEqual(must(swarmPlan(1, 'git', 'shop', 'HEAD')[0]).join(' '), 'git worktree add -b swarm/agent-1 ../shop-agent-1 HEAD')
  for (const [n, base] of [[0, 'main'], [65, 'main'], [2, '--upload-pack=x']] as const) assert.throws(() => swarmPlan(n, 'git', 'shop', base), Refused)
})

// ---------------------------------------------------------------------------------------------------- OBI
const yamlLoad = (text: string): unknown => {
  const r = spawnSync(requireTool('python3'), ['-I', '-c', 'import sys,json,yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))'], { input: text, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

test('OBI: OTEL_EBPF_OPEN_PORT, traceparent, loopback OTLP and an allowlist collector; PyYAML reads exactly the object; 12 planted PII/locality leaks are caught', (t) => {
  const spec: ObiSpec = { services: [{ name: 'api', lang: 'go', port: 8080 }, { name: 'web', lang: 'node', port: 3000 }], routes: ['/orders/{id}', '/health'], upstream: 'https://otlp.acme-observability.example:4318' }
  const files = renderObi(spec)
  const c = obiConfig(spec)
  assert.equal(must(files['obi/obi.env']).split('\n').filter((l) => !l.startsWith('#') && l !== '').join('\n'),
    'OTEL_EBPF_OPEN_PORT=8080,3000\nOTEL_EBPF_BPF_CONTEXT_PROPAGATION=all\nOTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318\nOTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nOTEL_EBPF_HTTP_ENRICHMENT_ENABLED=false')
  assert.deepEqual(yamlLoad(must(files['obi/obi.yml'])), c.obi)
  assert.deepEqual(yamlLoad(must(files['otelcol/collector.yaml'])), c.collector)
  assert.deepEqual(validateObi(c), [])
  assert.deepEqual(ALLOWED_KEYS.filter((k) => (PII_KEYS as readonly string[]).includes(k)), [], 'the allowlist holds no PII key')
  assert.ok(new RegExp(must(BLOCKED_VALUES[0])).test('mail me at someone@mail.example.org'))
  const leak = (mutate: (c: ObiConfig & { env: Record<string, string> }) => void): string[] => {
    const copy = structuredClone(c) as ObiConfig & { env: Record<string, string> }
    mutate(copy)
    return validateObi(copy)
  }
  const at = (o: unknown, ...path: string[]): Record<string, unknown> => path.reduce((acc, k) => acc[k] as Record<string, unknown>, o as Record<string, unknown>)
  const planted: [string, (x: ObiConfig & { env: Record<string, string> }) => void, RegExp][] = [
    ['db.query.text allowed', (x) => { (at(x.collector, 'processors', 'redaction/zero-pii')['allowed_keys'] as string[]).push('db.query.text') }, /allows db\.query\.text/],
    ['client.address allowed', (x) => { (at(x.collector, 'processors', 'redaction/zero-pii')['allowed_keys'] as string[]).push('client.address') }, /allows client\.address/],
    ['header allowed', (x) => { (at(x.collector, 'processors', 'redaction/zero-pii')['allowed_keys'] as string[]).push('http.request.header.cookie') }, /allows http\.request\.header\.cookie/],
    ['allow all keys', (x) => { at(x.collector, 'processors', 'redaction/zero-pii')['allow_all_keys'] = true }, /allowlist/],
    ['metrics skip redaction', (x) => { at(x.collector, 'service', 'pipelines')['metrics'] = { receivers: ['otlp'], processors: ['batch'], exporters: ['otlphttp/upstream'] } }, /pipeline metrics does not run redaction/],
    ['receiver on all interfaces', (x) => { at(x.collector, 'receivers', 'otlp', 'protocols', 'http')['endpoint'] = '0.0.0.0:4318' }, /must bind loopback/],
    ['OBI exports off-box', (x) => { x.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://collector.acme.example:4318' }, /only to the local collector/],
    ['no traceparent', (x) => { x.env['OTEL_EBPF_BPF_CONTEXT_PROPAGATION'] = 'disabled' }, /context propagation/],
    ['header enrichment on', (x) => { x.env['OTEL_EBPF_HTTP_ENRICHMENT_ENABLED'] = 'true' }, /enrichment/],
    ['raw unmatched paths', (x) => { at(x.obi, 'routes')['unmatched'] = 'path' }, /unmatched must be wildcard/],
    ['OBI selects db.query.text', (x) => { (x.obi)['attributes'] = { select: { traces: { include: ['db.query.text'] } } } }, /must not select db\.query\.text/],
    ['plain-http upstream', (x) => { at(x.collector, 'exporters', 'otlphttp/upstream')['endpoint'] = 'http://otlp.acme.example:4318' }, /plain http/],
  ]
  for (const [what, mutate, want] of planted) assert.match(leak(mutate).join(' | '), want, what)
  const bads: ObiSpec[] = [{ ...spec, services: [] }, { ...spec, upstream: 'http://otlp.acme.example' }, { ...spec, routes: ['orders'] }, { ...spec, services: [{ name: 'api', lang: 'go', port: 0 }] }]
  for (const bad of bads) assert.throws(() => renderObi(bad), Refused)
  const outDir = join(makeTmp(t, 'obi'), 'out')
  const cli = runTs(KIT, ['obi', 'config', '--out', outDir, '--service', 'api:go:8080', '--service', 'web:node:3000', '--route', '/orders/{id}'])
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(readdirSync(join(outDir, 'obi')).toSorted(), ['obi.env', 'obi.yml'])
  assert.match(cli.stdout, /obi: UNVERIFIED until run under OBI/)
  assert.equal(runTs(KIT, ['obi', 'config', '--out', join(outDir, 'x'), '--service', 'api:ruby:80']).status, 2)
})

// ------------------------------------------------------------------------------------------------ shadow
const SERVER = `import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
const variant = process.argv[2] ?? 'primary'
const seen = []
const now = () => new Date(Date.now() + Math.floor(Math.random() * 100000)).toISOString()
const volatile = () => ({ request_id: 'req_' + randomUUID().replaceAll('-', ''), generated_at: now(), trace: { trace_id: randomUUID().replaceAll('-', ''), span_id: randomUUID().slice(0, 16) } })
const routes = {
  '/orders/1': () => [200, { ...volatile(), id: randomUUID(), order: 1, currency: 'EUR', total_cents: variant === 'shadow' ? 1999 : 2000, lines: [{ sku: 'A-1', price_cents: 1500 }, { sku: 'B-2', price_cents: 500 }] }],
  '/orders/2': () => [200, { ...volatile(), id: randomUUID(), order: 2, currency: 'EUR', total_cents: 4200, note: 'placed at ' + now(), lines: [{ sku: 'C-3', price_cents: 4200 }] }],
  '/orders/3': () => [200, { ...volatile(), order: 3, currency: 'EUR', total_cents: variant === 'shadow' ? '3000' : 3000 }],
  '/health': () => [variant === 'shadow' ? 503 : 200, { ok: variant !== 'shadow' }],
}
const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    if (req.url === '/__seen') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(seen)); return }
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
    if (req.method === 'POST') { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ created: true, by: variant })); return }
    const route = routes[(req.url ?? '').split('?')[0]]
    const [status, body] = route === undefined ? [404, { error: 'not found' }] : route()
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': randomUUID() })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
  })
})
server.listen(0, '127.0.0.1', () => { process.stdout.write('LISTENING ' + server.address().port + '\\n') })
`
interface Seen { readonly method: string; readonly url: string; readonly headers: Record<string, string | undefined>; readonly body: string }
interface Srv { readonly pid: number; readonly url: string; seen(): Promise<Seen[]> }

async function startServer(t: TestContext, dir: string, variant: 'primary' | 'shadow'): Promise<Srv> {
  const script = join(dir, 'server.mjs')
  if (!existsSync(script)) writeFileSync(script, SERVER)
  const child: ChildProcess = spawn(process.execPath, [script, variant], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { child.kill('SIGKILL') })
  const port = await new Promise<number>((done, fail) => {
    let buf = ''
    child.stdout?.on('data', (d: Buffer) => { buf += d.toString('utf8'); const m = /LISTENING (\d+)/.exec(buf); if (m !== null) done(Number(m[1])) })
    child.on('exit', (code) => { fail(new Error(`${variant} server exited ${code ?? 'by signal'}`)) })
  })
  const url = `http://127.0.0.1:${port}`
  assert.ok(child.pid !== undefined, variant + ' started')
  return { pid: child.pid, url, seen: async () => (await (await fetch(`${url}/__seen`, { signal: AbortSignal.timeout(5000) })).json()) as Seen[] }
}

const spec = (primary: string, shadow: string): ShadowSpec => ({ listen: '127.0.0.1:8080', primary, shadow, methods: ['GET', 'HEAD'] })

test('NGINX mirror: GET/HEAD-only guard, no body/cookie/auth, LIVE or self shadow refused; 9 planted weakenings caught', () => {
  const text = renderNginxMirror(spec('http://127.0.0.1:3001', 'https://dev.acme.example'))
  assert.deepEqual(validateNginxMirror(text), [])
  assert.match(text, /^ {4}proxy_ssl_name dev\.acme\.example;$/m)
  const planted: [string, string, RegExp][] = [
    ['if ($siso_shadow_allowed = 0) { return 204; }', '', /GET\/HEAD guard/],
    ['GET 1; HEAD 1; default 0;', 'GET 1; HEAD 1; POST 1; default 0;', /lets GET, HEAD, POST through/],
    ['mirror_request_body off;', 'mirror_request_body on;', /mirror_request_body must be off/],
    ['server dev.acme.example:443;', 'server app.acme.example:443;', /shadow upstream app\.acme\.example:443 is refused: app\.acme\.example is LIVE/],
    ['    internal;\n', '', /missing internal/],
    ['proxy_set_header Cookie "";', '', /cookies cleared/],
    ['proxy_pass_request_body off;', 'proxy_pass_request_body on;', /proxy_pass_request_body off/],
    ['proxy_read_timeout 2s;', 'proxy_read_timeout 60s;', /at most 5s/],
    ['proxy_set_header X-Shadow "1";', 'proxy_set_header X-Shadow "1";\n    proxy_method GET;', /proxy_method/],
  ]
  for (const [from, to, want] of planted) {
    assert.ok(text.includes(from), from)
    assert.match(validateNginxMirror(text.replace(from, to)).join(' | '), want, from)
  }
  assert.match(validateNginxMirror(renderNginxMirror(spec('http://127.0.0.1:3001', 'http://127.0.0.1:3002')).replace('server 127.0.0.1:3002;', 'server 127.0.0.1:3001;')).join(), /shadow upstream is the primary/)
  for (const live of REFUSED) assert.throws(() => renderNginxMirror(spec('http://127.0.0.1:3001', live)), Refused, live)
  for (const methods of [['GET', 'POST'], ['DELETE'], [], ['get']]) assert.throws(() => renderNginxMirror({ ...spec('http://127.0.0.1:3001', 'http://127.0.0.1:3002'), methods }), /GET and HEAD only/)
  assert.throws(() => renderNginxMirror(spec('http://127.0.0.1:3001', 'http://127.0.0.1:3001')), /the shadow is the primary/)
  assert.throws(() => renderNginxMirror(spec('http://127.0.0.1:3001', 'http://127.0.0.1:3002/api')), /bare origin/)
})

test('Worker mirror in Node against two real servers: GET/HEAD copied after the response without cookie or auth; POST never; a dead shadow costs nothing', async (t) => {
  const dir = makeTmp(t, 'shadow-node')
  const [a, b] = await Promise.all([startServer(t, dir, 'primary'), startServer(t, dir, 'shadow')])
  const workerFile = join(dir, 'worker.mjs')
  writeFileSync(workerFile, renderShadowWorker(spec(a.url, b.url)))
  assert.deepEqual(validateShadowWorker(readFileSync(workerFile, 'utf8')), [])
  type WorkerFetch = (r: Request, env: Readonly<Record<string, string>>, ctx: { waitUntil(p: Promise<unknown>): void }) => Promise<Response>
  type Worker = { default: { fetch: WorkerFetch } }
  const worker = (await import(pathToFileURL(workerFile).href)) as Worker
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>): void => { pending.push(p) } }
  const drain = (list: Promise<unknown>[]): Promise<unknown[]> => mapBounded(list, 64, (p) => p)
  const res = await worker.default.fetch(new Request('https://shop.acme.example/orders/1?x=1', { headers: { cookie: 'sid=secret', authorization: 'Bearer secret', 'x-keep': 'yes' } }), {}, ctx)
  assert.equal(res.status, 200)
  assert.equal((await res.json() as { total_cents: number }).total_cents, 2000, 'the primary answers')
  await drain(pending)
  const copy = must((await b.seen())[0], 'the mirrored GET')
  assert.deepEqual([copy.method, copy.url, copy.headers['x-shadow'], copy.headers['x-keep'], copy.headers['cookie'], copy.headers['authorization']], ['GET', '/orders/1?x=1', '1', 'yes', undefined, undefined])
  const post = await worker.default.fetch(new Request('https://shop.acme.example/orders', { method: 'POST', body: '{"total_cents":100}', headers: { 'content-type': 'application/json' } }), {}, ctx)
  assert.equal(post.status, 201)
  await drain(pending)
  await worker.default.fetch(new Request('https://shop.acme.example/orders/2', { method: 'HEAD' }), {}, ctx)
  await drain(pending)
  assert.deepEqual((await b.seen()).map((s) => `${s.method} ${s.url}`), ['GET /orders/1?x=1', 'HEAD /orders/2'], 'POST is never copied')
  assert.deepEqual((await a.seen()).map((s) => `${s.method} ${s.url} ${s.body}`), ['GET /orders/1?x=1 ', 'POST /orders {"total_cents":100}', 'HEAD /orders/2 '])

  const deadFile = join(dir, 'dead.mjs')
  writeFileSync(deadFile, renderShadowWorker(spec(a.url, `http://127.0.0.1:${must((await loopbackPorts(1))[0], 'a port')}`)))
  const dead = (await import(pathToFileURL(deadFile).href)) as Worker
  const started = Date.now()
  const late: Promise<unknown>[] = []
  const r = await dead.default.fetch(new Request('https://shop.acme.example/orders/2'), {}, { waitUntil: (p) => { late.push(p) } })
  assert.equal(r.status, 200)
  await drain(late)
  assert.ok(Date.now() - started < 3000, 'a dead shadow resolves within the shadow timeout')

  const text = readFileSync(workerFile, 'utf8')
  assert.match(validateShadowWorker(text.replace('new Set(["GET", "HEAD"])', 'new Set(["GET", "HEAD", "POST"])')).join(), /exactly GET and HEAD/)
  assert.match(validateShadowWorker(text.replace(JSON.stringify(b.url), '"https://app.acme.example"')).join(), /SHADOW_ORIGIN is refused: app\.acme\.example is LIVE/)
  assert.match(validateShadowWorker(text.replace('ctx.waitUntil(mirror(request, incoming))', 'await mirror(request, incoming)')).join(), /ctx\.waitUntil/)
  assert.match(validateShadowWorker(text.replace('redirect: "manual",', 'redirect: "manual", body: request.body,')).join(), /no body/)
  assert.match(validateShadowWorker(text.replace('"cookie",', '')).join(), /cookie must be dropped/)
  for (const live of REFUSED) assert.throws(() => renderShadowWorker(spec(a.url, live)), Refused, live)
  assert.throws(() => renderShadowWorker({ ...spec(a.url, b.url), methods: ['GET', 'PUT'] }), /GET and HEAD only/)
})

test('Worker mirror in real workerd (wrangler dev): the copy reaches the shadow through ctx.waitUntil; POST does not', async (t) => {
  const wrangler = requireTool('wrangler')
  const dir = makeTmp(t, 'shadow-workerd')
  const [a, b] = await Promise.all([startServer(t, dir, 'primary'), startServer(t, dir, 'shadow')])
  const app = join(dir, 'app')
  put(app, { 'worker.mjs': renderShadowWorker(spec(a.url, b.url)), 'wrangler.toml': 'name = "shadow-mirror"\nmain = "worker.mjs"\ncompatibility_date = "2025-01-01"\n' })
  const logs = join(homedir(), '.wrangler', 'logs')
  const before = existsSync(logs) ? readdirSync(logs).length : 0
  // miniflare and wrangler's update check write to the OS temp dir: point it inside this test's own dir, removed after.
  const tmp = join(dir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, XDG_CONFIG_HOME: join(dir, 'xdg'), XDG_CACHE_HOME: join(dir, 'cache'), WRANGLER_LOG_PATH: join(dir, 'wrangler-logs'), WRANGLER_SEND_METRICS: 'false', CI: '1' }
  for (const k of Object.keys(env)) if (/^(?:CLOUDFLARE_|CF_)/.test(k)) delete env[k]
  // --port 0: wrangler binds a free port itself and names it in its Ready line. A port picked here and bound later can be
  // taken in between by a parallel test (12 at once in pass^3, 24 in a cert's mutant run).
  const child = spawn(wrangler, ['dev', '--local', '--ip', '127.0.0.1', '--port', '0', '--show-interactive-dev-session=false'], { cwd: app, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const stop = (): void => { if (child.pid !== undefined) { try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error } } }
  t.after(stop)
  let log = ''
  let port = 0
  await new Promise<void>((done, fail) => {
    const deadline = AbortSignal.timeout(90_000)
    deadline.addEventListener('abort', () => { fail(new Error(`wrangler dev did not get ready in 90s:\n${log.slice(-2000)}`)) })
    const watch = (d: Buffer): void => {
      log += d.toString('utf8')
      const ready = /Ready on http:\/\/127\.0\.0\.1:(\d+)/.exec(log)
      if (ready !== null) { port = Number(ready[1]); done() }
    }
    child.stdout?.on('data', watch)
    child.stderr?.on('data', watch)
    // A crash's cause leads (esbuild's Go panic is a goroutine dump whose tail alone named nothing in the v2.11.13 cert).
    const cause = (): string => /^(?:panic:|fatal error:|runtime: |\S*Error\b|✘).*$/m.exec(log)?.[0] ?? 'no panic or error line'
    child.on('exit', (code) => { fail(new Error(`wrangler dev exited ${code ?? 'by signal'}: ${cause()}\n${log.slice(-2000)}`)) })
  })
  const res = await fetch(`http://127.0.0.1:${port}/orders/1`, { headers: { cookie: 'sid=secret', authorization: 'Bearer secret' }, signal: AbortSignal.timeout(10_000) })
  assert.equal(res.status, 200)
  assert.equal((await res.json() as { total_cents: number }).total_cents, 2000)
  let copies: Seen[] = []
  for (let i = 0; i < 50 && copies.length === 0; i++) { await sleep(100); copies = await b.seen() }
  const copy = must(copies[0], 'the copy made in workerd')
  assert.deepEqual([copy.method, copy.url, copy.headers['x-shadow'], copy.headers['cookie'], copy.headers['authorization']], ['GET', '/orders/1', '1', undefined, undefined])
  const post = await fetch(`http://127.0.0.1:${port}/orders`, { method: 'POST', body: '{"total_cents":100}', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000) })
  assert.equal(post.status, 201)
  // A GET after the POST: once its copy has arrived, a mirrored POST (sent first) would have arrived too.
  assert.equal((await fetch(`http://127.0.0.1:${port}/orders/1`, { signal: AbortSignal.timeout(10_000) })).status, 200)
  for (let i = 0; i < 50 && copies.length < 2; i++) { await sleep(100); copies = await b.seen() }
  assert.deepEqual(copies.map((s) => `${s.method} ${s.url}`), ['GET /orders/1', 'GET /orders/1'])
  assert.ok((await a.seen()).some((s) => s.method === 'POST' && s.body === '{"total_cents":100}'), 'the primary got the POST and its body')
  stop()
  assert.equal(existsSync(logs) ? readdirSync(logs).length : 0, before, 'wrangler wrote no log outside the temp dir')
})

test('shadow diff against two real servers: a planted 1-cent drift, a status drift and a schema drift fail; volatile ids and times do not', async (t) => {
  const dir = makeTmp(t, 'shadow-diff')
  const [a, b] = await Promise.all([startServer(t, dir, 'primary'), startServer(t, dir, 'shadow')])
  assert.notEqual(a.pid, b.pid)
  const args = ['shadow', 'diff', '--primary', a.url, '--shadow', b.url, '--path', '/orders/1', '--path', '/orders/2', '--path', '/orders/3', '--path', '/health']
  const r = runTs(KIT, [...args, '--json'])
  assert.equal(r.status, 1, r.stderr)
  const rep = JSON.parse(r.stdout) as { results: { path: string; drifts: { kind: string; path: string; primary: string; shadow: string }[]; failing: number }[] }
  const by = Object.fromEntries(rep.results.map((x) => [x.path, x.drifts.map((d) => `${d.kind} ${d.path} ${d.primary}->${d.shadow}`)]))
  assert.deepEqual(by, {
    '/orders/1': ['money $.total_cents 2000->1999'],
    '/orders/2': [],
    '/orders/3': ['schema $.total_cents number->string'],
    '/health': ['status $ 200->503', 'value $.ok true->false'],
  })
  const text = runTs(KIT, args)
  assert.match(text.stdout, /^DRIFT +\/orders\/1 {2}money {2}\$\.total_cents: primary 2000, shadow 1999$/m)
  assert.match(text.stdout, /^SAME +\/orders\/2$/m)
  assert.match(text.stdout, /^note +\/health {2}value {2}\$\.ok/m)
  assert.match(text.stdout, /shadow diff: 3 failing drift\(s\)/)
  assert.equal(runTs(KIT, ['shadow', 'diff', '--primary', a.url, '--shadow', b.url, '--path', '/orders/2']).status, 0, 'only volatile fields differ')
  assert.equal(runTs(KIT, ['shadow', 'diff', '--primary', a.url, '--shadow', b.url, '--path', '/health', '--strict-values']).status, 1)
  const refuse = (extra: string[], want: RegExp): void => {
    const x = runTs(KIT, ['shadow', 'diff', '--path', '/orders/1', ...extra])
    assert.equal(x.status, 2, extra.join(' '))
    assert.match(x.stderr, want)
  }
  refuse(['--primary', a.url, '--shadow', b.url, '--method', 'POST'], /GET or HEAD only, never POST/)
  refuse(['--primary', a.url, '--shadow', 'https://app.acme.example'], /REFUSED https:\/\/app\.acme\.example: app\.acme\.example is LIVE/)
  refuse(['--primary', 'https://app.acme.example', '--shadow', b.url], /--allow-live-primary/)
  refuse(['--primary', a.url, '--shadow', b.url, '--header', 'Cookie: sid=1'], /never carry credentials/)
  refuse(['--primary', a.url, '--shadow', a.url], /same origin/)
  const off = runTs(KIT, ['shadow', 'diff', '--primary', a.url, '--shadow', b.url, '--path', '//evil.com/x'])
  assert.equal(off.status, 2)
  assert.equal((await b.seen()).filter((s) => s.method !== 'GET').length, 0, 'the diff only ever sent GET')
})

test('normalized diff rules: typed placeholders, float money, content types, text bodies', () => {
  assert.deepEqual(normalizeJson({ requestId: 'abc', ts: 17, at: '2026-12-09T10:00:00Z', id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', ref: 'req_abcdef123456', msg: 'see 0b8e4a1c-1d2e-4f00-9abc-0123456789ab' }),
    { requestId: '<volatile>', ts: 0, at: '<timestamp>', id: '<ulid>', ref: '<id>', msg: 'see <uuid>' })
  const j = (status: number, body: unknown, ct = 'application/json'): { status: number; contentType: string; body: string } => ({ status, contentType: ct, body: JSON.stringify(body) })
  const floatPrice = { status: 200, contentType: 'application/json', body: '{"price":10.5}' }
  assert.deepEqual(diffSamples(floatPrice, floatPrice).failing.map((d) => d.kind), ['money'], 'money must be integer minor units')
  assert.deepEqual(diffSamples(j(200, { totalCents: 100 }), j(200, { totalCents: 101 })).failing.map((d) => d.path), ['$.totalCents'])
  assert.deepEqual(diffSamples(j(200, { a: [1, 2] }), j(200, { a: [1] })).failing, [], 'a length change alone is a value note')
  assert.deepEqual(diffSamples(j(200, { a: 1 }), j(200, { a: 1, b: 2 })).failing.map((d) => `${d.kind} ${d.path}`), ['schema $.b'])
  assert.deepEqual(diffSamples(j(200, {}), { status: 200, contentType: 'text/html', body: '<p>' }).failing.map((d) => d.kind), ['schema'])
  assert.deepEqual(diffSamples({ status: 200, contentType: 'text/plain', body: 'at 2026-12-09T10:00:00Z' }, { status: 200, contentType: 'text/plain', body: 'at 2026-12-10T11:11:11Z' }).drifts, [])
  assert.deepEqual(diffSamples(j(200, { ok: true }), { status: 200, contentType: 'application/json', body: '{oops' }).failing.map((d) => d.kind), ['schema'])
})
