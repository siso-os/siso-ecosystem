import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  audit, buildIndex, checkLifecycle, checkOrphans, checkPins, checkPlacement, validateShard, validateShardDirectory, validateStageTransition,
} from '../index.ts';
import { json } from '../src/input.ts';

const start = '2025-01-01T00:00:00Z';
const now = Date.parse('2025-01-10T00:00:00Z');
const found = {
  schema: 'siso.shard/1', id: 'bedrock.ci.pool', title: 'Reuse worker slots', kind: 'research', pillar: 'bedrock',
  sub_pillar: 'code-kernel/ci-speed/pool', tier: 2, stage: 'found', why_10x: 'Amortize startup across builds.',
  reasoning: ['Isolate state between runs.'], sources: [{ type: 'url', ref: 'https://example.org/pool' }],
  created_at: start, updated_at: start,
};
const reasoned = { ...found, stage: 'reasoned', success_criteria: 'Halve runtime', falsifier: 'State leaks' };
const admitted = { ...reasoned, stage: 'admitted', target_consumers: ['bedrock.ci'] };
const wired = { ...admitted, stage: 'wired', wired_in: [{ repo: 'example', path: 'src/pool.ts', symbol: 'reset' }] };
const proof = { command: 'node --test', after: '12s', verified_at: start };
const cut = { ...found, stage: 'cut', cut_reason: 'State leaked', graveyard_ref: 'graveyard.jsonl#bedrock.ci.pool' };
const grave = { id: cut.id, cut_reason: cut.cut_reason, graveyard_ref: cut.graveyard_ref };

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'wiring-gate-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const put = (path: string, data: unknown) => {
    const file = join(base, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  return { base, put };
}

test('strict schema rejects missing stage evidence, blank values, wrong types and unknown keys', () => {
  for (const [bad, field] of [
    [{ ...reasoned, success_criteria: undefined }, 'success_criteria'], [{ ...reasoned, falsifier: ' ' }, 'falsifier'],
    [{ ...admitted, target_consumers: [] }, 'target_consumers'], [{ ...wired, wired_in: [] }, 'wired_in'],
    [{ ...wired, sources: [] }, 'sources'], [{ ...wired, sources: [{ type: 'url', ref: 'bad' }] }, 'ref'],
    [{ ...wired, stage: 'proven' }, 'proof_receipt'], [{ ...cut, cut_reason: '' }, 'cut_reason'],
    [{ ...cut, graveyard_ref: undefined }, 'graveyard_ref'], [{ ...found, schema: 'siso.shard/2' }, 'schema'],
    [{ ...found, tier: 1.5 }, 'tier'], [{ ...found, id: 'bad id' }, 'id'], [{ ...found, pillar: 'other' }, 'pillar'],
    [{ ...found, created_at: '2025-02-30T00:00:00Z' }, 'created_at'], [{ ...found, ttl_days: 0 }, 'ttl_days'],
    [{ ...found, typo: true }, 'typo'], [{ ...found, sub_pillar: '../root' }, 'sub_pillar'],
  ] as const) {
    const result = validateShard(bad);
    assert.equal(result.ok, false, field);
    assert.ok(result.errors.some(error => error.path.endsWith(field)), field);
  }
  assert.ok(validateShard({ ...wired, stage: 'proven', proof_receipt: proof }).ok);
  assert.ok(validateShard({ ...found, kind: 'code', sources: [{ type: 'file', ref: 'src/pool.ts' }] }).ok);
  assert.ok(validateShard(cut).ok);
});

test('transition graph forbids skipped stages, reversal and resurrection', () => {
  for (const [from, to] of [['found', 'reasoned'], ['reasoned', 'admitted'], ['admitted', 'wired'], ['wired', 'proven'],
    ['found', 'cut'], ['proven', 'cut']]) assert.ok(validateStageTransition(from, to).ok);
  for (const [from, to] of [['found', 'wired'], ['wired', 'found'], ['cut', 'found'], ['cut', 'cut'], ['bad', 'cut']]) {
    assert.equal(validateStageTransition(from, to).ok, false);
  }
});

