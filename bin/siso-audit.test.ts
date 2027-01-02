import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { field, parseJson, sha256 } from '../packages/contract/contract.api.ts';
import { makeTmp, put, runTs } from '../test-support/support.ts';

function cli(cwd: string, status: number, ...args: string[]) {
  const result = runTs('bin/siso.ts', args, { cwd });
  assert.equal(result.status, status, result.stderr + result.stdout);
  return status === 2 ? result.stderr : result.stdout;
}
const audit = (repo: string, code: number, ...args: string[]) => cli(repo, code, 'audit', ...args);

test('SQL coverage catches an unlisted query and ignores commented calls', t => {
  const repo = makeTmp(t);
  put(repo, { 'app.ts': 'db.query("select 1"); // db.query("select 2")', 'prev.json': { release: 'v1', queries: [] } });
  assert.match(audit(repo, 1, 'sql', '.', 'prev.json'), /"path":"app.ts","line":1/);
  put(repo, { 'prev.json': { release: 'v1', queries: [{ id: 'a', sql: 'select 1' }] } });
  assert.match(audit(repo, 0, 'sql', '.', 'prev.json'), /"checked":1/);
});

test('SQL compatibility refuses duplicate query ids before opening a pool', t => {
  const repo = makeTmp(t), query = { id: 'repeat', sql: 'select 1' };
  put(repo, { 'prev.json': { release: 'v1', queries: [query, query] } });
  assert.match(cli(repo, 2, 'sql-compat', '--manifest', 'prev.json', '--migrations', '.', '--state-dir', '.', '--role', 'reader'), /duplicate query id/);
});

test('a grant inherited through a cycle fails the matrix audit', t => {
  const repo = makeTmp(t);
  put(repo, { 'matrix.json': { capabilities: ['read'], roles: {
    one: { grants: ['read'], inherits: ['two'], tier: 'viewer' }, two: { grants: [], inherits: ['one'], tier: 'viewer' },
  } } });
  assert.match(audit(repo, 1, 'grants', 'matrix.json'), /inherit-cycle/);
});

test('row policies force tenant isolation and refuse invalid identifiers', t => {
  const repo = makeTmp(t), table = { table: 'orders', tenant: 'space', owner: 'author', approved: 'accepted', idType: 'uuid' };
  put(repo, { 'table.json': table });
  const sql = field(parseJson(audit(repo, 0, 'rls', 'table.json')), 'sql');
  assert.match(String(sql), /ALTER TABLE "orders" FORCE ROW LEVEL SECURITY/);
  assert.match(String(sql), /"space" = .*app.tenant/);
  put(repo, { 'table.json': { ...table, table: 'not a name' } });
  assert.match(audit(repo, 2, 'rls', 'table.json'), /plain lower-case name/);
});

test('a policy expires on its last day', t => {
  const repo = makeTmp(t);
  put(repo, { 'rows.json': [{ id: 'limit', verifiedOn: '2025-01-01', expiresAt: '2025-02-01' }] });
  assert.match(audit(repo, 1, 'expiry', 'rows.json', '2025-02-01'), /expired/);
  assert.match(audit(repo, 0, 'expiry', 'rows.json', '2025-01-31'), /"failClosed":0/);
});

test('parity distinguishes a reachable stub from a missing operation', t => {
  const repo = makeTmp(t), route = { kind: 'route', id: 'GET /orders' };
  put(repo, { 'routes.json': { incumbent: [route, { kind: 'job', id: 'cleanup' }],
    rewrite: [{ ...route, implemented: true, reachable: true, stub: true }] } });
  const result = audit(repo, 1, 'parity', 'routes.json');
  assert.match(result, /STUB_503/);
  assert.match(result, /MISSING/);
});

test('a coverage mapping needs both fixtures on disk', t => {
  const repo = makeTmp(t);
  put(repo, { 'rules.json': { rules: [{ id: 'r', enforcementLayer: 'lint' }] }, 'gate.ts': '', 'bad.ts': '',
    'map.json': { mappings: [{ ruleId: 'r', active: true, gate: 'gate.ts', badFixture: 'bad.ts', goodFixture: 'good.ts' }] } });
  assert.match(audit(repo, 1, 'coverage', 'rules.json', 'map.json'), /good.ts does not exist/);
  put(repo, { 'good.ts': '' });
  assert.match(audit(repo, 0, 'coverage', 'rules.json', 'map.json'), /"mappings":1/);
});

test('a red baseline cannot certify a mutant kill', t => {
  const repo = makeTmp(t);
  put(repo, { 'run.json': [{ id: 'm', invariant: 'round-trip', baselineGreen: false, killedOnBaselineGreen: true }] });
  assert.match(audit(repo, 1, 'mutants', 'run.json'), /baseline-red/);
});

