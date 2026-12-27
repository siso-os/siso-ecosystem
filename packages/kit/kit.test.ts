import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { checkLocks } from '../teeth/index.ts';
import { makeTmp, put, runTs } from '../../test-support/support.ts';
import { doctor, init, readLock, sync } from './kit.ts';

const params = { name: 'adopt', role: 'client', liveHosts: [], trunks: ['main'], owners: [] } as const;
const read = (dir: string, name: string) => parseJson(readFileSync(join(dir, name), 'utf8'));

test('CODEOWNERS protects root config and manifests once, even when protectedPaths overlaps', async t => {
  const owner = '@example-org/owners';
  const config = ['.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json'];
  for (const protectedPaths of [[], [...config, 'kit.lock', 'db/', 'db/']]) {
    const dir = makeTmp(t, 'kit-owners');
    init(dir, { ...params, owners: [owner], protectedPaths });
    const rules = readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8').split('\n').map(line => line.split(/\s+/));
    for (const path of new Set([...config, ...protectedPaths])) {
      assert.deepEqual(rules.filter(([pattern]) => pattern === `/${path}`), [[`/${path}`, owner]], path);
    }
    assert.deepEqual(checkLocks(dir), []);
    assert.deepEqual(await doctor(dir), []);
  }
});

const scar = (id: string, machineGuard: string) => ({ id, machineGuard, safeToDeleteWhen: 'covered by the compiler' });
const ledger = (...scars: readonly (ReturnType<typeof scar> & { fast?: boolean })[]) => ({ schema: 'siso.scars/1', scars });

test('doctor runs a shared fast guard once per invocation and reports every affected scar on failure, skip or empty test', async (t) => {
  const dir = makeTmp(t, 'fast-scars');
  init(dir, params);
  const guard = 'packages/app/scar.test.ts';
  const fast = { ...scar('S-1', guard), fast: true };
  const setup = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
  put(dir, {
    'SCARS.json': ledger(fast),
    'ops/memory/SCARS.json': ledger({ ...fast, id: 'S-2', machineGuard: './' + guard }),
    [guard]: setup + "import { appendFileSync } from 'node:fs';\ntest('guard', () => { assert.equal(process.env.TZ, 'UTC'); appendFileSync('runs', 'x'); });\n",
  });
  assert.deepEqual(await doctor(dir), []);
  assert.equal(readFileSync(join(dir, 'runs'), 'utf8'), 'x');
  for (const body of ["test('guard', () => assert.fail('planted'));", "test.skip('guard', () => {});", "test.todo('guard');", '']) {
    put(dir, { [guard]: setup + body + '\n' });
    const errors = (await doctor(dir)).filter((f) => f.rule === 'scars/fast-guard-failed' && f.severity === 'error');
    assert.equal(errors.length, 2, body);
    for (const id of ['S-1', 'S-2']) assert.ok(errors.some((f) => f.message.includes(id) && f.message.includes(guard)), body);
  }
});

test('doctor accepts legacy gate files without running them and rejects missing, directory and non-test fast guards', async (t) => {
  const dir = makeTmp(t, 'legacy-scars');
  init(dir, params);
  const legacy = scar('legacy', 'packages/app/gate.ts');
  const slow = { ...scar('slow', 'packages/app/slow.test.ts'), fast: false };
  put(dir, {
    'SCARS.json': ledger(legacy, slow),
    [legacy.machineGuard]: "throw new Error('must not run');\n",
    [slow.machineGuard]: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('slow', () => assert.fail('must not run'));\n",
  });
  assert.deepEqual(await doctor(dir), []);
  const outside = makeTmp(t, 'outside-guard');
  put(outside, { 'outside.test.ts': "import { test } from 'node:test';\ntest('outside', () => {});\n" });
  symlinkSync(join(outside, 'outside.test.ts'), join(dir, 'link.test.ts'));
  const invalid = [scar('missing', 'gone.test.ts'), scar('directory', 'packages/app'), { ...legacy, fast: true },
    { ...scar('external', 'link.test.ts'), fast: true }];
  put(dir, { 'SCARS.json': ledger(...invalid) });
  const errors = (await doctor(dir)).filter((f) => f.gate === 'v2/scars' && f.severity === 'error');
  for (const { id, machineGuard } of invalid) assert.ok(errors.some((f) => f.message.includes(id) && f.message.includes(machineGuard)), id);
});

