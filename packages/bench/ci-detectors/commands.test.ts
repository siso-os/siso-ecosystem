// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseJson, field } from '../../contract/contract.api.ts';
import { fetchActions } from '../actions-timing/snapshot.ts';
import { scanSuite } from '../scan-suite.ts';
import { speedAuditMain } from '../speed-audit.ts';
import { parseEvents, proofFindings } from '../proof-events.ts';
import { ciAudit } from '../ci-detectors.ts';
import { commandCandidates, launches, missingStrip } from './commands.ts';

const root = mkdtempSync(join(tmpdir(), 'ci-static-'));
after(() => rmSync(root, { recursive: true, force: true }));
const actions = join(import.meta.dirname, '../fixtures/ci-timing/actions.json');
function repo() {
  const dir = mkdtempSync(join(root, 'suite-'));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  const put = (rel: string, value: string) => writeFileSync(join(dir, rel), value);
  const workflow = (step: string, major = 22) => put('.github/workflows/check.yml',
    `jobs:\n  unit:\n    steps:\n      - uses: actions/setup-node\n        with: { node-version: '${major}' }\n      - ${step}\n`);
  return { dir, put, workflow };
}

test('inheritance follows npm, wrapper exports and child resets without leaking across commands', () => {
  const { dir, put, workflow } = repo();
  put('package.json', JSON.stringify({ scripts: { test: 'bash test.sh', cyc: 'npm run cyc' }, engines: { node: '>=24' } }));
  workflow('env:\n          NODE_OPTIONS: "--require strip-cache.cjs"\n        run: npm test');
  put('test.sh', '# header\nnode --test\n');
  const check = () => missingStrip(launches(dir));
  assert.equal(check(), false);
  assert.equal(launches(dir)[0]?.options, '--require strip-cache.cjs');
  put('test.sh', 'env -i node --test');
  assert.equal(check(), true);
  put('test.sh', 'unset NODE_OPTIONS\nnode --test');
  assert.equal(check(), true);
  put('test.sh', 'export NODE_COMPILE_CACHE=.cache\nunset NODE_OPTIONS\nnode --test');
  assert.equal(check(), false);
  put('test.sh', 'export NODE_COMPILE_CACHE=.cache\nunset NODE_OPTIONS\nunset NODE_COMPILE_CACHE\nnode --test');
  assert.equal(check(), true);
  workflow('run: npm test', 24);
  assert.equal(check(), false);
  workflow('run: npm test');
  for (const cmd of ['node --test plain.js', 'node plain.js', 'vitest run', 'node --no-strip-types a.ts', 'node bin/siso-test.ts', 'node --import tsx a.ts']) {
    put('test.sh', cmd);
    assert.equal(check(), false);
  }
  put('test.sh', 'NODE_OPTIONS=--require=strip-cache.cjs node --test && node --test');
  assert.equal(check(), true);
  workflow('run: npm run cyc');
  assert.equal(launches(dir).length, 1);
});