test('an unmapped destination fails the boot log check', t => {
  const repo = makeTmp(t);
  put(repo, { 'trap.jsonl': JSON.stringify({ event: 'UNMAPPED_REFUSED', transport: 'fetch', protocol: 'https:', host: 'example.org', port: 443 }) });
  assert.match(audit(repo, 1, 'egress', 'trap.jsonl'), /UNMAPPED_EGRESS_REFUSED/);
  put(repo, { 'trap.jsonl': 'broken' });
  assert.match(audit(repo, 2, 'egress', 'trap.jsonl'), /malformed egress/);
});

test('retired claim scan counts repeats on the same line', t => {
  const repo = makeTmp(t);
  put(repo, { 'copy.md': 'outdated and OUTDATED', 'claims.json': { claims: [
    { id: 'old', pattern: 'outdated', reason: 'removed', receipt: 'proof', catch: ['outdated'], pass: ['current'] },
  ] } });
  assert.match(audit(repo, 1, 'claims', 'claims.json', 'copy.md'), /"actual":2/);
});

test('a patch with a stale base hash cannot pass and leaves the source intact', t => {
  const repo = makeTmp(t);
  put(repo, { 'app.ts': 'moved', 'change.json': { schema: 'siso.patch-rail/1', id: 'edit', file: 'app.ts', reason: 'update', testCmd: 'npm test',
    baseSha256: sha256('old'), patchedSha256: sha256('new'), createdAt: '2025-01-01T00:00:00Z', expiresAt: '2025-01-02T00:00:00Z',
    replacements: [{ find: 'old', replace: 'new' }] } });
  assert.match(audit(repo, 1, 'patch', 'change.json'), /BASE_HASH_MISMATCH/);
  assert.equal(readFileSync(join(repo, 'app.ts'), 'utf8'), 'moved');
});

test('the lint ratchet flags a regression and a previously unseen rule', t => {
  const repo = makeTmp(t);
  put(repo, { 'base.json': { version: 1, rules: { old: 1 } }, 'now.json': { version: 1, rules: { old: 2, fresh: 1 } } });
  const report = audit(repo, 1, 'ratchet', 'base.json', 'now.json');
  assert.match(report, /grew/);
  assert.match(report, /unbaselined/);
});

test('scar generation rejects ambiguous targets and emits a guard for a unique fix', t => {
  const repo = makeTmp(t);
  put(repo, { 'src/order.ts': 'return 1; return 1;', 'bug.json': { id: 'SCAR-901', title: 'Wrong count', targetFile: 'src/order.ts',
    search: 'return 1;', replace: 'return 2;', guardTest: 'test/order.test.ts', safeToDeleteWhen: 'Count is derived.' } });
  assert.match(audit(repo, 2, 'scar', 'bug.json'), /more than once/);
  put(repo, { 'src/order.ts': 'return 1;' });
  assert.match(audit(repo, 0, 'scar', 'bug.json'), /the bug is back/);
});

test('CI shards partition a non-divisible item set exactly once', t => {
  const repo = makeTmp(t), items = ['one', 'two', 'three', 'four', 'five'];
  put(repo, { 'tests.json': items });
  const parts = ['0', '1'].flatMap(index => field(parseJson(audit(repo, 0, 'shard', 'tests.json', index, '2')), 'items'));
  assert.deepEqual(parts.map(String).toSorted(), items.toSorted());
  assert.match(audit(repo, 2, 'shard', 'tests.json', '2', '2'), /out of bounds/);
});

test('volatile prompt prefixes invalidate cache reads', t => {
  const repo = makeTmp(t);
  put(repo, { 'AGENTS.md': 'now: Date.now()\n' + 'stable instructions\n'.repeat(60) });
  assert.match(audit(repo, 1, 'kv', '.'), /dynamic-clock-call/);
});

test('a component without provenance fails the public CLI', t => {
  const repo = makeTmp(t);
  put(repo, { 'Card.tsx': 'export const Card = () => <main />;' });
  assert.match(cli(repo, 1, 'ui-provenance', '.', '--json'), /UIHUB_PROVENANCE_MISSING/);
});

test('siso audit live exposes help, sample manifest, and fails closed on missing or invalid manifests', t => {
  const repo = makeTmp(t);
  assert.match(audit(repo, 0, 'live', '--help'), /siso\.live-estate\/1/);
  assert.match(audit(repo, 0, 'live', '--sample'), /"schema":\s*"siso\.live-estate\/1"/);
  assert.match(audit(repo, 2, 'live'), /missing --manifest/);
  put(repo, { 'bad.json': { schema: 'wrong/1' } });
  assert.match(audit(repo, 2, 'live', '--manifest', 'bad.json'), /expected schema/);
});