test('stamp and sync preserve both prior and explicit app roots, layout, starter tests and exports', t => {
  const dir = makeTmp(t, 'app-roots');
  const roots = ['ui/index.ts', 'api/handler.ts'];
  put(dir, { 'gates.config.json': { prodEntrypoints: ['ui/index.ts'] } });
  const exports = { '.': './ui/index.ts' };
  init(dir, { ...params, prodEntrypoints: roots }, { git: false, starter: { test: 'day0.test.ts', exports } });
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.deepEqual(lock.params.prodEntrypoints, roots);
  const config = read(dir, 'gates.config.json');
  assert.ok(config && typeof config === 'object' && 'layout' in config && 'prodEntrypoints' in config);
  assert.deepEqual(config.layout, { slices: ['packages/*'], processRoots: [], sharedRoots: ['packages/*'] });
  assert.deepEqual(config.prodEntrypoints, roots);
  const pkg = read(dir, 'package.json');
  assert.ok(pkg && typeof pkg === 'object' && 'exports' in pkg && 'scripts' in pkg && 'devDependencies' in pkg);
  assert.deepEqual(pkg.exports, exports);
  assert.deepEqual(pkg.devDependencies, { '@types/node': '22.20.7', typescript: '6.0.3' });
  assert.ok(pkg.scripts && typeof pkg.scripts === 'object' && 'test' in pkg.scripts);
  assert.match(String(pkg.scripts.test), /packages.*day0\.test\.ts$/);
  assert.deepEqual(sync(dir).updated, []);
  assert.deepEqual(read(dir, 'gates.config.json'), config);
  for (const file of ['index.ts', 'index.test.ts']) assert.equal(existsSync(join(dir, 'packages/app', file)), false);
});

