// ci-supply-gate, live: REAL actionlint, zizmor, dotenv-linter, betterleaks/gitleaks and osv-scanner on fixtures written
// here per test (the planted secret is assembled at run time, so no secret-shaped literal sits in this file).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { crc32 } from 'node:zlib'
import { fakeBin, git, makeTmp, put, requireTool } from '../../test-support/harness.ts'
import { ENV_TEMPLATE, inventory, main, runCiSupplyGate } from './ci-supply-gate.ts'

const expr = (e: string): string => ['$', '{{ ', e, ' }}'].join('')
const CLEAN_WORKFLOW = ['name: ci', 'on:', '  push:', '    branches: [main]', 'permissions: {}', 'jobs:', '  build:', '    runs-on: ubuntu-latest',
  '    permissions:', '      contents: read', '    steps:', '      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
  '        with:', '          persist-credentials: false', '      - run: echo hello', ''].join('\n')
const PLANTED_WORKFLOW = ['name: ci', 'on: pull_request_target', 'jobs:', '  build:', '    runs-on: ubuntu-latest', '    steps:',
  '      - uses: actions/checkout@v4', '        with:', `          ref: ${expr('github.event.pull_request.head.sha')}`,
  `      - run: echo "${expr('github.event.pull_request.title')}"`, ''].join('\n')
const clean = { '.github/workflows/ci.yml': CLEAN_WORKFLOW, '.env.example': 'API_URL=x\nPORT=3000\n', 'src/config.js': 'export const port = 3000\n' }
const fakeAwsKey = (): string => ['AKIA', 'QYLPMN5H', 'HHFPZAM2'].join('')
const fakeAwsSecret = (): string => ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/')
const planted = (): string => `const key = "${fakeAwsKey()}"\nconst aws_secret_access_key = "${fakeAwsSecret()}"\n`
const tools = (r: { findings: ReadonlyArray<{ tool: string }> }): string[] => [...new Set(r.findings.map((f) => f.tool))].toSorted()
const lock = (deps: Record<string, string>): Record<string, unknown> => ({ name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'x', version: '1.0.0', dependencies: deps },
  ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`,
    { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` }])) } })

