import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { KIT_ROOT, makeTmp, put } from '../test-support/support.ts';

test('installed speed tools cache a foreign project and catch assertion, barrel and environment faults', (t) => {
  const repo = makeTmp(t, 'speed-consumer');
  const kit = join(repo, 'node_modules/@siso/ecosystem'), bin = join(repo, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  // Copy, never link the package. Node refuses native TS stripping inside node_modules.
  for (const file of ['package.json', 'packages', 'bin', '.agents/hooks']) {
    cpSync(join(KIT_ROOT, file), join(kit, file), {
      recursive: true, filter: (path) => !path.endsWith('.test.ts') && !path.endsWith('/node_modules') && !path.endsWith('/target'),
    });
  }
  const pkg = parseJson(readFileSync(join(kit, 'package.json'), 'utf8'));
  assert.ok(isRecord(pkg) && isRecord(pkg['bin']));
  for (const name of ['siso-test', 'siso-check', 'siso-proof-passport', 'siso-diff-mutants']) {
    const path: unknown = pkg['bin'][name];
    assert.equal(typeof path, 'string');
    symlinkSync(join(kit, String(path)), join(bin, name));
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
  const env = { PATH: [dirname(process.execPath), process.env['PATH']].join(delimiter), TZ: 'UTC', EXPECTED_ANSWER: '42' };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { STATIC_CACHE_SCHEMA } from '@siso/ecosystem/ci';
    import { stripOnceFlag } from '@siso/ecosystem/testloop/strip-cache';
    assert.equal(STATIC_CACHE_SCHEMA, 'siso.static-cache/3');
    assert.match(stripOnceFlag(), /^--import=data:/);
    for (const door of ['engine', 'truth', 'live-types', 'testloop']) {
      assert.ok(Object.keys(await import('@siso/ecosystem/' + door)).length);
    }`], { cwd: repo, env });
  const run = (name: string, args: string[], code: number, want = '42') => {
    const child = spawnSync(join(bin, name), args, {
      cwd: repo, env: { ...env, EXPECTED_ANSWER: want }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, code, `${name}: ${String(child.error ?? '')} ${child.stdout} ${child.stderr}`);
    return child.stdout + child.stderr;
  };
  for (const name of ['siso-proof-passport', 'siso-diff-mutants']) assert.match(run(name, [], 2), /usage:/);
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
});