test('sync deletes a file the kit stopped shipping as stamped and leaves every other one in place', t => {
  const body = '#!/bin/sh\nexit 0\n';
  for (const force of [false, true]) {
    const dir = makeTmp(t, 'sync-prune');
    const outside = makeTmp(t, 'sync-prune-outside');
    init(dir, params, { git: false });
    const shipped = readFileSync(join(dir, '.agents/hooks/guard.sh'));
    put(dir, { '.agents/hooks/old-hook.sh': body, '.agents/hooks/edited-hook.sh': `${body}# local\n`, '.agents/real/f': body, 'src.ts': body,
      '.git/x/y': body, '.agents/hooks/GUARD.sh': shipped.toString() });
    put(outside, { 'victim.sh': body });
    symlinkSync(join(outside, 'victim.sh'), join(dir, '.agents/hooks/linked-hook.sh'));
    symlinkSync(outside, join(dir, 'linked-dir'));
    symlinkSync('real', join(dir, '.agents/lnk'));
    // Left in place, as named: edited; reached through a link out of the repo or inside it; a key no kit writes (`./`, `..`);
    // outside the kit's folders. Skipped: a symlink, a missing file, and a case-only twin of a file the kit still ships.
    const left = ['.agents/hooks/edited-hook.sh', 'linked-dir/victim.sh', `../${basename(outside)}/victim.sh`, './.agents/hooks/guard.sh',
      '.agents/lnk/f', 'src.ts', '.git/x/y'];
    const dropped = ['.agents/hooks/old-hook.sh', ...left, '.agents/hooks/linked-hook.sh', join(outside, 'victim.sh'), '.agents/hooks/never-there.sh',
      '.agents/hooks/GUARD.sh'];
    const lock = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
    const files = isRecord(lock) ? lock['files'] : null;
    assert.ok(isRecord(lock) && isRecord(files));
    const hashOf = (k: string): string => (k.startsWith('./') || k.endsWith('GUARD.sh') ? sha256(shipped) : sha256(body));
    put(dir, { 'kit.lock': { ...lock, files: { ...files, ...Object.fromEntries(dropped.map((k) => [k, hashOf(k)])) } } });
    if (force) {
      // The CLI says what went and what stayed; a left file is no conflict, so the exit stays 0.
      const cli = runTs('bin/siso-kit.ts', ['sync', dir, '--force']);
      assert.equal(cli.status, 0, cli.stderr);
      assert.match(cli.stdout, /^  removed \.agents\/hooks\/old-hook\.sh: the kit no longer ships it$/m);
      const why = "the kit no longer ships it, but it was edited here or sits outside the kit's own folders, so it stays;"
        + ' delete it if nothing uses it';
      assert.ok(cli.stdout.split('\n').includes(`  left .agents/hooks/edited-hook.sh: ${why}`), cli.stdout);
      assert.equal(cli.stdout.match(/^  left /gm)?.length, left.length);
      assert.doesNotMatch(cli.stdout, /linked-hook|never-there|GUARD/);
    } else {
      const r = sync(dir);
      assert.deepEqual([r.removed, r.left], [['.agents/hooks/old-hook.sh'], left]);
    }
    assert.equal(existsSync(join(dir, '.agents/hooks/old-hook.sh')), false);
    assert.equal(readFileSync(join(dir, '.agents/hooks/edited-hook.sh'), 'utf8'), `${body}# local\n`, 'an edited file stays, even with force');
    for (const kept of [join(outside, 'victim.sh'), join(dir, '.agents/real/f'), join(dir, 'src.ts'), join(dir, '.git/x/y')]) {
      assert.equal(readFileSync(kept, 'utf8'), body, kept);
    }
    assert.deepEqual(readFileSync(join(dir, '.agents/hooks/guard.sh')), shipped, 'a file the kit still ships stays');
    assert.equal(existsSync(join(dir, '.agents/hooks/GUARD.sh')), true);
    const after = readLock(dir);
    assert.ok(typeof after !== 'string');
    for (const k of dropped) assert.equal(k in after.files, false);
    assert.deepEqual([sync(dir).removed, sync(dir).left], [[], []]);
  }
});

test('a default stamp still supplies the app and a malformed client configuration is rejected before writing', t => {
  const dir = makeTmp(t, 'default-seed');
  init(dir, params, { git: false });
  for (const file of ['index.ts', 'index.test.ts']) assert.equal(existsSync(join(dir, 'packages/app', file)), true);
  for (const cfg of [null, [], { prodEntrypoints: ['../outside'] }, { prodEntrypoints: 'api' }]) {
    const bad = makeTmp(t, 'invalid-entrypoints');
    put(bad, { 'gates.config.json': JSON.stringify(cfg) });
    assert.throws(() => init(bad, params, { git: false }), /object|prodEntrypoints/);
    assert.equal(existsSync(join(bad, 'kit.lock')), false);
  }
});