test('static only findings stay candidates, scripts are never executed and aliases outside the repo are ignored', () => {
  const { dir, put, workflow } = repo();
  put('package.json', JSON.stringify({ scripts: { test: 'node --test', typecheck: 'tsc --noEmit' } }));
  workflow('run: |\n          npm test\n          npm run typecheck\n          npm run typecheck\n          touch marker');
  const commands = launches(dir);
  assert.equal(commands[0]?.scope, 1);
  assert.deepEqual(commands.map((c) => c.command), ['node --test', 'tsc --noEmit', 'tsc --noEmit', 'touch marker']);
  assert.deepEqual(commandCandidates(commands, false).map((f) => f.evidence), [[[1]], [[2], [3]]]);
  mkdirSync(join(dir, 'test'));
  for (let i = 0; i < 20; i++) put(`test/${i}.test.ts`, 'throw new Error("must never run")');
  const r = ciAudit(dir, { 'actions-json': actions }, true);
  assert.deepEqual(r.findings.filter((f) => f.confidence === 'candidate').map((f) => f.id),
    ['NODE22_STRIP_CACHE_MISSING', 'MISSING_TEST_CAS', 'DUPLICATE_STATIC_SCAN']);
  assert.equal(r.suite?.defaultTestFiles, 20);
  assert.ok(scanSuite(dir).findings.some((f) => f.id === 'TYPES_STRIPPED_EVERY_PROCESS'));
  assert.deepEqual(r.findings.find((f) => f.id === 'NODE22_STRIP_CACHE_MISSING')?.evidence, [[1]]);
  assert.equal(r.suite?.findings.length, 2);
  put('trace.jsonl', '{"kind":"worker","pid":1,"node_major":24,"sources":[]}');
  const partial = ciAudit(dir, { 'actions-json': actions, 'proof-events': join(dir, 'trace.jsonl') }, true);
  assert.deepEqual(partial.findings.filter((f) => f.confidence === 'candidate').map((f) => f.id),
    ['MISSING_TEST_CAS', 'DUPLICATE_STATIC_SCAN']);
  assert.doesNotMatch(JSON.stringify(r), /tsc --noEmit|touch marker/);
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e',
    "import {speedAuditMain} from './speed-audit.ts'; process.exitCode = speedAuditMain(process.argv.slice(1))",
    '--', '--actions-json', actions, '--scan-suite', '--repo', dir], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${JSON.stringify(r, null, 2)}\n`);
  assert.equal(existsSync(join(dir, 'marker')), false);
  writeFileSync(join(root, 'outside.sh'), 'node --test');
  symlinkSync(join(root, 'outside.sh'), join(dir, 'inside.sh'));
  workflow('run: bash inside.sh');
  assert.equal(missingStrip(launches(dir)), false);
});

test('package scripts alone, version pins and independent steps', () => {
  const { dir, put } = repo();
  put('package.json', JSON.stringify({ scripts: { test: 'node --test', a: 'tsc', b: 'tsc' }, engines: { node: '22' } }));
  assert.equal(missingStrip(launches(dir)), true);
  assert.equal(commandCandidates(launches(dir), false).length, 1);
  put('.node-version', '24');
  assert.equal(missingStrip(launches(dir)), false);
  put('.nvmrc', 'v22');
  assert.equal(missingStrip(launches(dir)), true);
  put('.github/workflows/check.yml', 'jobs:\n  first:\n    run: tsc -p a\n  second:\n    run: tsc -p b\n');
  assert.deepEqual(commandCandidates(launches(dir), false), []);
});

test('online CLI invokes only gh api GET, caps the first page and rejects failures', (t) => {
  const { dir } = repo();
  const asOf = '2026-01-01T00:00:00Z';
  const response = { id: 41, run_attempt: 1, head_sha: 'b'.repeat(40), created_at: asOf, event: 'push', workflow_id: 2 };
  const fake = join(dir, 'gh');
  writeFileSync(fake, `#!/bin/sh
[ "$1 $2 $3" = "api --method GET" ] || exit 1
case "$4" in
  repos/example/demo/actions/runs[?]created=*) echo '${JSON.stringify({ total_count: 2, workflow_runs: [response, response] })}' ;;
  repos/example/demo/actions/runs/41/attempts/1/jobs[?]*) echo '{"total_count":0,"jobs":[]}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const writes: string[] = [], errors: string[] = [];
  t.mock.method(process.stdout, 'write', (s: string) => { writes.push(s); return true; });
  t.mock.method(process.stderr, 'write', (s: string) => { errors.push(s); return true; });
  const path = process.env['PATH'];
  try {
    process.env['PATH'] = dir;
    const args = ['--repo', dir, '--as-of', asOf, '--actions-limit', '1', '--actions-repo'];
    assert.equal(fetchActions('example/demo', asOf, 1).runs.length, 1);
    assert.equal(speedAuditMain([...args, 'example/demo']), 0);
    const receipt = parseJson(writes[0] ?? '');
    assert.equal(field(field(receipt, 'window'), 'as_of'), '2026-01-01T00:00:00.000Z');
    assert.equal(field(receipt, 'revision'), response.head_sha);
    assert.equal(field(receipt, 'suite'), null);
    assert.equal(speedAuditMain([...args, 'example/other']), 2);
    assert.match(errors.join(''), /gh api GET failed/);
  } finally {
    if (path === undefined) delete process.env['PATH'];
    else process.env['PATH'] = path;
  }
});

test('workflow and job environment stays scoped, quoted calls work and a later step can reset inherited cache', () => {
  const { dir, put } = repo();
  put('.nvmrc', '22');
  put('.github/workflows/check.yml', [
    'env:', '  NODE_COMPILE_CACHE: .shared', 'jobs:', '  check:', '    steps:', '      - run: "node --test"',
    '      - run: env -i node --test', '      - run: node --test', '        env:', '          NODE_OPTIONS: --require=strip-cache.cjs',
  ].join('\n'));
  const commands = launches(dir);
  assert.deepEqual(commands.map((c) => [c.command, c.cache]), [['node --test', '.shared'], ['node --test', ''], ['node --test', '.shared']]);
  assert.equal(commands[2]?.options, '--require=strip-cache.cjs');
  assert.equal(missingStrip(commands), true);
});

test('command traces without lookup evidence remain candidates and recognized caches are exempt', () => {
  const event = { kind: 'test', binary: 'node', argv: ['--test'], success: true };
  const observed = (patch: Record<string, unknown>) => proofFindings(parseEvents(JSON.stringify([{ ...event, ...patch }])));
  assert.deepEqual(observed({}), [{ id: 'MISSING_TEST_CAS', confidence: 'candidate',
    evidence: [[1]], savings_seconds: { lower: 0, upper: null } }]);
  assert.deepEqual(observed({ argv: ['--test', '--test-cas'], cas_supported: true }), []);
  assert.equal(observed({ argv: ['--test', '--test-cas'], cas_supported: false }).length, 1);
  assert.deepEqual(observed({ binary: 'ci-run', argv: ['--cache-dir', '.out'], traced: true }), []);
  assert.deepEqual(observed({ binary: 'siso-test' }), []);
  assert.deepEqual(observed({ manifest_verified: true }), []);
  assert.deepEqual(observed({ proof_id: 'a' }), []);
  assert.deepEqual(observed({ fresh: true }), []);
});