test('invalid JSON, repeated keys, duplicate IDs and missing inputs fail closed', t => {
  const { base, put } = fixture(t);
  assert.equal(validateShardDirectory(base).ok, false);
  assert.equal(validateShardDirectory(join(base, 'absent')).ok, false);
  put('a.shard.json', wired);
  put('nested/b.shard.json', wired);
  put('malformed.shard.json', '{');
  put('keys.shard.json', '{"stage":"found","stage":"cut"}');
  const result = validateShardDirectory(base);
  assert.equal(result.errors.length, 3);
  assert.ok(result.errors.some(error => error.code === 'duplicate'));
  assert.equal(buildIndex(base, now).ok, false);
});

test('TTL defaults, boundary, explicit renewal, edits and stuck queries', t => {
  const { base, put } = fixture(t);
  const file = 'idea.shard.json';
  put(file, found);
  assert.ok(checkLifecycle(base, Date.parse(start) + 7 * 86_400_000).ok);
  assert.deepEqual([...checkLifecycle(base, now).stuck], [found.id]);
  assert.equal(buildIndex(base, now).query({ stuck: true }).length, 1);
  put(file, admitted);
  assert.ok(checkLifecycle(base, now).ok);
  put(file, { ...admitted, ttl_days: 1 });
  assert.equal(checkLifecycle(base, now).ok, false);
  const edited = { ...reasoned, updated_at: new Date(now).toISOString() };
  put(file, edited);
  assert.equal(checkLifecycle(base, now).ok, false);
  put(file, { ...edited, renewal: { at: edited.updated_at, reason: 'Awaiting benchmark' } });
  assert.ok(checkLifecycle(base, now).ok);
  put(file, { ...edited, renewal: { at: edited.updated_at, reason: ' ' } });
  assert.equal(checkLifecycle(base, now).ok, false);
});

test('cuts require matching graves, historical records remain searchable and prevent resurrection', t => {
  const { base, put } = fixture(t);
  put('idea.shard.json', cut);
  assert.equal(checkLifecycle(base, now).ok, false);
  put('graveyard.jsonl', { ...grave, cut_reason: 'wrong' });
  assert.equal(checkLifecycle(base, now).ok, false);
  put('graveyard.jsonl', [grave, { ...grave, id: 'archive.other', cut_reason: 'superseded' }].map(row => JSON.stringify(row)).join('\n'));
  assert.ok(checkLifecycle(base, now).ok);
  assert.equal(buildIndex(base, now).query({ stage: 'cut' }).length, 2);
  assert.equal(buildIndex(base, now).query({ text: 'SUPERSEDED' }).length, 1);
  put('idea.shard.json', wired);
  assert.ok(checkLifecycle(base, now).errors.some(e => e.code === 'resurrected'));
  put('graveyard.jsonl', '{bad');
  assert.equal(checkLifecycle(base, now).ok, false);
});

const lock = { path: '.siso/ecosystem.lock.json', json_path: '$.kit.version' };
const workflow = { path: '.github/workflows/*.yml', regex: 'uses: example/kit@([^\\s]+)' };
const pins = { latest: 'v1.2.5', consumers: [lock, workflow] };

test('inspect every lock and workflow pin, with exact lag, strict defaults and configurable limits', t => {
  const { base, put } = fixture(t);
  put(lock.path, { kit: { version: 'v1.2.3' } });
  put('.github/workflows/build.yml', '- uses: example/kit@v1.2.5\n- uses: example/kit@v1.2.4\n# uses: example/kit@v1.2.0');
  const result = checkPins(base, pins);
  assert.equal(result.ok, false);
  assert.deepEqual(result.observations.map(row => row.lag), [2, 0, 1]);
  assert.equal(result.errors.length, 2);
  assert.ok(checkPins(base, { ...pins, max_drift: 2 }).ok);
  assert.equal(checkPins(base, { ...pins, max_drift: 2, consumers: [{ ...lock, max_drift: 1 }] }).ok, false);
});