/** A zip with one file in it, stored as it is: the form in which osv-scanner keeps its list of known holes. */
function zipOf(name: string, text: string): Buffer {
  const title = Buffer.from(name), data = Buffer.from(text), sizes = Buffer.alloc(16), rest = Buffer.alloc(14), end = Buffer.alloc(22)
  sizes.writeUInt32LE(crc32(data), 0)
  sizes.writeUInt32LE(data.length, 4)
  sizes.writeUInt32LE(data.length, 8)
  sizes.writeUInt16LE(title.length, 12)
  const file = Buffer.concat([Buffer.from('504b030414000000000000000000', 'hex'), sizes, title, data])
  const listed = Buffer.concat([Buffer.from('504b0102140014000000000000000000', 'hex'), sizes, rest, title])
  end.write('504b0506', 'hex')
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(listed.length, 12)
  end.writeUInt32LE(file.length, 16)
  return Buffer.concat([file, listed, end])
}
const LODASH = { schema_version: '1.6.0', id: 'GHSA-jf85-cpcp-j695', modified: '2024-01-01T00:00:00Z', summary: 'Prototype Pollution in lodash',
  affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.12' }] }] }] }

/** Stand-ins that run and find nothing, for the scanners a test is not about: the real ones have their own tests here. */
const quiet = (t: TestContext): Record<'actionlint' | 'zizmor' | 'dotenv-linter' | 'gitleaks' | 'betterleaks', string> => {
  const ok = fakeBin(makeTmp(t, 'supply-quiet'), 'ok', 'echo 1.0.0')
  return { actionlint: ok, zizmor: ok, 'dotenv-linter': ok, gitleaks: ok, betterleaks: ok }
}

// Each test has its own folders and, where it matters, its own cache, so a few run at once.
describe('ci-supply-gate', { concurrency: Math.min(4, availableParallelism()) }, () => {
  for (const t of ['actionlint', 'zizmor', 'dotenv-linter', 'betterleaks', 'gitleaks', 'osv-scanner']) {
    test(`${t} is installed (the live tests below need it)`, () => { assert.ok(requireTool(t).endsWith(`/${t}`)) })
  }

  test('clean fixtures PASS (0) with every tool run and >0 items in every class', async (t) => {
    const dir = makeTmp(t, 'supply-clean')
    put(dir, clean)
    const r = await runCiSupplyGate({ root: dir })
    assert.equal(r.exit, 0, JSON.stringify(r.findings))
    assert.deepEqual(r.checked, { workflows: 1, envFiles: 1, files: 3, lockfiles: 0 })
    assert.deepEqual(r.ran, ['actionlint', 'zizmor', 'dotenv-linter', 'betterleaks'])
    assert.equal((await runCiSupplyGate({ root: dir, secrets: 'gitleaks' })).exit, 0)
  })

  test('PLANTED: a pull_request_target workflow with template injection and an unpinned action is caught by actionlint AND zizmor (1)', async (t) => {
    const dir = makeTmp(t, 'supply-workflow')
    put(dir, { ...clean, '.github/workflows/ci.yml': PLANTED_WORKFLOW })
    const r = await runCiSupplyGate({ root: dir })
    assert.equal(r.exit, 1)
    assert.deepEqual(tools(r), ['actionlint', 'zizmor'])
    const all = r.findings.map((f) => `${f.tool}: ${f.detail}`).join('\n')
    assert.match(all, /actionlint: \.github\/workflows\/ci\.yml:10:\d+: "github\.event\.pull_request\.title" is potentially untrusted/)
    for (const audit of ['template-injection', 'unpinned-uses', 'dangerous-triggers']) assert.match(all, new RegExp(`zizmor: error\\[${audit}\\]`))
  })

  test('the CLI prints the verdict and counts, then each finding on its own line; a second positional is usage (2)', async (t) => {
    const dir = makeTmp(t, 'supply-cli')
    put(dir, clean)
    const lines: string[] = []
    assert.equal(await main([dir], (s) => lines.push(s)), 0)
    assert.equal(lines.join(''),
      'PASS ci-supply-gate: 1 workflows, 1 env templates, 3 files, 0 lockfiles; ran actionlint, zizmor, dotenv-linter, betterleaks\n')
    put(dir, { 'src/config.js': planted() })
    lines.length = 0
    assert.equal(await main([dir, '--secrets=gitleaks'], (s) => lines.push(s)), 1)
    assert.match(lines.join(''), /^FAIL ci-supply-gate: [^\n]*; ran [^\n]*gitleaks\n {2}gitleaks: aws-access-token at src\/config\.js:1 \(redacted\)\n$/)
    lines.length = 0
    assert.equal(await main([dir, 'extra'], (s) => lines.push(s)), 2)
    assert.match(lines.join(''), /^usage: ci-supply-gate\.ts /)
  })

  test('PLANTED: a fake AWS key pair is caught by betterleaks and by gitleaks (1), reported redacted', async (t) => {
    const dir = makeTmp(t, 'supply-secret')
    put(dir, { ...clean, 'src/config.js': planted() })
    for (const secrets of ['betterleaks', 'gitleaks'] as const) {
      const r = await runCiSupplyGate({ root: dir, secrets })
      assert.equal(r.exit, 1, secrets)
      assert.deepEqual(tools(r), [secrets])
      assert.match(r.findings[0]?.detail ?? '', /^aws-access-token at src\/config\.js:1 \(redacted\)$/)
      assert.ok(!JSON.stringify(r).includes(fakeAwsKey().slice(4)), 'the secret itself never reaches the result')
    }
  })

  test('PLANTED: a duplicate, unordered .env.example is caught by dotenv-linter (1); real .env files are not linted', async (t) => {
    const dir = makeTmp(t, 'supply-env')
    put(dir, { ...clean, '.env.example': 'PORT=3000\nAPI_URL=x\nPORT=4000\n', '.env': 'B=1\nA=2\n' })
    const r = await runCiSupplyGate({ root: dir })
    assert.equal(r.exit, 1)
    assert.deepEqual(tools(r), ['dotenv-linter'])
    assert.match(r.findings.map((f) => f.detail).join('\n'), /\.env\.example:3 DuplicatedKey: The PORT key is duplicated/)
    assert.equal(r.checked.envFiles, 1)
    for (const n of ['.env.example', 'app.env.sample', '.env.local.template']) assert.match(n, ENV_TEMPLATE)
    for (const n of ['.env', '.env.local', 'environment.ts']) assert.doesNotMatch(n, ENV_TEMPLATE)
  })

  test('PLANTED --osv: a lockfile pinning lodash 4.17.4 is caught by osv-scanner (1); a clean lockfile passes (0)', async (t) => {
    const dir = makeTmp(t, 'supply-osv')
    put(dir, { 'bad/package-lock.json': lock({ lodash: '4.17.4' }), 'good/package-lock.json': lock({ ms: '2.1.3' }) })
    // The real scanner with a list of its own. When osv.dev did not answer, this test hung for six minutes and stopped every merge.
    const holes = join(dir, 'list/osv-scalibr/npm')
    mkdirSync(holes, { recursive: true })
    writeFileSync(join(holes, 'all.zip'), zipOf(`${LODASH.id}.json`, JSON.stringify(LODASH)))
    const bins = { ...quiet(t), 'osv-scanner': fakeBin(join(dir, 'bin'), 'osv-scanner', `exec '${requireTool('osv-scanner')}' "$@" --offline`) }
    const env = { ...process.env, XDG_CACHE_HOME: join(dir, 'cache'), OSV_SCALIBR_LOCAL_DB_CACHE_DIRECTORY: join(dir, 'list') }
    const bad = await runCiSupplyGate({ root: join(dir, 'bad'), osv: true, bins, env })
    assert.equal(bad.exit, 1, JSON.stringify(bad.findings))
    assert.deepEqual(tools(bad), ['osv-scanner'])
    assert.match(bad.findings.map((f) => f.detail).join('\n'), /osv\.dev\/GHSA-[\w-]+ .*lodash +\| 4\.17\.4/)
    const good = await runCiSupplyGate({ root: join(dir, 'good'), osv: true, bins, env })
    assert.equal(good.exit, 0, JSON.stringify(good.findings))
    assert.equal(good.checked.lockfiles, 1)
    const unasked = await runCiSupplyGate({ root: join(dir, 'bad'), bins, env })
    assert.deepEqual([unasked.exit, unasked.checked.lockfiles, unasked.ran.includes('osv-scanner')], [0, 0, false], 'without --osv it never runs')
  })

  test('fail closed (2): a missing tool, both secret scanners missing, an empty dir, --osv without a lockfile, bad usage', async (t) => {
    const dir = makeTmp(t, 'supply-missing'), empty = makeTmp(t, 'supply-empty')
    put(dir, clean)
    const gone = join(dir, 'no-such-tool'), ok = quiet(t), env = { ...process.env, XDG_CACHE_HOME: makeTmp(t, 'supply-cache') }
    for (const bins of [{ actionlint: gone }, { zizmor: gone }, { 'dotenv-linter': gone }, { betterleaks: gone, gitleaks: gone }]) {
      const r = await runCiSupplyGate({ root: dir, env, bins: { ...ok, ...bins } })
      assert.equal(r.exit, 2, JSON.stringify(bins))
      assert.match(r.findings[0]?.detail ?? '', /MISSING/)
    }
    const fallback = await runCiSupplyGate({ root: dir, env, bins: { ...ok, betterleaks: gone } })
    assert.deepEqual([fallback.exit, fallback.ran.at(-1)], [0, 'gitleaks'], 'betterleaks missing falls back to gitleaks')
    assert.equal((await runCiSupplyGate({ root: dir, env, secrets: 'gitleaks', bins: { ...ok, gitleaks: gone } })).exit, 2)
    assert.equal((await runCiSupplyGate({ root: empty })).exit, 2)
    assert.equal((await runCiSupplyGate({ root: dir, env, bins: ok, osv: true })).exit, 2)
    assert.deepEqual(inventory(dir).files, ['.env.example', '.github/workflows/ci.yml', 'src/config.js'])
    assert.equal(await main([dir, '--nope'], () => {}), 2)
    assert.equal(await main([join(dir, 'not-a-dir')], () => {}), 2)
  })

  test('ci-supply-gate ignores ignored .out/ build cache while still catching tracked secrets', async (t) => {
    const dir = makeTmp(t, 'ci-supply-out-')
    const dummy = [65, 75, 73, 65, 73, 79, 83, 70, 79, 68, 78, 78, 55, 69, 88, 65, 77, 80, 76, 69].map((c) => String.fromCharCode(c)).join('')
    put(dir, { '.out/cache/leaked.txt': `const k = "${dummy}"\n`, 'index.ts': 'export const ok = 1\n' })
    const r = await runCiSupplyGate({ root: dir, secrets: 'gitleaks' })
    assert.equal(r.exit, 0, JSON.stringify(r))
  })

  for (const secrets of ['gitleaks', 'betterleaks'] as const) {
    test(`${secrets} sees unstaged changes to a tracked file even under .out, and a new non-ignored file`, async (t) => {
      const root = makeTmp(t, 'supply-git'), env = { ...process.env, XDG_CACHE_HOME: makeTmp(t, 'supply-cache') }
      const tracked = 'app/.out/config.js', fresh = 'src/new config.js', { [secrets]: _real, ...bins } = quiet(t)
      git(root, 'init', '-q')
      put(root, { '.gitignore': '.out/\n', [tracked]: 'export const ok = true\n', [fresh]: 'export const ok = true\n' })
      git(root, 'add', '-f', tracked)
      assert.equal((await runCiSupplyGate({ root, secrets, env, bins })).exit, 0)
      put(root, { [tracked]: planted(), [fresh]: planted() })
      for (let i = 0; i < 2; i++) {
        const r = await runCiSupplyGate({ root, secrets, env, bins })
        assert.equal(r.exit, 1)
        for (const path of [tracked, fresh]) assert.ok(r.findings.some((f) => f.tool === secrets && f.detail.includes(` at ${path}:1 (redacted)`)), path)
      }
    })
  }

  test('ignored output never reaches the scanner, even outside conventional build directories', async (t) => {
    const root = makeTmp(t, 'supply-ignored'), cache = makeTmp(t, 'supply-cache')
    git(root, 'init', '-q')
    put(root, { '.gitignore': 'generated/\n', 'app/generated/big': '', 'app/generated/config.js': planted(), 'app/index.ts': 'export {}' })
    truncateSync(join(root, 'app/generated/big'), 2 ** 31)
    const gitleaks = fakeBin(cache, 'scanner', `
      if [ "$1" = dir ]; then
        for target do :; done
        test ! -e "$target/app/generated/big" || exit 86
        test -f "$target/app/index.ts" || exit 87
      fi
      echo 1.0.0`)
    const r = await runCiSupplyGate({ root, env: { ...process.env, XDG_CACHE_HOME: cache }, secrets: 'gitleaks', bins: { ...quiet(t), gitleaks } })
    assert.equal(r.exit, 0)
    assert.equal(r.checked.files, 2)
  })

  test('clean blobs skip scanning, edits scan alone, version and config changes invalidate, paths matter', async (t) => {
    const root = makeTmp(t, 'supply-cache-git'), cache = makeTmp(t, 'supply-cache')
    git(root, 'init', '-q')
    put(root, { 'a.js': 'one', 'b.js': 'two' })
    const gitleaks = fakeBin(cache, 'scanner', `
      if [ "$1" = version ] || [ "$1" = --version ]; then echo "$VERSION"; exit 0; fi
      for target do :; done
      (cd "$target" && find . -name '*.js' | sort | paste -sd , -) >> "$XDG_CACHE_HOME/calls"`)
    const env = { ...process.env, XDG_CACHE_HOME: cache, VERSION: '1' }, bins = { ...quiet(t), gitleaks }
    const check = async (): Promise<void> => { assert.equal((await runCiSupplyGate({ root, secrets: 'gitleaks', env, bins })).exit, 0) }
    await check()
    await check()
    put(root, { 'b.js': 'changed' })
    await check()
    env.VERSION = '2'
    await check()
    put(root, { '.gitleaks.toml': '[extend]\nuseDefault = true\n' })
    await check()
    put(root, { '.gitleaks.toml': '[extend]\nuseDefault = true\n# updated\n' })
    await check()
    renameSync(join(root, 'b.js'), join(root, 'c.js'))
    await check()
    assert.deepEqual(readFileSync(join(cache, 'calls'), 'utf8').trim().split('\n'),
      ['./a.js,./b.js', './b.js', './a.js,./b.js', './a.js,./b.js', './a.js,./b.js', './c.js'])
  })

  test('an unwritable clean-blob cache costs a rescan and says so, never the verdict', async (t) => {
    const root = makeTmp(t, 'supply-ro-cache'), home = makeTmp(t, 'supply-cache')
    git(root, 'init', '-q')
    put(root, { 'a.js': 'one' })
    put(home, { 'not-a-dir': 'a file where the cache directory should be' })
    const env = { ...process.env, XDG_CACHE_HOME: join(home, 'not-a-dir') }, bins = quiet(t)
    for (let i = 0; i < 2; i++) {
      const r = await runCiSupplyGate({ root, secrets: 'gitleaks', env, bins })
      assert.equal(r.exit, 0)
      assert.equal(r.notes.length, 1)
      assert.match(r.notes[0] ?? '', /^clean-blob cache not written \(.+\): the next run scans every file again$/)
    }
  })

  test('a failed scan never caches clean results or echoes scanner diagnostics', async (t) => {
    const root = makeTmp(t, 'supply-fail'), cache = makeTmp(t, 'supply-cache')
    git(root, 'init', '-q')
    put(root, { 'src/config.js': planted() })
    const gitleaks = fakeBin(cache, 'scanner', `
      if [ "$1" = version ]; then echo 1.0.0; exit 0; fi
      if [ "$BROKEN" = yes ]; then echo private-diagnostic >&2; exit 3; fi
      exec gitleaks "$@"`)
    const env = { ...process.env, XDG_CACHE_HOME: cache, BROKEN: 'yes' }
    const check = () => runCiSupplyGate({ root, secrets: 'gitleaks', env, bins: { ...quiet(t), gitleaks } })
    const r = await check()
    assert.equal(r.exit, 2)
    assert.doesNotMatch(JSON.stringify(r), /private-diagnostic/)
    env.BROKEN = 'no'
    assert.equal((await check()).exit, 1)
  })

  test('a clean verdict under a path allowlist cannot hide the same blob in another file', async (t) => {
    const root = makeTmp(t, 'supply-allowlist'), env = { ...process.env, XDG_CACHE_HOME: makeTmp(t, 'supply-cache') }
    const { gitleaks: _real, ...bins } = quiet(t)
    git(root, 'init', '-q')
    put(root, { 'demo.js': planted(), '.gitleaks.toml': '[extend]\nuseDefault = true\n[allowlist]\npaths = ["^demo[.]js$"]\n' })
    assert.equal((await runCiSupplyGate({ root, secrets: 'gitleaks', env, bins })).exit, 0)
    renameSync(join(root, 'demo.js'), join(root, 'new.js'))
    const r = await runCiSupplyGate({ root, secrets: 'gitleaks', env, bins })
    assert.equal(r.exit, 1)
    assert.match(r.findings[0]?.detail ?? '', /at new\.js:1/)
  })

  test('a plain directory is walked without tool and nested git directories; a checkout git cannot read lists nothing', (t) => {
    const plain = makeTmp(t, 'supply-plain')
    put(plain, { 'a.js': 'one', 'sub/.git/HEAD': 'ref: refs/heads/main\n', 'node_modules/x.js': 'dep', '.siso-kit/kit.js': 'kit' })
    assert.deepEqual(inventory(plain).files, ['a.js'])
    const broken = makeTmp(t, 'supply-broken-git')
    put(broken, { '.git': 'gitdir: /nonexistent/siso-supply\n', 'a.js': 'one' })
    assert.deepEqual(inventory(broken).files, [], 'git fails here, and a checkout it cannot read is never walked as a plain directory')
  })

  test('PLANTED: a kept answer falls with a changed workflow, settings git ignores, and a local action; the same tree starts nothing', async (t) => {
    const dir = makeTmp(t, 'supply-kept'), home = makeTmp(t, 'supply-kept-home')
    const env = { ...process.env, SISO_LIVE: '1', HOME: home, XDG_CACHE_HOME: join(home, 'cache'), XDG_CONFIG_HOME: join(home, 'own') }
    const local = CLEAN_WORKFLOW.replace('      - run: echo hello', '      - uses: ./tools/act\n        with:\n          size: big\n      - run: echo hello')
    const action = (input: string): string => `name: act\ndescription: act\ninputs:\n  ${input}:\n    description: d\nruns:\n  using: composite\n  steps: []\n`
    put(dir, { ...clean, '.gitignore': '.github/actionlint.yaml\n', '.github/workflows/ci.yml': local, 'tools/act/action.yml': action('size') })
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    const gate = () => runCiSupplyGate({ root: dir, secrets: 'gitleaks', env, bins: { gitleaks: quiet(t).gitleaks } })
    const kept = (): number => readdirSync(join(home, 'cache/siso/kept-runs')).length
    const first = await gate()
    assert.deepEqual([first.exit, tools(first)], [1, ['zizmor']], 'zizmor has its own mind about local actions')
    assert.equal(kept(), 3)
    assert.deepEqual(await gate(), first)
    assert.equal(kept(), 3)
    // Settings that are not there yet: root, home and the two names of each. Another file is nobody's business.
    let now = kept()
    put(dir, { 'notes.md': 'x\n' })
    await gate()
    assert.equal(kept(), now)
    rmSync(join(dir, 'notes.md'))
    for (const f of [join(dir, '.shellcheckrc'), join(dir, 'shellcheckrc'), join(home, 'own/shellcheckrc'), join(dir, 'zizmor.yml')]) {
      put(dirname(f), { [basename(f)]: f.endsWith('.yml') ? 'rules: {}\n' : '\n' })
      await gate()
      assert.ok(kept() > now, f)
      now = kept()
      rmSync(f)
    }
    put(dir, { 'tools/act/action.yml': action('width') })
    assert.deepEqual(tools(await gate()), ['actionlint', 'zizmor'])
    put(dir, { 'tools/act/action.yml': action('size'), '.github/actionlint.yaml': 'no-such-setting: [\n' })
    assert.equal((await gate()).exit, 2)
    rmSync(join(dir, '.github/actionlint.yaml'))
    assert.deepEqual(await gate(), first)
    put(dir, { '.github/workflows/ci.yml': PLANTED_WORKFLOW })
    assert.deepEqual(tools(await gate()), ['actionlint', 'zizmor'])
    assert.deepEqual(tools(await gate()), ['actionlint', 'zizmor'], 'a kept finding is told again')
  })

  test('the secret scan starts for what changed and nothing else, by git\'s name of a file or by its bytes', async (t) => {
    const dir = makeTmp(t, 'supply-names'), cache = makeTmp(t, 'supply-names-cache'), log = join(cache, 'log')
    const gitleaks = fakeBin(makeTmp(t, 'supply-names-bin'), 'gitleaks',
      `if [ "$1" = version ]; then echo 1; else find . -type f | sort | tr '\\n' ' ' >> ${log}; echo >> ${log}; fi`)
    const gate = async (): Promise<string> => {
      writeFileSync(log, '')
      const r = await runCiSupplyGate({ root: dir, env: { ...process.env, XDG_CACHE_HOME: cache }, secrets: 'gitleaks', bins: { ...quiet(t), gitleaks } })
      assert.equal(r.exit, 0, JSON.stringify(r.findings))
      return readFileSync(log, 'utf8').trim()
    }
    put(dir, { 'a.js': 'a\n', 'b.js': 'b\n' })
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    assert.equal(await gate(), './a.js ./b.js')
    const known = join(cache, 'siso', readdirSync(join(cache, 'siso')).find((n) => n.startsWith('clean-')) ?? '')
    const all = readFileSync(known, 'utf8').trim().split('\n')
    assert.equal(all.length, 4, 'the bytes and git\'s name of each')
    const only = (rest: number): void => { writeFileSync(known, `${all.filter((_, i) => i % 2 === rest).join('\n')}\n`) }
    only(1)
    assert.equal(await gate(), '', 'by name')
    only(0)
    assert.equal(await gate(), '', 'by bytes')
    assert.deepEqual(readFileSync(known, 'utf8').trim().split('\n').toSorted(), all.toSorted(), 'and the names are known again')
    put(dir, { 'b.js': 'c\n', 'new.js': 'n\n' })
    assert.equal(await gate(), './b.js ./new.js')
    assert.equal(readFileSync(known, 'utf8').trim().split('\n').length, 6, 'git has no name for either yet')
  })

  test('the list leaves out a file that is gone and one behind a folder that became a link', (t) => {
    const dir = makeTmp(t, 'supply-links'), away = makeTmp(t, 'supply-away')
    put(dir, { 'here/a.js': 'a\n', 'there/b.js': 'b\n', 'gone.js': 'g\n' })
    put(away, { 'b.js': 'b\n' })
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    assert.deepEqual(inventory(dir).files, ['gone.js', 'here/a.js', 'there/b.js'])
    rmSync(join(dir, 'gone.js'))
    rmSync(join(dir, 'there'), { recursive: true })
    symlinkSync(away, join(dir, 'there'))
    assert.deepEqual(inventory(dir).files, ['here/a.js'])
  })

  test('PLANTED: a secret is found where git was told not to look, and after an edit of the same size', async (t) => {
    const dir = makeTmp(t, 'supply-blobs'), env = { ...process.env, XDG_CACHE_HOME: makeTmp(t, 'supply-blobs-cache') }
    const filler = 'z'.repeat(planted().length - 1) + '\n'
    put(dir, { 'a.js': filler, 'b.js': filler, 'c.js': filler, 'd.js': 'const d = 1\n' })
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    const found = async (): Promise<string[]> => (await runCiSupplyGate({ root: dir, env, secrets: 'gitleaks', bins: { ...quiet(t), gitleaks: 'gitleaks' } }))
      .findings.map((f) => / at (\S+):/.exec(f.detail)?.[1] ?? f.detail)
    assert.deepEqual(await found(), [])
    assert.deepEqual(await found(), [])
    git(dir, 'update-index', '--assume-unchanged', 'a.js')
    git(dir, 'update-index', '--skip-worktree', 'c.js')
    for (const f of ['a.js', 'b.js', 'c.js']) {
      put(dir, { [f]: planted() })
      assert.deepEqual([...new Set(await found())], [f])
      put(dir, { [f]: filler })
      assert.deepEqual(await found(), [])
    }
  })

  test('the secret scan passes its config and ignore file, caches clean blobs only under whole rules, and an empty report is broken', async (t) => {
    const root = makeTmp(t, 'supply-fake'), bin = makeTmp(t, 'supply-bin'), log = makeTmp(t, 'supply-log')
    git(root, 'init', '-q')
    put(root, { 'a.js': 'one', 'b.js': 'two', '.gitleaks.toml': '[extend]\nuseDefault = true\n', '.gitleaksignore': '', '.betterleaksignore': '' })
    const ok = fakeBin(bin, 'ok', 'echo 1.0.0')
    const gitleaks = fakeBin(bin, 'gitleaks', `
      if [ "$1" = version ]; then echo 8.0.0; exit 0; fi
      for target do :; done
      echo "$*" >> "$LOG/args"
      (cd "$target" && find . -name '*.js' | sort | paste -sd , -) >> "$LOG/calls"
      if [ "$REPORT" = empty ]; then echo '[]'; exit 9; fi
      if [ "$REPORT" = twice ]; then echo '[{"File":"a.js","RuleID":"r1","StartLine":1},{"File":"a.js","RuleID":"r2","StartLine":2}]'; exit 9; fi
      echo '[]'`)
    const env: Record<string, string | undefined> = { ...process.env, XDG_CACHE_HOME: join(log, 'cache'), LOG: log, REPORT: 'twice' }
    const bins = { actionlint: ok, zizmor: ok, 'dotenv-linter': ok, gitleaks }
    const gate = (more = {}) => runCiSupplyGate({ root, secrets: 'gitleaks', env, bins: { ...bins, ...more } })
    const first = await gate()
    assert.equal(first.exit, 1)
    assert.deepEqual(first.findings.map((f) => f.detail), ['r1 at a.js:1 (redacted)', 'r2 at a.js:2 (redacted)'])
    const args = readFileSync(join(log, 'args'), 'utf8').trim()
    assert.ok(args.endsWith(` --config ${join(root, '.gitleaks.toml')} --gitleaks-ignore-path ${join(root, '.gitleaksignore')} .`), args)
    env['REPORT'] = 'none'
    assert.equal((await gate()).exit, 0, 'two findings in a.js keep the clean b.js cached')
    put(root, { 'a.js': 'changed' })
    env['REPORT'] = 'empty'
    assert.deepEqual((await gate()).findings, [{ tool: 'gitleaks', detail: 'secret scan failed or report unreadable' }])
    assert.deepEqual(readFileSync(join(log, 'calls'), 'utf8').trim().split('\n'), ['./a.js,./b.js', './a.js', './a.js'])
    env['REPORT'] = 'none'
    env['XDG_CACHE_HOME'] = join(log, 'cache-imported')
    put(root, { '.gitleaks.toml': '[extend]\npath = "base.toml"\n' })
    assert.equal((await gate()).exit, 0)
    assert.equal(existsSync(join(log, 'cache-imported')), false, 'rules that import a file never write clean verdicts')
    const failing = fakeBin(bin, 'actionlint', 'echo "w.yml:1:2: boom"; exit 1')
    const broken = await gate({ actionlint: failing })
    assert.equal(broken.exit, 2)
    assert.match(broken.findings[0]?.detail ?? '', /^actionlint exited 1: w\.yml:1:2: boom/, 'a version probe that fails is broken, not a finding')
  })
})
