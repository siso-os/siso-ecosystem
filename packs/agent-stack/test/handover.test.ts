// Independent Product Handover Gate: the cockpit drill can say sisoRuntimeDeps === 0 while the PRODUCT is still
// locked to an agency-only language, compiler, registry or runtime. These tests plant that lock-in and demand RED.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { renderCockpit, parseRoles } from '../src/cockpit.ts'
import { runExitDrill, runProductHandoverCheck } from '../src/exit-drill.ts'

const pkg = (o: Record<string, unknown>) => JSON.stringify(o, null, 2)
const ROLLBACK_DOC = '# Release\n\n## Rollback\n\nRun `git revert <sha>` on main, then redeploy the previous tag.\n'

/** A clean sovereign TypeScript/Node checkout: standard runtimes only, own rollback doc, no agency anywhere. */
const sovereign = (): Record<string, string> => ({
  'package.json': pkg({ name: 'client-app', scripts: { test: 'node --test', build: 'tsc -p .' }, devDependencies: { typescript: '^5.6.0', vitest: '^2.0.0' } }),
  'src/index.ts': 'export const hello = (): string => "hi"\n',
  'README.md': ROLLBACK_DOC,
})

/** The same product, rewritten in an agency-only language whose compiler only the agency ships. */
const lockedIn = (): Record<string, string> => ({
  'package.json': pkg({ name: 'client-app', scripts: { test: 'potetolang test', build: 'potetolang build src' }, dependencies: {} }),
  'src/main.poteto': 'fn main() {}\n',
  'README.md': ROLLBACK_DOC,
})

test('GREEN: a clean sovereign TypeScript/Node checkout passes every handover check', () => {
  const r = runProductHandoverCheck(sovereign())
  assert.deepEqual(r.failures, [])
  assert.equal(r.pass, true)
  assert.deepEqual(r.lockIns, [])
})

test('RED: an agency-only language/compiler fails even though the cockpit drill reports sisoRuntimeDeps === 0', () => {
  const parsed = parseRoles(readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8'))
  assert.ok(parsed.ok)
  const rolesText = readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8')
  const drill = runExitDrill(renderCockpit(parsed.ok ? parsed.roles : (() => { throw new Error('roles') })()), rolesText)
  assert.equal(drill.sisoRuntimeDeps, 0, 'the cockpit drill is blind to the product: zero deps, passes')
  assert.equal(drill.pass, true)
  const r = runProductHandoverCheck(lockedIn())
  assert.equal(r.pass, false)
  assert.match(r.failures.join('\n'), /no-agency-lock-in: .*potetolang/)
  assert.match(r.failures.join('\n'), /\.poteto: source in a custom agency language/)
  assert.ok(r.lockIns.length >= 3, r.lockIns.join('; '))
})

test('a vendored compiler built with a standard toolchain is allowed to stay; the brand never is', () => {
  const pkgJson = pkg({ scripts: { test: 'node --test', build: 'potetolang build src' } })
  const vendoredFiles = { ...lockedIn(), 'package.json': pkgJson, 'vendor/potetolang/Cargo.toml': '[package]\nname = "potetolang"\n' }
  const { 'vendor/potetolang/Cargo.toml': _v, ...unvendored } = vendoredFiles
  assert.equal(runProductHandoverCheck(unvendored).pass, false, 'same product without the vendored compiler is RED')
  assert.equal(runProductHandoverCheck(vendoredFiles).pass, true)
  const branded = { ...vendoredFiles, 'package.json': pkg({ scripts: { test: 'node --test' }, dependencies: { 'siso-runtime': '^1.0.0' } }) }
  assert.equal(runProductHandoverCheck(branded).pass, false)
})

test('every lock-in route fails on its own: agency dep, agency registry, hosted compiler, personal path', () => {
  const base = sovereign()
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ['siso-* runtime dep', { ...base, 'package.json': pkg({ scripts: { test: 'node --test' }, dependencies: { 'siso-kit': '^2.0.0' } }) },
      /agency-branded dependency/],
    ['siso-* dev dep binary', { ...base, 'package.json': pkg({ scripts: { test: 'node --test', build: 'siso-build' } }) }, /agency-branded/],
    ['agency git dep', { ...base, 'package.json': pkg({ scripts: { test: 'node --test' }, dependencies: { lib: 'github:acme-agency-siso/lib#v1' } }) },
      /agency-branded/],
    ['agency registry', { ...base, '.npmrc': 'registry=https://npm.siso-agency.example/\n' }, /hosted agency registry/],
    ['hosted compiler on workers.dev', { ...base, '.npmrc': 'registry=https://compile.acme.workers.dev/\n' }, /hosted agency registry/],
    ['hardcoded personal path (home)', { ...base, 'package.json': pkg({ scripts: { test: 'node /home/someone/app/test.js' } }) }, /hardcoded personal path/],
    ['hardcoded personal path (Users)', { ...base, 'src/config.ts': 'export const root = "/Users/someone/app"\n' }, /src\/config\.ts: hardcoded personal path/],
    ['test entry is an agency binary', { ...base, 'package.json': pkg({ scripts: { test: 'cyto-verify' } }) }, /agency binary|agency-branded/],
  ]
  for (const [label, files, re] of cases) {
    const r = runProductHandoverCheck(files)
    assert.equal(r.pass, false, label)
    assert.match(r.failures.join('\n'), re, label)
  }
})

