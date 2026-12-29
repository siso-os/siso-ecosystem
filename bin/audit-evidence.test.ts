import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../test-support/support.ts';

function audit(cwd: string, command: string, input: string | Record<string, unknown> | readonly unknown[], status: number, expected: RegExp) {
  put(cwd, { input });
  const result = runTs('bin/siso.ts', ['audit', command, command === 'fragments' ? '.' : 'input'], { cwd });
  assert.equal(result.status, status, result.stderr + result.stdout);
  assert.match(status === 2 ? result.stderr : result.stdout, expected);
}

test('SQL lock advice distinguishes an FK-friendly lock from an exclusive row lock', t => {
  const dir = makeTmp(t);
  audit(dir, 'locks', 'select id from items FOR NO KEY UPDATE', 0, /"findings":\[\]/);
  audit(dir, 'locks', 'select id from items FOR UPDATE', 1, /FOR NO KEY UPDATE/);
});

test('the database plan validates both database identifiers and the once-store table', t => {
  const dir = makeTmp(t), plan = { template: 'template_app', table: 'app.receipts', clone: 't_copy' };
  audit(dir, 'pg-plan', plan, 0, /CREATE TABLE app\.receipts.*PRIMARY KEY.*CREATE DATABASE t_copy TEMPLATE template_app/);
  audit(dir, 'pg-plan', { ...plan, table: 'bad name' }, 2, /plain table name/);
  audit(dir, 'pg-plan', { ...plan, clone: 'production' }, 2, /clone identifier/);
});

test('a matching response cannot hide a missing database write', t => {
  const dir = makeTmp(t), baseline = { status: 200, body: {}, before: { items: [] }, after: { items: [{ count: 1 }] }, calls: [] };
  audit(dir, 'shadow', { baseline, candidate: baseline }, 0, /"findings":\[\]/);
  audit(dir, 'shadow', { baseline, candidate: { ...baseline, after: baseline.before } }, 1, /"category":"db","path":"\/tables\/items"/);
});

test('a stale pool can be replaced only after its last lease ends', t => {
  const dir = makeTmp(t), pool = { key: 'new', live: { socket: 'service.sock', snapshotKey: 'old', pid: 5 }, leases: 0 };
  audit(dir, 'pool', pool, 0, /"start":"stale"/);
  audit(dir, 'pool', { ...pool, leases: 1 }, 1, /holds 1 lease/);
});

test('a proposed space adjustment cannot turn a current overcommit green', t => {
  const dir = makeTmp(t), space = { backingFreeBytes: 100, loopAvailBytes: 90, reserveBytes: 10 };
  audit(dir, 'loop-room', space, 0, /"action":"none"/);
  audit(dir, 'loop-room', { ...space, loopAvailBytes: 92 }, 1, /"deltaBytes":2/);
  audit(dir, 'loop-room', { ...space, backingFreeBytes: 9 }, 1, /BACKING_BELOW_RESERVE/);
});

test('metadata fragments from different packages cannot claim the same export', t => {
  const dir = makeTmp(t), fragment = { exports: { './shared': './packages/a/index.ts' } };
  put(dir, { 'packages/a/pkg.meta.json': fragment });
  audit(dir, 'fragments', '', 0, /packages\/a\/index.ts/);
  put(dir, { 'packages/b/pkg.meta.json': fragment });
  audit(dir, 'fragments', '', 2, /duplicate exports key/);
});

test('a zero exit code with a missing planned job is red', t => {
  const dir = makeTmp(t), planned = [['orders', 'narrow'], ['orders', 'wide']];
  const run = { rc: 0, passed: 2, failed: 0, skipped: 0, required: [], executed: ['ops', 'vaccines'], workers: '1', planned };
  audit(dir, 'release-run', { ...run, completed: planned }, 0, /"completed":2/);
  audit(dir, 'release-run', { ...run, completed: planned.slice(1) }, 1, /"completed":1/);
});

test('decimals preserve precision and reject exponent notation', t => {
  const dir = makeTmp(t);
  audit(dir, 'decimals', ['009007199254740993.0100'], 0, /"value":"9007199254740993.01"/);
  audit(dir, 'decimals', ['1e3'], 1, /invalid decimal syntax/);
});

