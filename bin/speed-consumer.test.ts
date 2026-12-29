import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { KIT_ROOT, makeTmp, put } from '../test-support/support.ts';

function checkWiring(repo: string, run: (name: string, args: string[], code: number) => string) {
  const shard = parseJson(readFileSync(join(KIT_ROOT, 'packages/wiring-gate/examples/catalog/wiring-gate.shard.json'), 'utf8'));
  assert.ok(isRecord(shard));
  put(repo, {
    'wiring-gate.config.json': {
      pins: { latest: 'v2.0.1', consumers: [{ path: 'pin.json', json_path: 'version' }] },
      orphans: { packages: ['units/*'], consumers: ['app'] }, shards: 'catalog',
    },
    'pin.json': { version: 'v2.0.1' }, 'units/kit/index.ts': 'export {};',
    'app/index.ts': 'import "../units/kit/index.ts";', 'catalog/kit.shard.json': shard,
  });
  const audit = (code: number) => {
    const cli = parseJson(run('siso-wiring-gate', ['audit'], code));
    const api = execFileSync(process.execPath, ['--input-type=module', '-e',
      "import { audit } from '@siso/ecosystem/wiring-gate'; console.log(JSON.stringify(audit('wiring-gate.config.json')));",
    ], { cwd: repo, encoding: 'utf8' });
    assert.deepEqual(parseJson(api), cli);
    assert.ok(isRecord(cli) && isRecord(cli['checks']));
    assert.equal(cli['ok'], code === 0);
    return Object.entries(cli['checks']).filter(([, result]) => isRecord(result) && result['ok'] === false).map(([name]) => name);
  };
  assert.deepEqual(audit(0), []);
  put(repo, { 'pin.json': { version: 'v2.0.0' } });
  assert.deepEqual(audit(1), ['pins']);
  put(repo, { 'pin.json': { version: 'v2.0.1' }, 'app/index.ts': 'export {};' });
  assert.deepEqual(audit(1), ['orphans']);
  put(repo, { 'app/index.ts': 'import "../units/kit/index.ts";', 'catalog/kit.shard.json': { ...shard, wired_in: [] } });
  assert.deepEqual(audit(1), ['shards', 'orphans']);
}

