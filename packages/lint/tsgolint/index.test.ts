import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../../test-support/support.ts';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { narrowTsgolint, type LintProject } from './index.ts';

const tsconfig = JSON.stringify({ compilerOptions: { strict: true, target: 'es2023' }, include: ['**/*.ts'] });
const declaration = 'export declare function save(): Promise<void>;';
function project(root: string): LintProject {
  return { root, tsconfig, sources: [
    { path: 'caller.ts', kind: 'unchanged', declaration: 'export {};' },
    { path: 'service.ts', kind: 'unchanged', declaration },
    { path: 'unrelated.ts', kind: 'unchanged' },
    { path: 'globals.d.ts', kind: 'unchanged' },
    { path: 'script.ts', kind: 'global' },
    { path: 'modified.ts', kind: 'changed' },
  ] };
}
const request = (root: string) => ({
  version: 2, source_overrides: null,
  configs: [{ file_paths: [join(root, 'caller.ts')], rules: [{ name: 'no-floating-promises', options: { ignoreVoid: true } }] }],
});

test('headless lint sees an imported promise only through the overlay and accepts its handled twin', (t) => {
  const root = makeTmp(t, 'lint');
  // Deliberately different return type on disk proves that the backend used the declaration.
  const implementation = 'export function save(): void {}';
  const caller = "import { save } from './service';\nsave();";
  put(root, {
    'tsconfig.json': tsconfig, 'caller.ts': caller, 'service.ts': implementation,
    'unrelated.ts': 'export {};', 'globals.d.ts': '', 'script.ts': '', 'modified.ts': 'export {};',
  });
  const input = JSON.stringify(request(root));
  const narrowed = narrowTsgolint(input, project(root));
  const lint = (message: string): string => {
    const run = spawnSync(join(KIT_ROOT, 'node_modules/.bin/tsgolint'), ['headless'], { cwd: root, input: message, encoding: 'latin1' });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    assert.equal(run.stderr, '');
    return run.stdout;
  };
  assert.equal(lint(input), '');
  assert.match(lint(narrowed), /no-floating-promises|floatingVoid/);
  put(root, { 'caller.ts': caller.replace('save();', 'void save();') });
  assert.equal(lint(narrowed), '');
  assert.equal(readFileSync(join(root, 'tsconfig.json'), 'utf8'), tsconfig);
  assert.equal(readFileSync(join(root, 'service.ts'), 'utf8'), implementation);
});

test('keeps each target, changed and global roots, and omits unrelated modules', (t) => {
  const root = makeTmp(t);
  const input = request(root);
  const result = parseJson(narrowTsgolint(JSON.stringify(input), project(root)));
  assert.ok(isRecord(result));
  assert.deepEqual(result, { ...input, source_overrides: {
    [join(root, 'service.ts')]: declaration,
    [join(root, 'tsconfig.json')]: JSON.stringify({
      compilerOptions: { strict: true, target: 'es2023' }, files: ['caller.ts', 'globals.d.ts', 'script.ts', 'modified.ts'],
    }),
  } });
  const more = { ...input, configs: [...input.configs, { file_paths: [join(root, 'service.ts')], rules: [] }] };
  assert.doesNotMatch(narrowTsgolint(JSON.stringify(more), project(root)), /declare function/);
});

test('unknown protocol, existing buffers, missing targets and unsupported projects fall back intact', (t) => {
  const root = makeTmp(t);
  const p = project(root);
  const input = request(root);
  for (const change of [
    { version: 3 }, { source_overrides: { active: '' } }, { source_overrides: undefined }, { configs: [] },
    { configs: [{ file_paths: [join(root, 'missing.ts')] }] }, { configs: [{}] }, { report_semantic: true },
  ]) {
    const raw = JSON.stringify({ ...input, ...change });
    assert.equal(narrowTsgolint(raw, p), raw);
  }
  const raw = JSON.stringify(input);
  assert.equal(narrowTsgolint(raw, { ...p, tsconfig: '{"include":[],"references":[]}' }), raw);
  assert.equal(narrowTsgolint(raw, { ...p, tsconfig: 'bad json' }), raw);
  assert.equal(narrowTsgolint(raw, { ...p, sources: [...p.sources, { path: '../outside.ts', kind: 'unchanged', declaration }] }), raw);
});