test('SHA order is explicit and missing, malformed or incomparable pins fail closed', t => {
  const { base, put } = fixture(t);
  const spec = { latest: 'head', history: ['head', 'middle', 'older'], consumers: [lock], max_drift: 2 };
  put(lock.path, { kit: { version: 'older' } });
  const result = checkPins(base, spec);
  assert.ok(result.ok);
  assert.equal(result.observations[0]?.lag, 2);
  put(lock.path, { kit: { version: 'unlisted' } });
  assert.equal(checkPins(base, spec).ok, false);
  put(lock.path, {});
  assert.equal(checkPins(base, spec).ok, false);
  put('.github/workflows/build.yml', '# uses: example/kit@head');
  for (const consumer of [workflow, { ...workflow, regex: '(' }, { ...lock, path: 'missing' }]) {
    assert.equal(checkPins(base, { ...spec, consumers: [consumer] }).ok, false);
  }
});

const orphans = { packages: ['packages/*'], consumers: ['.'] };

test('external imports, scripts and workflows count, self imports, prefixes, examples and comments do not', t => {
  const { base, put } = fixture(t);
  for (const name of ['lost', 'kit', 'shell', 'workflow', 'rel']) put('packages/' + name + '/index.ts', 'export {};');
  put('packages/kit/package.json', { name: '@example/kit' });
  put('packages/lost/index.ts', 'import "lost";');
  put('src/main.ts', `import "@example/kit/api"; import "../packages/rel/index.ts"; import "lost-extra";
    // require("lost")
    const sample = 'import "lost"';`);
  put('package.json', { scripts: { test: 'echo lost && node packages/shell/index.ts' }, dependencies: { lost: '*' } });
  put('.github/workflows/check.yml', 'steps:\n  - run: |\n      node packages/workflow/index.ts');
  const result = checkOrphans(base, orphans);
  assert.equal(result.ok, false);
  assert.deepEqual(result.packages.filter(p => !p.wired_callers).map(p => p.id), ['packages/lost']);
  assert.ok(checkOrphans(base, { ...orphans, limit: 1 }).ok);
  assert.equal(checkOrphans(base, { ...orphans, limit: 1, baseline: ['packages/other'] }).ok, false);
});

test('only a live matching pre-wired shard can exempt an orphan', t => {
  const { base, put } = fixture(t);
  put('packages/' + found.id + '/index.ts', '');
  put('idea.shard.json', admitted);
  assert.ok(checkOrphans(base, orphans, checkLifecycle(base, now)).ok);
  for (const shard of [found, wired, { ...admitted, id: 'unrelated' }]) {
    put('idea.shard.json', shard);
    assert.equal(checkOrphans(base, orphans, checkLifecycle(base, now)).ok, false);
  }
});

const placement = {
  rules: [{ repo: 'product', forbidden: 'industry/**/ci-*.ts', belongs_in: 'bedrock' }],
  pairs: [{ left: 'engine', right: 'product', include: '**/*.ts' }],
};

test('forbidden placement, duplicate name and renamed identical bytes are separate findings', t => {
  const { base, put } = fixture(t);
  put('engine/reuse.ts', 'export const reusable = true;');
  put('product/reuse.ts', 'export const other = true;');
  put('product/copy.ts', 'export const reusable = true;');
  put('product/industry/tools/ci-build.ts', 'export {};');
  const result = checkPlacement(base, placement);
  assert.equal(result.ok, false);
  assert.equal(result.findings.length, 3);
  assert.ok(result.findings.some(f => f.includes('ADR-0031')));
  const allowed = { ...placement, ratchet_limit: 3, baseline: result.findings };
  assert.ok(checkPlacement(base, allowed).ok);
  put('product/industry/ci-new.ts', 'new');
  assert.equal(checkPlacement(base, allowed).ok, false);
  assert.equal(checkPlacement(base, { pairs: [{ ...placement.pairs[0], right: 'absent' }] }).ok, false);
});

