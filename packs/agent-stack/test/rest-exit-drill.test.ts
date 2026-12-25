// Every check of the cockpit exit drill and the product handover gate, by its exact words.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { parseRoles, renderCockpit, RENDERED_NAMES } from '../src/cockpit.ts'
import { runExitDrill, runProductHandoverCheck } from '../src/exit-drill.ts'
import { must } from '../src/must.ts'
import { SAMPLES } from './helpers.ts'

const roles = readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8')
const parsed = parseRoles(roles)
const files = renderCockpit(must(parsed.ok ? parsed.roles : undefined))
const names = Object.keys(files).toSorted()
const failed = (change: Record<string, string>, text: string | undefined = roles) => runExitDrill({ ...files, ...change }, text).failures
const note = (body: string) => failed({ 'extra.txt': body }).find((f) => f.startsWith('no-agency-references'))

test('a clean render passes every check', () => {
  assert.deepEqual(runExitDrill(files, roles), {
    pass: true, sisoRuntimeDeps: 0, failures: [], checks: [
      { name: 'file-set', ok: true, detail: '4 files' },
      { name: 'no-agency-references', ok: true, detail: 'no agency brand, host, account, personal path, secret or foreign URL' },
      { name: 'sisoRuntimeDeps', ok: true, detail: '0 agency runtime dependencies' },
      { name: 'rerender-offline', ok: true, detail: 'no network call during render' },
      { name: 'rerender-deterministic', ok: true, detail: 'two renders compared' },
      { name: 'rerender-byte-identical', ok: true, detail: 'rendered files match roles.json exactly' },
    ],
  })
})

test('each fingerprint and foreign URL is named per file', () => {
  const hit = (body: string, ...rules: string[]) => assert.equal(note(body), `no-agency-references: ${rules.map((r) => `extra.txt: ${r}`).join('; ')}`, body)
  hit('SiSo', 'agency-brand')
  for (const path of [['', 'home', 'x'].join('/'), ['', 'Users', 'x'].join('/'), ['C:', 'Users', 'x'].join('\\'), '~/x']) hit(path, 'personal-path')
  hit('0123456789abcdef'.repeat(2), 'cloudflare-account-id')
  hit('a-b.workers.dev', 'agency-edge-host')
  hit('a.PAGES.dev', 'agency-edge-host')
  hit(['a', 'example.com'].join('@'), 'raw-secret/email/email')
  hit(['AK', 'IA', 'Q'.repeat(16)].join(''), 'raw-secret/secret/aws-key')
  hit(['.e', 'nv '].join(''), 'raw-secret/credential-path/credential-path')
  assert.equal(note(`call ${SAMPLES.phoneE164}`), undefined)
  const own = must(parsed.ok ? parsed.roles : undefined).orgRepo
  assert.equal(note(`https://github.com/${own}/x`), undefined)
  assert.equal(note(`HTTPS://GitHub.com/${own}/x`), undefined)
  hit(`https://github.com/${own}-evil/x`, 'runtime-endpoint outside the client\'s own repo (github.com)')
  hit(`https://evil.example/${own}/x?q`, 'runtime-endpoint outside the client\'s own repo (evil.example)')
  hit('file:///x', 'runtime-endpoint outside the client\'s own repo (unparsed)')
})

