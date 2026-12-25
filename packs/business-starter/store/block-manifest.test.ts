// Real-catalog + planted-fault tests for `siso.block-manifest/1`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromStoreBlock, validateBlockManifest, validateManifestGraph } from './block-manifest.ts';
import type { BlockManifest } from './block-manifest.ts';
import { loadCatalog, resolveCatalogPath } from './store.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const catalog = loadCatalog(resolveCatalogPath(ROOT) ?? '');
const real = catalog.blocks.map((b) => fromStoreBlock(b));
const codes = (findings: readonly { code: string }[]): string[] => findings.map((f) => f.code);

function manifest(id: string, over: Partial<BlockManifest> = {}): BlockManifest {
  return {
    schema: 'siso.block-manifest/1', id, version: '1.0.0', layer: 'L2', tier: 'native', provenance: 'public-clean',
    db: { mode: 'none' }, slots: { requires: [], provides: [`${id}.read`] }, edg: { entities: [], emits: [], consumes: [] },
    capabilities: { [`${id}.read`]: 'Read it.' }, money: { touchesMoney: false, unit: 'integer-minor', floatsAllowed: false },
    agentTools: { mcp: [], defaultLeash: 'asks' }, upstreamOss: null, tests: {}, replaces: [], ...over,
  };
}
const needs = (id: string, layer: BlockManifest['layer'], slot: string): BlockManifest =>
  manifest(id, { layer, slots: { requires: [slot], provides: [`${id}.read`] } });

test('all 25 real store blocks convert to valid manifests and form a clean public graph', () => {
  assert.equal(real.length, 25);
  for (const m of real) assert.deepEqual(validateBlockManifest(JSON.parse(JSON.stringify(m))), [], m.id);
  assert.deepEqual(validateManifestGraph(real, { audience: 'public' }), []);
});

test('money, licence, database, capability, approval and unknown-field faults each fail', () => {
  const fails = (raw: unknown, code: string): void => assert.ok(codes(validateBlockManifest(raw)).includes(code), code);
  const oss = { repo: 'example/tool', license: 'AGPL-3.0', licenseVerdict: 'copyleft-service' } as const;
  const base = manifest('demo');
  fails({ ...base, money: { ...base.money, floatsAllowed: true } }, 'FLOAT_MONEY_BANNED');
  fails({ ...base, tier: 'adapter', upstreamOss: oss }, 'COPYLEFT_NOT_ISOLATED');
  fails({ ...base, tier: 'adapter', upstreamOss: { ...oss, licenseVerdict: 'permissive' } }, 'COPYLEFT_MISLABELLED');
  fails({ ...base, tier: 'adapter' }, 'ADAPTER_MISSING_OSS');
  fails({ ...base, db: { mode: 'both', pgMigrations: 'db/pg' } }, 'DB_MODE_MISMATCH');
  fails({ ...base, db: { mode: 'none', sqliteMigrations: 'db/sqlite' } }, 'DB_MODE_MISMATCH');
  fails({ ...base, db: { mode: 'pg', pgMigrations: '../outside' } }, 'BAD_PATH');
  fails({ ...base, capabilities: { 'Not Valid': 'x' } }, 'BAD_CAPABILITY');
  fails(manifest('approvals'), 'SELF_APPROVAL_ALLOWED');
  fails({ ...base, version: 'one' }, 'BAD_VERSION');
  fails({ ...base, layer: 'L9' }, 'BAD_LAYER');
  fails({ ...base, tier: 'adaptor' }, 'BAD_TIER');
  fails({ ...base, provenence: 'public-clean' }, 'UNKNOWN_FIELD');
  fails(null, 'INVALID_MANIFEST');
});

test('a bad store block stays bad after conversion', () => {
  const block = catalog.blocks.find((b) => b.id === 'ledger');
  assert.ok(block);
  const bad = fromStoreBlock({ ...block, moneyContract: { ...block.moneyContract, floatsAllowed: true } });
  assert.deepEqual(codes(validateBlockManifest(bad)), ['FLOAT_MONEY_BANNED']);
});

test('graph walls catch upward and sideways layers, cycles, missing and doubled slots', () => {
  const upward = validateManifestGraph([needs('low', 'L2', 'high.read'), manifest('high', { layer: 'L3' })]);
  assert.deepEqual(codes(upward), ['LAYER_VIOLATION']);
  assert.deepEqual(codes(validateManifestGraph([needs('one', 'L2', 'two.read'), manifest('two')])), ['LAYER_VIOLATION']);
  assert.deepEqual(validateManifestGraph([needs('one', 'L0', 'two.read'), manifest('two', { layer: 'L0' })]), []);
  const cycle = validateManifestGraph([needs('one', 'L0', 'two.read'), needs('two', 'L0', 'one.read')]);
  assert.deepEqual(codes(cycle), ['DEPENDENCY_CYCLE']);
  assert.deepEqual(codes(validateManifestGraph([needs('one', 'L2', 'no.such')])), ['UNPROVIDED_SLOT']);
  const doubled = manifest('two', { slots: { requires: [], provides: ['one.read'] } });
  assert.deepEqual(codes(validateManifestGraph([manifest('one'), doubled])), ['DUPLICATE_SLOT_PROVIDER']);
});

test('client-derived and internal blocks never pass a public audience, which is the default', () => {
  for (const provenance of ['client-derived', 'internal-ops'] as const) {
    const set = [manifest('demo', { provenance })];
    assert.deepEqual(codes(validateManifestGraph(set, { audience: 'public' })), ['PRIVATE_IN_PUBLIC']);
    assert.deepEqual(codes(validateManifestGraph(set)), ['PRIVATE_IN_PUBLIC']);
    assert.deepEqual(validateManifestGraph(set, { audience: 'private' }), []);
  }
});

test('the JSON Schema lists exactly the manifest fields', () => {
  const schema = JSON.parse(readFileSync(join(ROOT, 'corpus', 'store', 'block-manifest.schema.json'), 'utf8')) as {
    properties: Record<string, unknown>; required: string[];
  };
  const keys = Object.keys(manifest('demo')).toSorted();
  assert.deepEqual(Object.keys(schema.properties).toSorted(), keys);
  assert.deepEqual(schema.required.toSorted(), keys.filter((k) => k !== 'upstreamOss'));
});