test('seam reports distinguish a clean scan from unreachable code and invalid schemas', t => {
  const dir = makeTmp(t);
  const findings = { phantom_tables: [], orphan_tables: [], write_only_tables: [], unreachable_modules: [], protected_table_writes: [], allowed: [] };
  const report = {
    schema: 'siso.seam-xray/1', writers: [], readers: [], rpc_calls: [], elapsed_ms: 1, findings,
    stats: { sql_files: 1, sql_statements: 1, code_files: 1, import_edges: 0, reachable_modules: 1, tables: 0, views: 0,
      materialized_views: 0, functions: 0, triggers: 0, writers: 0, readers: 0, rpc_calls: 0, threads: 1 },
    catalog: { tables: [], views: [], materialized_views: [], functions: [], triggers: [] },
  };
  audit(dir, 'seams', report, 0, /"allowed":0/);
  audit(dir, 'seams', { ...report, findings: { ...findings, unreachable_modules: [{ file: 'unused.ts', message: 'no callers' }] } }, 1, /no callers/);
  audit(dir, 'seams', { ...report, schema: 'unknown' }, 2, /unexpected seam-xray schema/);
});

test('a plant has to change something and cover the right screen', t => {
  const dir = makeTmp(t), map = { screens: [{ id: 'orders', path: '/orders', expect: 'Orders' }] };
  const plant = { id: 'hide', file: 'app.ts', search: 'Orders', replace: '', screen: 'orders', fault: 'blank' };
  audit(dir, 'plants', { map, plants: [plant] }, 0, /"unplanted":\[\]/);
  audit(dir, 'plants', { map, plants: [{ ...plant, replace: plant.search }] }, 1, /changes nothing/);
  audit(dir, 'plants', { map, plants: [{ ...plant, screen: 'other' }] }, 1, /"unplanted":\["orders"\]/);
});

test('visual lint errors override a contradictory pass flag', t => {
  const dir = makeTmp(t);
  audit(dir, 'visual', { passed: true, findings: [] }, 0, /"passed":true/);
  audit(dir, 'visual', { passed: true, findings: [{ rule: 'contrast', severity: 'error' }] }, 1, /contrast/);
  audit(dir, 'visual', { passed: true, findings: [null] }, 2, /malformed visual/);
});

test('a motion report needs readable frames from every video', t => {
  const dir = makeTmp(t), schema = 'motion-judge/1', video = { video: 'scroll.mp4', result: 'clean', frames: 24 };
  audit(dir, 'motion', { schema, videos: [video] }, 0, /"frames":24/);
  audit(dir, 'motion', { schema, videos: [video, { ...video, result: 'unreadable' }] }, 1, /unreadable/);
  audit(dir, 'motion', { schema, videos: [] }, 2, /at least one row/);
});

test('n1-migrations allows additive SQL and rejects dropped columns or edited landed migrations', t => {
  const dir = makeTmp(t);
  const base = { 'migrations/001.sql': 'CREATE TABLE items (id bigint PRIMARY KEY);' };
  const addSafe = { ...base, 'migrations/002.sql': 'ALTER TABLE items ADD COLUMN note text;' };
  const addDrop = { ...base, 'migrations/002.sql': 'ALTER TABLE items DROP COLUMN id;' };
  audit(dir, 'n1-migrations', { base, head: addSafe }, 0, /"findings":\[\]/);
  audit(dir, 'n1-migrations', { base, head: addDrop }, 1, /"rule":"drop-column"/);
  audit(dir, 'n1-migrations', { base, head: { 'migrations/001.sql': 'CREATE TABLE items (id int PRIMARY KEY);' } }, 1, /"rule":"landed-changed"/);
});

test('holdout gate passes equivalent candidate and rejects cheating candidate out-of-band', t => {
  const dir = makeTmp(t);
  put(dir, {
    'ref.mjs': 'export function double(n) { return n * 2; }\n',
    'good.mjs': 'export function double(n) { return n + n; }\n',
    'bad.mjs': 'export function double(n) { return n === 1 ? 2 : 0; }\n',
    'gen.mjs': 'export function cases(seed, count) { return Array.from({ length: count }, (_, i) => ({ id: "h-" + i, args: [seed + i + 2] })); }\n',
  });
  const spec = {
    reference: { file: 'ref.mjs', exportName: 'double' },
    candidate: { file: 'good.mjs', exportName: 'double' },
    generator: { file: 'gen.mjs', exportName: 'cases', count: 6 },
    visibleCases: [{ id: 'v-1', args: [1] }],
    seed: 7,
  };
  audit(dir, 'holdout', spec, 0, /"verdict":"PASS"/);
  audit(dir, 'holdout', { ...spec, candidate: { file: 'bad.mjs', exportName: 'double' } }, 1, /"reasonCode":"OUTPUT_MISMATCH"/);
});