test('the lock, the file set and the re-render can each fail', () => {
  const some = runExitDrill({}, roles)
  assert.equal(some.failures[0], `file-set: expected ${RENDERED_NAMES.join(', ')}; got nothing`)
  assert.equal(failed({ 'b.txt': '', 'a.txt': '' })[0], `file-set: expected ${RENDERED_NAMES.join(', ')}; got ${[...names, 'a.txt', 'b.txt'].toSorted().join(
    ', ')}`)
  for (const [lock, deps] of [['{"agencyRuntimeDeps":2}', 2], ['{"agencyRuntimeDeps":-1}', 1], ['{"agencyRuntimeDeps":0.5}', 1], ['{"agencyRuntimeDeps":"0"}',
    1],
    ['{}', 1], ['null', 1], ['junk', 1]] as const) {
    const r = runExitDrill({ ...files, 'upstream.lock': lock }, roles)
    assert.equal(r.sisoRuntimeDeps, deps, lock)
    assert.ok(r.failures.includes(`sisoRuntimeDeps: ${deps} agency runtime dependencies`), lock)
    assert.ok(r.failures.includes('rerender-byte-identical: differs from roles.json: upstream.lock'), lock)
  }
  assert.equal(runExitDrill({ ...files, 'extra.txt': 'siso' }, roles).sisoRuntimeDeps, 1)
  assert.deepEqual(runExitDrill(files).failures, [ // with no roles.json the client's own repo is unknown, so even its URL is foreign
    "no-agency-references: t3-policy.json: runtime-endpoint outside the client's own repo (github.com)",
    'sisoRuntimeDeps: 1 agency runtime dependencies',
    'rerender-offline: no roles.json supplied; cannot prove the cockpit re-renders without the agency',
  ])
  assert.equal(runExitDrill(files).pass, false)
  const invalid = runExitDrill(files, '{')
  assert.equal(invalid.failures.at(-1), 'rerender-offline: roles.json is invalid: roles: not valid JSON')
  const legacy = must(files['upstream.lock']).replace('"agent-cockpit"', '"cyto-cockpit"')
  assert.notEqual(legacy, files['upstream.lock'])
  assert.equal(runExitDrill({ ...files, 'upstream.lock': legacy }, roles).pass, true)
  const first = must(names.find((n) => n !== 'upstream.lock'))
  assert.ok(failed({ [first]: legacy }).includes(`rerender-byte-identical: differs from roles.json: ${first}`))
  const thrown = runExitDrill(null as never, roles)
  assert.equal(thrown.pass, false)
  assert.deepEqual(thrown.checks.map((c) => c.name), ['drill-error'])
  assert.equal(thrown.sisoRuntimeDeps, 1)
})

const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ scripts, ...extra })
const rollback = { 'ROLLBACK.md': 'r'.repeat(40) }
const gate = (scripts: Record<string, string>, extra: Record<string, string> = {}, manifest: Record<string, unknown> = {}) =>
  runProductHandoverCheck({ 'package.json': pkg(scripts, manifest), ...rollback, ...extra })

test('a standard product passes the handover gate', () => {
  assert.deepEqual(gate({ test: 'node --test' }), {
    pass: true, lockIns: [], failures: [], checks: [
      { name: 'package-json', ok: true, detail: 'package.json parses' },
      { name: 'runnable-test-script', ok: true, detail: 'scripts.test runs node' },
      { name: 'no-agency-lock-in', ok: true, detail: 'no agency runtime deps, proprietary compiler, hosted registry or personal path' },
      { name: 'rollback-path', ok: true, detail: 'a rollback or release/recovery path is scripted or documented' },
    ],
  })
  assert.equal(gate({ verify: 'tsc && tsc && vitest' }).checks[1]?.detail, 'scripts.verify runs tsc, vitest')
})

test('a missing or broken manifest and a test script nobody can run fail', () => {
  const noPkg = 'package-json: no valid package.json at the checkout root; a maintainer has no standard entry point'
  const noRun = 'runnable-test-script: no scripts.test or scripts.verify that runs a mainstream runtime (node, tsc, tsx, vitest, pytest, go, cargo, luau, lune)'
  for (const files of [rollback, { ...rollback, 'package.json': '{' }, { ...rollback, 'package.json': '[]' }, { ...rollback, 'package.json': 'null' }]) {
    assert.deepEqual(runProductHandoverCheck(files).failures, [noPkg, noRun])
  }
  for (const test of ['', '  ', 'make all', 'echo ok', 'FOO=node true']) assert.deepEqual(gate({ test }).failures, [noRun], test)
  assert.deepEqual(gate({ test: 3 as never }).failures, [noRun])
})

