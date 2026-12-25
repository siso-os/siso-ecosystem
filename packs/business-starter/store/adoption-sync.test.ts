// Adoption counts come from house lockfiles: distinct houses per block, against the real catalog.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeCatalogAdoption, DEFAULT_GRAFT_TO_BLOCK, extractAdoptedBlocksFromGraftLock, extractAdoptedBlocksFromModulesV2,
} from './adoption-sync.ts';
import { loadCatalog, resolveCatalogPath, validateCatalog } from './store.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const catalog = loadCatalog(resolveCatalogPath(ROOT) ?? '');
const lock = (...names: string[]): unknown => ({ schema: 'upstream.graft-lock/1', modules: Object.fromEntries(names.map((n) => [n, {}])) });
const modules = (...pins: string[]): unknown => ({ schema: 'siso.modules/2', modules: pins.map((block) => ({ id: 'm', block })) });

test('extractors map graft modules and pinned blocks, ignoring what is not a store block', () => {
  assert.deepEqual(extractAdoptedBlocksFromGraftLock(lock('business-core', 'do-once', 'vaccines', 'constructor')), ['ledger', 'outbox-events']);
  assert.deepEqual(extractAdoptedBlocksFromModulesV2(modules('crm@0.1.0', 'crm@0.2.0', 'ledger@0.1.0')), ['crm', 'ledger']);
  assert.deepEqual(extractAdoptedBlocksFromModulesV2([{ block: 'booking@0.1.0' }, { id: 'screens-only' }]), ['booking']);
  assert.deepEqual(extractAdoptedBlocksFromGraftLock(undefined), []);
  assert.deepEqual(extractAdoptedBlocksFromModulesV2(undefined), []);
  for (const block of Object.values(DEFAULT_GRAFT_TO_BLOCK)) assert.ok(catalog.blocks.some((b) => b.id === block), block);
});

test('a lockfile in the wrong shape throws instead of counting zero', () => {
  assert.throws(() => extractAdoptedBlocksFromGraftLock({ modules: {} }), /graft-lock/);
  assert.throws(() => extractAdoptedBlocksFromModulesV2({ schema: 'siso.modules/1', modules: [] }), /modules\/2/);
  assert.throws(() => computeCatalogAdoption(catalog, [{ houseId: ' ' }]), /houseId/);
});

test('counts distinct houses across both lockfile kinds, deduping one house seen twice', () => {
  const { catalog: counted, summary } = computeCatalogAdoption(catalog, [
    { houseId: 'house-a', graftLock: lock('approvals', 'business-core'), modulesV2: modules('ledger@0.1.0', 'crm@0.1.0') },
    { houseId: 'house-a', graftLock: lock('approvals') },
    { houseId: 'house-b', modulesV2: modules('approvals@1.0.0', 'not-in-catalog@1.0.0') },
    { houseId: 'house-c', graftLock: lock('do-once') },
    { houseId: 'house-d' },
  ]);
  const count = (id: string): number | undefined => counted.blocks.find((b) => b.id === id)?.adoptedHousesCount;
  assert.deepEqual([count('approvals'), count('ledger'), count('crm'), count('outbox-events'), count('booking')], [2, 1, 1, 1, 0]);
  assert.equal(summary.houses, 4);
  assert.deepEqual(summary.adopters['approvals'], ['house-a', 'house-b']);
  assert.deepEqual(summary.unknownBlocks, ['not-in-catalog']);
  assert.equal(counted.blocks.length, 25);
  assert.deepEqual(validateCatalog(counted), []);
});

test('hand-written counts are overwritten by what the lockfiles show', () => {
  const guessed = { ...catalog, blocks: catalog.blocks.map((b) => ({ ...b, adoptedHousesCount: 7 })) };
  const { catalog: counted } = computeCatalogAdoption(guessed, []);
  assert.ok(counted.blocks.every((b) => b.adoptedHousesCount === 0));
});
