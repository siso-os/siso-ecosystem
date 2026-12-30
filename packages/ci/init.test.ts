import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { checkWorkflowPhysics } from '../gates/index.ts';
import { loadCiFastConfig } from './ci-fast-config.ts';
import { workflowEgress } from './residency.ts';
import { BASELINE_FILE, CONTRACT_FILE, INIT_PROFILES, initMain, planInit, WORKFLOW_FILE, type InitProfile } from './init.ts';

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
    assert.equal(config.residency?.mode, profile.startsWith('local-only') ? 'local_only' : undefined);
    assert.ok((files[CONTRACT_FILE] ?? '').trimEnd().split('\n').length <= 10, profile);
    assert.deepEqual(checkWorkflowPhysics(WORKFLOW_FILE, text), []);
    assert.equal(text.split(REF).length, 3);
    assert.equal(/runs-on: self-hosted/.test(text), profile.startsWith('local-only'));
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

const PACKAGE = (script: string) => ({ 'package.json': JSON.stringify({ scripts: { test: script } }) });
test('the node profile hands a plain node --test to siso-test and leaves any other runner alone', t => {
  const load = (files: Record<string, string>) => {
    const repo = makeTmp(t, 'init-node'), { files: written, notes } = plan(files, 'node');
    put(repo, written);
    return { ...loadCiFastConfig(repo), notes, workflow: written[WORKFLOW_FILE] ?? '' };
  };
  assert.deepEqual(load(PACKAGE('node --test "src/**/*.test.ts"')).tests?.globs, ['src/**/*.test.ts']);
  const plain = load({});
  assert.deepEqual([plain.tests?.with, plain.tests?.cmd, plain.gates.doctor?.node, plain.notes], ['siso-test', ['node', '--test'], '24.22', []]);
  assert.match(plain.workflow, /node-version: '24\.22\.3'/);
  for (const script of ['vitest run', 'node --test --test-only', 'node --test && echo x', 'node --test $(ls)']) {
    const other = load(PACKAGE(script));
    assert.equal(other.tests, undefined, script);
    assert.match(other.notes.join(''), /npm run test/);
  }
});

test('the python profile shares pytest out by file unless the project picks its own tests', () => {
  const lane = (files: Record<string, string>) => /"with": "file-shards"/.test(plan(files, 'python').files[CONTRACT_FILE] ?? '');
  assert.equal(lane({ 'pyproject.toml': '[tool.pytest.ini_options]\nminversion = "8"\n' }), true);
  assert.equal(lane({ 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["t"]\n' }), false);
  assert.equal(lane({ 'pytest.ini': '[pytest]\npython_files = check_*.py\n' }), false);
  assert.equal(lane({ 'setup.py': '' }), false, 'unittest discovers for itself');
});

test('--shards makes a matrix, --passport signs, and both refuse what they cannot do', () => {
  const make = (profile: InitProfile, more: { shards?: number; passport?: boolean }, files: Record<string, string> = { 'pytest.ini': '' }) =>
    planInit(path => files[path] ?? null, { profile, ref: REF, branch: 'main', ...more }).files[WORKFLOW_FILE] ?? '';
  const sharded = make('python', { shards: 3 });
  assert.match(sharded, /shard: \['1\/3', '2\/3', '3\/3'\][^]*shard: \$\{\{ matrix\.shard \}\}/);
  const signed = make('node', { passport: true });
  assert.match(signed, /passport-reuse: true\n {4}secrets:\n {6}passport-signing-key: \$\{\{ secrets\.PASSPORT_SIGNING_KEY \}\}\n$/);
  for (const text of [sharded, signed]) assert.deepEqual(checkWorkflowPhysics(WORKFLOW_FILE, text), []);
  assert.throws(() => make('go', { shards: 2 }), /--shards needs/);
  assert.throws(() => make('node', { shards: 2, passport: true }), /--passport needs/);
  assert.throws(() => make('python', { passport: true }), /--passport needs/);
});

test('the pdpl profile writes a workflow that its own fence accepts', () => {
  const { files } = plan({ 'package.json': '{}' }, 'local-only-pdpl');
  assert.deepEqual(workflowEgress(WORKFLOW_FILE, files[WORKFLOW_FILE] ?? ''), []);
  assert.match(files[CONTRACT_FILE] ?? '', /"noEgress": true[^]*"trunk": "read-only"/);
});

test('node and python also get a measured ratchet, and one that exists stays', async t => {
  const repo = makeTmp(t, 'init-ratchet');
  put(repo, { 'package.json': '{}' });
  const init = async (...args: string[]) => initMain(['--ref', REF, '--profile', 'node', ...args], repo, null, () => {}, () => {});
  assert.equal(await init(), 0);
  assert.equal(existsSync(join(repo, BASELINE_FILE)), false);
  assert.equal(await init('--write'), 0);
  assert.match(readFileSync(join(repo, BASELINE_FILE), 'utf8'), /"smellCount": \d+/);
  writeFileSync(join(repo, BASELINE_FILE), 'mine');
  assert.equal(await init('--write'), 0);
  assert.equal(readFileSync(join(repo, BASELINE_FILE), 'utf8'), 'mine');
});

test('PostgreSQL turns the pool on and migrations turn sql-safety on, only where they are found', t => {
  const load = (files: Record<string, string>, profile: InitProfile, migrations?: string) => {
    const repo = makeTmp(t, 'init-db'), read = (path: string) => files[path] ?? null;
    const { files: written, notes } = planInit(read, { profile, ref: REF, branch: 'main', ...(migrations === undefined ? {} : { migrations }) });
    put(repo, written);
    assert.ok((written[CONTRACT_FILE] ?? '').trimEnd().split('\n').length <= 10);
    const { runner, gates } = loadCiFastConfig(repo);
    return { pool: runner.pgPoolMode, sql: gates.sql, fast: gates.fast, notes: notes.join(' ') };
  };
  const deps = (name: string) => ({ 'package.json': JSON.stringify({ devDependencies: { [name]: '1' } }) });
  const plain = load({ 'package.json': '{}' }, 'node');
  assert.deepEqual([plain.pool, plain.sql, plain.fast, plain.notes], ['off', undefined, ['doc-links', 'secrets'], '']);
  assert.equal(load(deps('@electric-sql/pglite'), 'node').pool, 'off');
  assert.equal(load({ 'requirements.txt': 'psycopg==3' }, 'python').pool, 'recycle');
  const full = load(deps('pg'), 'node', 'db/migrations');
  assert.deepEqual([full.pool, full.sql?.migrations, full.sql?.staticOnly], ['recycle', 'db/migrations', true]);
  const local = load(deps('pg'), 'local-only');
  assert.equal(local.pool, 'off');
  assert.match(local.notes, /PostgreSQL 16 is on your runner/);
  assert.equal(load({ 'package.json': '{}' }, 'node', 'my db/migrations').sql, undefined, 'a folder the contract cannot name');
});

test('init finds the migrations folder itself', t => {
  const repo = makeTmp(t, 'init-find');
  put(repo, { 'go.mod': 'module x', 'db/migrations/001_a.sql': 'select 1;', 'fixtures/migrations/9.sql': '', 'docs/x.sql': '' });
  let log = '';
  assert.equal(initMain(['--ref', REF], repo, null, s => { log += s; }, () => {}), 0);
  assert.match(log, /"sql-safety": \{ "migrations": "db\/migrations", "staticOnly": true \}/);
});