test('valid shard index supports nested filters and URLs within 200 ms', t => {
  const { base, put } = fixture(t);
  put('nested/idea.shard.json', wired);
  put('other.shard.json', { ...wired, id: 'other', kind: 'code', pillar: 'agent-os', sources: [{ type: 'file', ref: 'main.ts' }] });
  const begin = performance.now();
  const index = buildIndex(join(base, '**/*.shard.json'), now);
  assert.ok(index.ok);
  const queryStart = performance.now();
  const results = index.query({ pillar: 'bedrock', sub_pillar: 'code-kernel/ci-speed', kind: 'research', stage: 'wired', text: 'isolate', urls_only: true });
  const end = performance.now();
  assert.deepEqual(results, ['https://example.org/pool']);
  assert.ok(end - queryStart < 50);
  assert.ok(end - begin < 200);
  assert.equal(index.query({ sub_pillar: 'code-kernel/ci' }).length, 0);
  assert.equal(index.query({ stage: 'found' }).length, 0);
});

test('CLI receipts cover all commands, resolve config-relative paths and fail on partial outages', t => {
  const { base, put } = fixture(t);
  put('catalog/worker.shard.json', wired);
  put(lock.path, { kit: { version: pins.latest } });
  put('.github/workflows/build.yml', '- uses: example/kit@v1.2.5');
  put('packages/kit/index.ts', 'export {};');
  put('engine/run.ts', 'import "kit";');
  put('product/app.ts', 'export const product = 1;');
  const config = put('wiring-gate.config.json', { shards: 'catalog', pins, placement, orphans });
  assert.ok(audit(config, 'all', now).ok);
  const cli = resolve(import.meta.dirname, '../bin/wiring-gate.ts');
  function run(status: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: base, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return json(result.stdout);
  }
  for (const cmd of ['audit', 'check-placement', 'check-pins', 'check-orphans']) run(0, cmd);
  run(0, 'validate-shards', 'catalog');
  assert.deepEqual(run(0, 'query', '--dir', 'catalog', '--urls-only', '--pillar', 'bedrock', '--stage', 'wired',
    '--sub-pillar', 'code-kernel'), { ok: true, errors: [], results: ['https://example.org/pool'] });
  put(lock.path, '{');
  put('catalog/bad.shard.json', { ...reasoned, falsifier: '' });
  put('product/industry/ci-oops.ts', '');
  put('packages/unused/index.ts', '');
  const result = audit(config, 'all', now);
  assert.equal(Object.values(result.checks).filter(check => !check.ok).length, 4);
  run(1, 'audit', '--config', config);
  run(1, 'query', 'catalog', '--bogus');
  for (const invalid of [{}, { shadrs: 'catalog' }, { pins: null }, { placement: {} }]) {
    assert.equal(audit(put('invalid.json', invalid)).ok, false);
  }
});

test('pending package mappings expire and require a live shard', t => {
  const { base, put } = fixture(t);
  put('packages/pool/package.json', { name: '@example/pool' });
  put('idea.shard.json', admitted);
  const spec = { ...orphans, pending: [{ package: 'packages/pool', shard: admitted.id }] };
  assert.equal(checkOrphans(base, spec).ok, false);
  assert.ok(checkOrphans(base, spec, checkLifecycle(base, now)).ok);
  assert.equal(checkOrphans(base, spec, checkLifecycle(base, now + 14 * 86_400_000)).ok, false);
});

test('the bundled catalog and audit config exercise the four checks together', () => {
  const config = resolve(import.meta.dirname, '../examples/wiring-gate.config.json');
  const result = audit(config, 'all', Date.parse('2026-12-29T00:00:00Z'));
  assert.equal(Object.keys(result.checks).length, 4);
  assert.ok(result.ok, JSON.stringify(result));
});
