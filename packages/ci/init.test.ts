import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { checkWorkflowPhysics } from '../gates/index.ts';
import { loadCiFastConfig } from './ci-fast-config.ts';
import { CONTRACT_FILE, INIT_PROFILES, initMain, planInit, WORKFLOW_FILE, type InitProfile } from './init.ts';

const REF = 'a'.repeat(40);
const plan = (files: Record<string, string>, profile: InitProfile = 'auto') =>
  planInit(path => files[path] ?? null, { profile, ref: REF, branch: 'main' });
const checks = (files: Record<string, string>) => plan(files).files[CONTRACT_FILE] ?? '';

test('each stack gets its own commands, and a mixed repository gets all of them', () => {
  const node = checks({ 'package.json': '{"scripts":{"lint":"x","test":"echo no test specified"}}' });
  assert.match(node, /"npm","run","--silent","lint"/);
  assert.match(node, /"name": "test", "cmd": \["node","--test"\]/);
  assert.match(checks({ 'pyproject.toml': '[tool.ruff]\n[tool.pytest]', 'uv.lock': '' }), /\["uv","run","ruff","check","\."\][^]*\["uv","run","pytest","-q"\]/);
  assert.match(checks({ 'setup.py': '' }), /"unittest","discover"/);
  assert.match(checks({ 'Cargo.toml': '', 'Cargo.lock': '' }), /\["cargo","test","--locked"\]/);
  assert.match(checks({ 'go.mod': '' }), /"edit": \["vet"\], "pr": \["vet","go-test"\]/);
  assert.deepEqual(plan({ 'go.mod': '', 'package.json': '{}' }).stacks, ['ts-node', 'go']);
  assert.throws(() => plan({}), /choose a --profile/);
});

test('every profile writes a ten-line contract the runner accepts and a workflow with a full pin', t => {
  for (const profile of INIT_PROFILES) {
    const repo = makeTmp(t, 'init');
    const { files } = plan({ 'package.json': '{}' }, profile);
    put(repo, files);
    const config = loadCiFastConfig(repo), text = files[WORKFLOW_FILE] ?? '';
    assert.equal(config.residency?.mode, profile === 'local-only' ? 'local_only' : undefined);
    assert.ok((files[CONTRACT_FILE] ?? '').trimEnd().split('\n').length <= 10, profile);
    assert.deepEqual(checkWorkflowPhysics(WORKFLOW_FILE, text), []);
    assert.equal(text.split(REF).length, 3);
    assert.equal(/runs-on: self-hosted/.test(text), profile === 'local-only');
  }
});

test('nothing is written without --write, and another file is never replaced', t => {
  const repo = makeTmp(t, 'init-write');
  put(repo, { 'go.mod': 'module x' });
  let log = '';
  const print = (s: string) => { log += s; };
  const init = (...args: string[]) => initMain(['--ref', REF, ...args], repo, null, print, print);
  assert.equal(init(), 0);
  assert.equal(init('--dry-run'), 0);
  assert.equal(existsSync(join(repo, CONTRACT_FILE)), false);
  assert.equal(init('--write'), 0);
  assert.equal(init('--write'), 0, 'the same content again is fine');
  writeFileSync(join(repo, CONTRACT_FILE), 'mine');
  assert.equal(init('--write'), 1);
  assert.match(log, /bedrock-ci\.json already there/);
  assert.equal(readFileSync(join(repo, CONTRACT_FILE), 'utf8'), 'mine');
  for (const bad of [['--profile', 'java'], ['--dry-run', '--write'], ['--ref', 'main']]) assert.throws(() => init(...bad));
});