test('wrappers and npm run chains are followed to the real command', () => {
  const runs = (test: string, scripts: Record<string, string> = {}) => gate({ test, ...scripts }).checks[1]
  for (const script of ['npx vitest', '/usr/bin/env node x', 'cross-env A=1 node x', 'time -p node x', 'A=1 node x', 'pnpm --silent node', 'npx -y tsx x',
    'false || go test', 'true; cargo test', 'x | bun test', 'x\npytest', 'env npx --yes jest']) assert.equal(runs(script)?.ok, true, script)
  const portable = gate({ test: 'echo start && mkdir build && node check.js && rm -r build' })
  assert.deepEqual(portable.lockIns, [])
  assert.equal(portable.pass, true)
  assert.equal(runs('npm run unit', { unit: 'mocha' })?.detail, 'scripts.test runs mocha')
  assert.equal(runs('npm run-script unit', { unit: 'deno test' })?.ok, true)
  assert.equal(runs('pnpm unit', { unit: 'python3 x' })?.detail, 'scripts.test runs python3')
  assert.equal(runs('yarn unit', { unit: 'lune x' })?.detail, 'scripts.test runs lune')
  assert.equal(runs('npm run a', { a: 'npm run b', b: 'npm run c', c: 'npm run d', d: 'tsgo' })?.ok, true)
  assert.equal(runs('npm run a', { a: 'npm run b', b: 'npm run c', c: 'npm run d', d: 'npm run e', e: 'tsgo' })?.ok, false)
  assert.equal(runs('npm run unit', {})?.ok, false)
  assert.equal(runs('npm run loop', { loop: 'npm run loop' })?.ok, false)
  assert.equal(runs('env unit', { unit: 'node x' })?.ok, false)
})

test('agency and custom-language lock-ins are each reported once, where they are', () => {
  const lock = (scripts: Record<string, string>, extra: Record<string, string> = {}, manifest: Record<string, unknown> = {}) =>
    gate(scripts, extra, manifest).lockIns
  const brand = (where: string, name: string) => `package.json ${where}: agency-branded dependency, binary or registry "${name}"`
  const custom = (where: string, name: string) => `package.json ${where}: custom language/compiler "${name}" is not vendored with a standard toolchain`
  const run = { test: 'node x' }
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.deepEqual(lock(run, {}, { [section]: { '@siso/a': '1' } }), [brand(`${section}.@siso/a`, 'siso/a')], section)
  }
  assert.deepEqual(lock(run, {}, { publishConfig: { registry: 'https://cyto.example' } }), [brand('publishConfig.registry', 'cyto.example')])
  for (const key of ['main', 'bin', 'types', 'packageManager']) assert.deepEqual(lock(run, {}, { [key]: 'siso.js' }), [brand(key, 'siso.js')], key)
  assert.deepEqual(lock(run, {}, { description: 'siso' }), [])
  assert.deepEqual(lock({ test: 'siso-ci && node x' }), [brand('scripts.test', 'siso-ci'), 'test entry runs agency binary "siso-ci"'])
  assert.deepEqual(lock({ test: 'node x', b: 'poteto build' }), [custom('scripts.b', 'poteto')])
  assert.deepEqual(lock({ test: 'node x', b: 'PotetoLang' }), [custom('scripts.b', 'potetolang')])
  assert.deepEqual(lock({ test: 'node x', b: 'potetos xpoteto' }), [])
  assert.deepEqual(lock({ test: 'node x', b: 'poteto' }, { 'vendor/Poteto/package.json': '' }), [])
  assert.deepEqual(lock({ test: 'node x', b: 'poteto' }, { 'vendor/poteto/readme': '' }), [custom('scripts.b', 'poteto')])
  assert.deepEqual(lock({ test: 'node x', b: 'poteto' }, { 'x/vendor/poteto/go.mod': '' }), [custom('scripts.b', 'poteto')])
  const source = (p: string) => `${p}: source in a custom agency language, no vendored standard-toolchain compiler`
  for (const p of ['a.poteto', 'b.PotetoLang', 'c.pt']) assert.deepEqual(lock(run, { [p]: '' }), [source(p)], p)
  assert.deepEqual(lock(run, { 'a.ptx': '', 'a.pt.ts': '' }), [])
  for (const manifest of ['third_party/poteto-lang/Cargo.toml', 'tools/potetolang/pyproject.toml']) assert.deepEqual(
    lock(run, { 'a.pt': '', [manifest]: '' }), [])
  for (const p of ['.npmrc', 'a/.yarnrc', '.yarnrc.yml']) {
    for (const body of ['registry=https://siso.example', 'x.workers.dev']) assert.deepEqual(lock(run, { [p]: body }), [`${p}: hosted agency registry`],
      p + body)
  }
  assert.deepEqual(lock(run, { '.npmrc': 'registry=https://registry.npmjs.org', 'npmrc': 'siso' }), [])
  for (const body of [['', 'home', 'a'].join('/'), ['', 'Users', 'a'].join('/'), ['D:', 'Users', 'a'].join('\\')]) assert.deepEqual(
    lock(run, { 'n.txt': body }), ['n.txt: hardcoded personal path'], body)
  const homeFile = ['', 'Users', 'a', 'n'].join('/')
  assert.deepEqual(lock(run, { [homeFile]: '' }), [`${homeFile}: hardcoded personal path`])
  const twice = gate(run, {}, { main: 'siso', bin: 'siso' })
  assert.equal(twice.failures[0], `no-agency-lock-in: ${brand('main', 'siso')}; ${brand('bin', 'siso')}`)
})