test('the test script must be runnable on mainstream runtimes, and verify is accepted in place of test', () => {
  const noScript = { ...sovereign(), 'package.json': pkg({ scripts: { build: 'tsc' } }) }
  assert.match(runProductHandoverCheck(noScript).failures.join('\n'), /runnable-test-script/)
  const placeholder = { ...sovereign(), 'package.json': pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }
  assert.match(runProductHandoverCheck(placeholder).failures.join('\n'), /runnable-test-script/)
  for (const cmd of ['pytest -q', 'go test ./...', 'cargo test', 'lune run tests', 'luau tests.luau', 'vitest run', 'tsx test.ts',
    'tsc --noEmit && node --test', 'npm run unit', 'FOO=1 npx vitest run']) {
    const scripts = cmd === 'npm run unit' ? { test: cmd, unit: 'vitest run' } : { test: cmd }
    assert.equal(runProductHandoverCheck({ ...sovereign(), 'package.json': pkg({ scripts }) }).pass, true, cmd)
  }
  const viaVerify = { ...sovereign(), 'package.json': pkg({ scripts: { verify: 'tsc --noEmit && vitest run' } }) }
  assert.equal(runProductHandoverCheck(viaVerify).pass, true)
})

test('a rollback or release/recovery path is required, scripted or documented', () => {
  const none = { ...sovereign(), 'README.md': '# App\n\nIt does things.\n' }
  assert.match(runProductHandoverCheck(none).failures.join('\n'), /rollback-path/)
  assert.equal(runProductHandoverCheck({ ...none, 'ROLLBACK.md': 'Revert the last release tag with git revert and redeploy the prior build.\n' }).pass, true)
  assert.equal(runProductHandoverCheck({ ...none, 'package.json': pkg({ scripts: { test: 'node --test', rollback: 'git revert --no-edit HEAD' } }) }).pass,
    true)
  assert.match(runProductHandoverCheck({ ...none, 'ROLLBACK.md': 'todo' }).failures.join('\n'), /rollback-path/)
})

test('fail closed: no package.json, broken JSON, or an empty checkout are all RED and never throw', () => {
  for (const files of [{}, { 'package.json': '{' }, { 'package.json': '[]' }, { 'README.md': ROLLBACK_DOC }]) {
    const r = runProductHandoverCheck(files)
    assert.equal(r.pass, false)
    assert.match(r.failures.join('\n'), /package-json/)
  }
})

test('runExitDrill stays backwards compatible: same exports shape, 4-file cockpit still passes', () => {
  const parsed = parseRoles(readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8'))
  assert.ok(parsed.ok)
  const r = runExitDrill(renderCockpit(parsed.roles), readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8'))
  assert.deepEqual(Object.keys(r).toSorted(), ['checks', 'failures', 'pass', 'sisoRuntimeDeps'])
  assert.equal(r.pass, true)
})
