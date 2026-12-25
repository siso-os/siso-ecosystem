// Planted-fault + real-catalog tests for the SISO Software Store ("SISO Blocks") engine.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { together } from '../../../test-support/together.ts';
import { hireBlock, loadCatalog, resolveCatalogPath, searchBlocks, validateBlock, validateCatalog, validateRawCatalog } from './store.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('SISO Store validates real starter-25-blocks.json with 0 findings and hires into modules.json', (t) => {
  const catPath = resolveCatalogPath(ROOT);
  assert.ok(catPath, 'sibling siso-corpus/store/starter-25-blocks.json must exist');
  const cat = loadCatalog(catPath);
  assert.equal(cat.blocks.length, 25);
  assert.deepEqual(validateCatalog(cat), []);

  const hits = searchBlocks(cat, 'whatsapp inbox');
  assert.ok(hits.some((b) => b.id === 'support-inbox'));

  const dir = mkdtempSync(join(tmpdir(), 'siso-store-hire-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pin = hireBlock(cat, 'ledger', 'twin', dir);
  assert.equal(pin.block, 'ledger@0.1.0');
  assert.equal(pin.mode, 'twin');
  const written = JSON.parse(readFileSync(join(dir, 'modules.json'), 'utf8')) as { schema: string; modules: Array<{ id: string }> };
  assert.equal(written.schema, 'siso.modules/2');
  assert.equal(written.modules[0]?.id, 'ledger');
  assert.equal(hireBlock(cat, 'ledger').block, 'ledger@0.1.0', 'with nowhere to write, it only says what it would hire');
});

test('blocks hired at the same moment by separate processes are all in modules.json', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-store-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catPath = resolveCatalogPath(ROOT);
  assert.ok(catPath);
  const ids = loadCatalog(catPath).blocks.map((b) => b.id);
  await together([0, 1, 2, 3].map((k) => ids.filter((_, i) => i % 4 === k)), `
const { hireBlock, loadCatalog } = await import(${JSON.stringify(join(import.meta.dirname, 'store.ts'))});
const cat = loadCatalog(${JSON.stringify(catPath)});
await go();
for (const id of process.argv.slice(1)) hireBlock(cat, id, 'twin', ${JSON.stringify(dir)});`);
  const written = JSON.parse(readFileSync(join(dir, 'modules.json'), 'utf8')) as { modules: { id: string }[] };
  assert.deepEqual(written.modules.map((m) => m.id).toSorted(), ids.toSorted());
  assert.deepEqual(readdirSync(dir), ['modules.json']);
});

test('SISO Store PLANTED FAULTS: rejects bad license, float money, PII off client box, premature strangle, and /home paths', () => {
  const base = {
    schema: 'siso.software-store-block/1',
    id: 'bad-block',
    version: '0.1.0',
    name: 'Bad Block',
    summary: 'test',
    tier: 'adapter',
    category: 'crm',
    status: 'net-new',
    residency: { holdsPersonalData: true, placement: 'agency-cloud' },
    upstreamOss: { repo: 'example/n8n', license: 'Sustainable-Use', licenseVerdict: 'rejected-agency-hosting' },
    edgBindings: { entities: [], emits: [], consumes: [] },
    capabilities: ['crm.read'],
    moneyContract: { touchesMoney: true, unit: 'float', floatsAllowed: true, ledgerSync: 'none' },
    exitDrillCompliant: true,
    adoptedHousesCount: 0,
    evidence: [['', 'home', 'dev', 'secret.ts'].join('/')],
  };
  const findings = validateBlock(base);
  const codes = new Set(findings.map((f) => f.code));
  assert.ok(codes.has('LICENSE_REJECTED'));
  assert.ok(codes.has('FLOAT_MONEY_BANNED'));
  assert.ok(codes.has('MISSING_LEDGER_SYNC'));
  assert.ok(codes.has('PII_OFF_CLIENT_BOX'));
  assert.ok(codes.has('ABS_EVIDENCE_PATH'));

  const badStrangle = validateBlock({ ...base, tier: 'strangle', adoptedHousesCount: 1 });
  assert.ok(badStrangle.some((f) => f.code === 'STRANGLE_UNDER_COLLISION'));

  const badNative = validateBlock({ ...base, tier: 'native' });
  assert.ok(badNative.some((f) => f.code === 'NATIVE_WITH_OSS'));

  // Hostile Opus #2 regressions: misspelled tier and missing residency MUST NEVER silently vanish or default holdsPersonalData=false.
  const rawFindings = validateRawCatalog({
    blocks: [
      { ...base, id: 'typo-tier', tier: 'adaptor' },
      {
        schema: 'siso.software-store-block/1', id: 'no-residency', version: '0.1.0', name: 'Payroll',
        summary: 'x', tier: 'native', category: 'payroll', status: 'net-new', upstreamOss: null,
        edgBindings: { entities: [], emits: [], consumes: [] }, capabilities: [],
        moneyContract: { touchesMoney: true, unit: 'integer-minor', floatsAllowed: false, ledgerSync: 'outbox' },
        exitDrillCompliant: true, adoptedHousesCount: 0, evidence: [],
      },
    ],
  });
  assert.ok(rawFindings.some((f) => f.blockId === 'typo-tier' && f.code === 'BAD_TIER'));
  assert.ok(rawFindings.some((f) => f.blockId === 'no-residency' && f.code === 'MISSING_RESIDENCY'));
});
