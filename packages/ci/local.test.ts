import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { field, parseJson } from '../contract/contract.api.ts';
import { ciMain } from './cli.ts';
import { localMain } from './local.ts';

test('public local CLI routes trusted adapters, reports real outcomes and keeps lane proposals separate', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-local-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const put = (file: string, value: string) => writeFileSync(join(repo, file), value);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  put('input.ts', 'export const value = 1;');
  const trusted = mkdtempSync(join(tmpdir(), 'trusted-'));
  t.after(() => rmSync(trusted, { recursive: true, force: true }));
  writeFileSync(join(trusted, 'adapter.mjs'), `
    export function createPlanner() {
      return {
        graph: () => ({ files: ['input.ts'], tests: ['input.test.ts'], edges: [['input.test.ts', 'input.ts']] }),
        plan: paths => ({ mode: 'affected', tests: paths.length ? ['input.test.ts'] : [], shadow: [], reasons: [] }),
      };
    }
    export function command({ mode }) {
      return { args: ['-e', mode === 'focus' ? 'process.exit(0)' : 'process.exit(9)'] };
    }
  `);
  put('queue.json', JSON.stringify([{ id: 'code', files: ['input.ts'] }, { id: 'test', files: ['input.test.ts'] }]));
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@localhost.invalid', 'commit', '-qm', 'base');
  const invoke = async (...args: string[]) => {
    let text = '', error = '';
    const code = await ciMain(['local', '--repo', repo, '--trust-adapter', join(trusted, 'adapter.mjs'), ...args], {
      stdout: s => { text += s; }, stderr: s => { error += s; },
    });
    return { code, error, data: text ? parseJson(text) : null };
  };
  let usage = '';
  assert.equal(await localMain(['--help'], repo, s => { usage = s; }, assert.fail), 0);
  assert.match(usage, /--trust-adapter FILE/);
  let rejected = '';
  assert.equal(await localMain(['--trust-adapter', join(repo, 'input.ts')], repo, assert.fail, s => { rejected = s; }), 2);
  assert.match(rejected, /outside the worktree/);
  assert.equal((await invoke('--mode', 'focus')).code, 1);
  put('input.ts', 'export const value = 2;');
  const plan = await invoke();
  assert.equal(plan.code, 0, plan.error);
  assert.equal(field(plan.data, 'executed'), false);
  assert.deepEqual(field(plan.data, 'changed'), ['input.ts']);
  const focus = await invoke('--mode', 'focus');
  assert.equal(field(focus.data, 'status'), 'passed');
  const audit = await invoke('--mode', 'audit');
  assert.equal(audit.code, 1);
  assert.equal(field(field(audit.data, 'run'), 'code'), 9);
  const lanes = await invoke('--lanes', join(repo, 'queue.json'));
  assert.deepEqual(field(lanes.data, 'lanes'), [['code'], ['test']]);
  assert.equal(field(lanes.data, 'safeToMerge'), false);
  assert.equal((await invoke('--mode', 'pr', '--base', 'HEAD')).code, 2);
  assert.equal((await invoke('--watch', '--mode', 'pr')).code, 2);
  assert.equal((await invoke('--timeout-ms', '0')).code, 2);
  assert.equal((await invoke('--unknown')).code, 2);
});