test('an independent checkout is pinned identically by the launcher and hosted workflow', t => {
  const bedrock = makeTmp(t, 'kernel-ref'), dir = makeTmp(t, 'pinned-client');
  const git = (...args: string[]) => execFileSync('git', ['-C', bedrock, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'kernel');
  const head = git('rev-parse', 'HEAD');
  init(dir, params, { git: false, bedrock });
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.equal(lock.bedrockRef, head);
  const workflow = readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8');
  assert.ok(workflow.includes('ref: ' + head + '\n'));
  assert.ok(!workflow.includes('UNPINNED'));
});

test('sync moves the old engine commit to the new one in the repo\'s own workflows and bedrock.pin, and nowhere else', (t) => {
  const dir = makeTmp(t, 'sync-repin'), old = 'a'.repeat(40), other = 'b'.repeat(40);
  init(dir, params, { git: false });
  const lock = readFileSync(join(dir, 'kit.lock'), 'utf8');
  const now = (parseJson(lock) as { bedrockRef: string }).bedrockRef;
  const own = (ref: string): string => `# uses ${ref} twice: ${ref}, and ${other}\n`;
  put(dir, { 'kit.lock': lock.replaceAll(now, old), '.github/workflows/own.yml': own(old), 'bedrock.pin': `${old}\n`, 'docs/log.md': own(old) });
  assert.deepEqual(sync(dir).repinned.toSorted(), ['.github/workflows/own.yml', 'bedrock.pin']);
  assert.equal(readFileSync(join(dir, '.github/workflows/own.yml'), 'utf8'), own(now));
  assert.equal(readFileSync(join(dir, 'bedrock.pin'), 'utf8'), `${now}\n`);
  assert.equal(readFileSync(join(dir, 'docs/log.md'), 'utf8'), own(old), 'history keeps the commit it was written with');
  assert.deepEqual(sync(dir).repinned, []);
});

test('doctor overlaps configured gold checks, reuses visible file list for static gold checks, and keeps sorted findings', async (t) => {
  const dir = makeTmp(t, 'doctor-gold-overlap');
  init(dir, params);
  const binDir = join(dir, '.out/fake-bin');
  const pgReport = JSON.stringify({
    coverage: { dynamicStatements: 0 },
    results: [{ filePath: 'db/migrations/0001_init.sql', checks: [], policyViolations: [], maxRisk: 'LOW' }],
  });
  const sqFinding = JSON.stringify([{
    rule_name: 'require-concurrent-index-creation', file: 'db/migrations/0001_init.sql', line: 1, message: 'planted sql lock finding',
  }]);
  put(dir, {
    'package.json': JSON.stringify({ name: 'demo-gold', dependencies: { 'unleash-server': '5.0.0' } }),
    'gates.local.json': JSON.stringify({ gold: { sql: true, ci: true } }),
    'db/migrations/0001_init.sql': "BEGIN;\nCREATE INDEX idx_t ON t(x);\nCOMMIT;\n",
    '.github/workflows/ci.yml': [
      'name: ci', 'on:', '  push:', '    branches: [main]', 'jobs:', '  t:',
      '    runs-on: ubuntu-24.04', '    env:', '      TZ: UTC', '    steps:', '      - run: echo ok',
    ].join('\n') + '\n',
    '.out/fake-bin/pgfence': `#!/bin/sh\nprintf '%s' '${pgReport}'\n`,
    '.out/fake-bin/squawk': `#!/bin/sh\nprintf '%s' '${sqFinding}'\nexit 1\n`,
    '.out/fake-bin/actionlint': `#!/bin/sh\nprintf '.github/workflows/ci.yml:1:1: planted workflow finding\\n'\nexit 1\n`,
    '.out/fake-bin/zizmor': `#!/bin/sh\nexit 0\n`,
    '.out/fake-bin/dotenv-linter': `#!/bin/sh\nexit 0\n`,
    '.out/fake-bin/betterleaks': `#!/bin/sh\nif [ "$1" = "version" ]; then echo "betterleaks 0.0.0"; exit 0; fi\nexit 0\n`,
  });
  execFileSync('chmod', ['+x', ...['pgfence', 'squawk', 'actionlint', 'zizmor', 'dotenv-linter', 'betterleaks'].map((n) => join(binDir, n))]);
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    PGFENCE: join(binDir, 'pgfence'),
    SQUAWK: join(binDir, 'squawk'),
    SISO_GATES_NO_CACHE: '1',
    XDG_CACHE_HOME: join(dir, '.out/cache'),
  };
  const first = await doctor(dir, { today: '2026-12-27', env });
  const second = await doctor(dir, { today: '2026-12-27', env });
  assert.deepEqual(first, second, 'doctor findings order must be deterministic across runs');
  const rules = first.map((f) => f.rule);
  assert.ok(rules.includes('gold/license-deny'), `expected static gold license finding, got ${rules.join(', ')}`);
  assert.ok(rules.includes('gold/sql/squawk/require-concurrent-index-creation'), `expected sql finding, got ${rules.join(', ')}`);
  assert.ok(rules.includes('gold/ci/actionlint'), `expected ci finding, got ${rules.join(', ')}`);
  const sorted = first.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  assert.deepEqual(first, sorted, 'doctor output must stay stably sorted');
});