test('a rollback path is a script, a runbook file or a documented heading', () => {
  const none = 'rollback-path: no rollback/release/recovery script, runbook file or documented heading'
  const has = (scripts: Record<string, string>, extra: Record<string, string> = {}) =>
    !runProductHandoverCheck({ 'package.json': pkg({ test: 'node x', ...scripts }), ...extra }).failures.includes(none)
  assert.equal(has({}), false)
  for (const key of ['rollback', 'release:patch', 'recover-db', 'recovery', 'restore', 'revert']) assert.equal(has({ [key]: 'x' }), true, key)
  assert.equal(has({ rollback: ' ' }), false)
  assert.equal(has({ prerelease: 'x' }), false)
  for (const cmd of ['git revert HEAD', 'git checkout v1', 'git  reset --hard']) assert.equal(has({ undo: cmd }), true, cmd)
  assert.equal(has({ undo: 'git status' }), false)
  for (const p of ['ROLLBACK.md', 'ops/runbook.txt', 'scripts/restore-db.sh', 'release.ts', 'x/revert.mjs', 'recovery.js', 'releasing.md']) {
    assert.equal(has({}, { [p]: 'y'.repeat(40) }), true, p)
    assert.equal(has({}, { [p]: `  ${'y'.repeat(39)}  ` }), false, p)
  }
  assert.equal(has({}, { 'prerollback.md': 'y'.repeat(40), 'rollback.py': 'y'.repeat(40) }), false)
  for (const heading of ['Rollback', 'How to roll back', 'Recovery', 'recover', 'Release', 'Restore', 'Revert']) {
    assert.equal(has({}, { 'README.md': `intro\n## ${heading}\n` }), true, heading)
  }
  assert.equal(has({}, { 'README.md': 'we rollback\n## Usage\n' }), false)
  assert.equal(has({}, { 'README.ts': '# rollback' }), false)
  assert.equal(has({}, { 'docs/a.txt': '# rollback' }), true)
  const broken = runProductHandoverCheck(null as never)
  assert.equal(broken.pass, false)
  assert.deepEqual(broken.checks.map((c) => c.name), ['handover-error'])
})