test('installed speed tools cache a foreign project and catch assertion, barrel and environment faults', (t) => {
  const repo = makeTmp(t, 'speed-consumer');
  const kit = join(repo, 'node_modules/@siso/ecosystem'), bin = join(repo, 'node_modules/.bin');
  const stage = makeTmp(t, 'speed-package');
  const env = { PATH: [dirname(process.execPath), process.env['PATH']].join(delimiter), TZ: 'UTC', EXPECTED_ANSWER: '42' };
  // Pack a clean source tree. An installed package cannot rely on native TS stripping or prepare at install time.
  for (const file of ['package.json', '.npmignore', 'packages', 'bin', '.agents/hooks']) {
    cpSync(join(KIT_ROOT, file), join(stage, file), {
      recursive: true, filter: (path) => !path.endsWith('.test.ts') && !path.endsWith('/node_modules') && !path.endsWith('/target'),
    });
  }
  const checkExports = (cwd: string) => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { STATIC_CACHE_SCHEMA } from '@siso/ecosystem/ci';
    import { stripOnceFlag } from '@siso/ecosystem/testloop/strip-cache';
    assert.equal(STATIC_CACHE_SCHEMA, 'siso.static-cache/3');
    assert.match(stripOnceFlag(), /^--import=data:/);
    for (const door of ['engine', 'healer', 'truth', 'live-types', 'testloop', 'wiring-gate']) {
      assert.ok(Object.keys(await import('@siso/ecosystem/' + door)).length);
    }`], { cwd, env });
  const sourcePackage = readFileSync(join(stage, 'package.json'), 'utf8');
  checkExports(stage);
  const excluded = ['.out/test-cache/private.txt', '.out/speed/unrelated.mjs', 'packages/ci/.out/cache.txt'];
  put(stage, Object.fromEntries(excluded.map(path => [path, 'must stay local'])));
  const npm = { env: { ...env, HOME: makeTmp(t, 'npm-home') }, timeout: 60_000, encoding: 'utf8' as const };
  const tar = execFileSync('npm', ['pack', '--offline', '--silent'], { ...npm, cwd: stage }).trim().split('\n').at(-1);
  assert.ok(tar && tar.endsWith('.tgz'));
  assert.equal(readFileSync(join(stage, 'package.json'), 'utf8'), sourcePackage);
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', join(stage, tar)],
    { ...npm, cwd: repo });
  for (const path of excluded) assert.equal(existsSync(join(kit, path)), false, path);
  const pkg = parseJson(readFileSync(join(kit, 'package.json'), 'utf8'));
  assert.ok(isRecord(pkg) && isRecord(pkg['bin']));
  for (const name of ['siso-bedrock-mcp', 'siso-test', 'siso-check', 'siso-proof-passport', 'siso-diff-mutants', 'siso-ci',
    'siso-ci-bench', 'siso-heal', 'siso-wiring-gate']) {
    assert.equal(typeof pkg['bin'][name], 'string');
    assert.ok(existsSync(join(bin, name)));
  }
  const file = 'spec/answer.test.ts', barrel = 'lib/index.ts';
  const source = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { value } from '../lib/index.ts';
test('answer', () => assert.equal(value, Number(process.env.EXPECTED_ANSWER)));`;
  const entry = "export { value } from './answer.ts';";
  put(repo, {
    'package.json': { type: 'module' }, '.gitignore': 'node_modules/\n.out/\n',
    'bedrock-ci.json': { testGlobs: ['spec/**/*.test.ts'], checks: [{ name: 'contract', cmd: ['node', '--test', file], cache: true }] },
    [file]: source, [barrel]: entry, 'lib/answer.ts': 'export const value: number = 42;',
  });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  checkExports(repo);
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bedrock_inspect', arguments: { repo } } });
  const reply = parseJson(execFileSync(join(bin, 'siso-bedrock-mcp'), [], { cwd: repo, env, input: input + '\n', encoding: 'utf8', timeout: 30_000 }));
  assert.ok(isRecord(reply) && isRecord(reply['result']));
  assert.match(JSON.stringify(reply['result']), /filesScanned/);
  const run = (name: string, args: string[], code: number, want = '42') => {
    const child = spawnSync(join(bin, name), args, {
      cwd: repo, env: { ...env, EXPECTED_ANSWER: want }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, code, `${name}: ${String(child.error ?? '')} ${child.stdout} ${child.stderr}`);
    return name === 'siso-wiring-gate' ? child.stdout : child.stdout + child.stderr;
  };
  put(repo, { 'read.ts': 'export const read = (url: string) => fetch(url)\n' });
  assert.match(run('siso-heal', ['--check', 'read.ts'], 1), /fixable.*fetch-signal/);
  assert.match(run('siso-heal', ['--fix', 'read.ts'], 0), /fixed.*fetch-signal/);
  assert.match(run('siso-heal', ['--check', 'read.ts'], 0), /clean read.ts/);
  for (const name of ['siso-proof-passport', 'siso-diff-mutants']) assert.match(run(name, [], 2), /usage:/);
  assert.match(run('siso-ci-bench', ['--repo', repo], 0), /power [\d.]+\/100/);
  assert.match(run('siso-ci-bench', ['--repos', `${repo},${kit}`], 0), /power [^]*power /); // one worker thread for each
  const both = (code: number, cached: number, want?: string, staticCached = cached) => {
    for (const name of ['siso-test', 'siso-check']) {
      const output = run(name, ['--repo', repo, '--json'], code, want);
      assert.match(output, name === 'siso-check' ? /"cached":\s*(?:true|false)/ : /"cached":\s*\d/);
      assert.match(output, new RegExp('"cached":\\s*' + (name === 'siso-check' ? String(Boolean(staticCached)) : String(cached))));
      if (code === 1) assert.match(output, name === 'siso-check' ? /"exit":\s*1/ : /strictEqual|strictly equal|AssertionError/);
    }
  };
  both(0, 0);
  both(0, 1);
  const costs = parseJson(readFileSync(join(repo, '.out/test-cache/test-costs.json'), 'utf8'));
  assert.ok(isRecord(costs) && Number(costs[file]) > 0);
  const dir = join(repo, '.out/static-cache');
  assert.equal(readdirSync(dir).length, 1);
  assert.match(readFileSync(join(dir, readdirSync(dir)[0] ?? ''), 'utf8'), /siso\.static-cache\/3/);
  writeFileSync(join(repo, file), source.replace('Number(', '1 + Number('));
  both(1, 0);
  writeFileSync(join(repo, file), source);
  both(0, 0, '42', 1); // restored static tree can replay its original receipt
  writeFileSync(join(repo, barrel), 'export const value = 41;');
  both(1, 0);
  writeFileSync(join(repo, barrel), entry);
  both(0, 0, '42', 1);
  both(1, 0, '43');
  checkWiring(repo, run);
  const event = { clientSlug: 'sample', route: 'local', cashCents: 0, shadowListCents: 5,
    acceptedChanges: 1, slotCapacityUnits: 2, slotUsedUnits: 1 };
  put(repo, { 'cost.json': { events: [event], clientCapsCents: { sample: 5 } }, 'bedrock-ci.json': {
    schema: 'siso.bedrock-ci/1', checks: [{ name: 'contract', cmd: ['node', '--test', file] }],
    clocks: { edit: ['contract'], pr: ['contract'], trunk: ['contract'] },
    runner: { runsOn: 'ubuntu-24.04', cacheDir: 'ci', pgPoolMode: 'off' },
    gates: { static: true, 'cost-ledger': { input: 'cost.json' }, 'wiring-gate': { config: 'wiring-gate.config.json' } },
    cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'on-success' },
  }, [file]: source.replace('Number(process.env.EXPECTED_ANSWER)', '42') });
  const edit = run('siso-ci', ['run', '--clock', 'edit'], 0);
  assert.match(edit, /"stage":"cost-ledger","ok":true,"exceeded":0/);
  assert.match(edit, /PASS\s+contract/);
  assert.match(run('siso-ci', ['run', '--clock', 'pr'], 1), /wired_in/);
});
