// Planted-fault acceptance tests for WP-A Static Seam X-Ray (synthetic fixtures only: orders, invoices, ledger, worker_a, example.invalid).
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from '../oss-leak-scan.ts';
import { checkEntrypointReachability } from './entrypoint-reachability.ts';
import { checkEventQueueCoverage } from './event-queue-coverage.ts';
import { auditNeatnessDiff, auditNeatnessFiles } from './neatness-gate-audit.ts';
import { applyScoreCaps } from './score-caps.ts';
import { checkSqlWriterCoverage, parseSqlSchema } from './sql-writer-coverage.ts';

const tree = (files: Readonly<Record<string, string>>): ReadonlyMap<string, string> => new Map(Object.entries(files));
const codes = (findings: readonly { readonly code: string }[]): string[] => findings.map((f) => f.code).toSorted();

describe('sql-writer-coverage', () => {
  it('catches phantom table as P0 blocking and caps score at 59 / F / BLOCKED even when other categories = 100', () => {
    const repo = tree({
      'db/migrations/0001_init.sql': 'CREATE TABLE orders (id bigserial PRIMARY KEY, customer_ref text NOT NULL, total_cents integer NOT NULL DEFAULT 0); CREATE TABLE ledger (id bigserial PRIMARY KEY, order_id bigint NOT NULL, amount_cents integer NOT NULL);',
      'src/orders.ts': `export const a = 'INSERT INTO orders (customer_ref, total_cents) VALUES ($1, $2)'; export const b = 'SELECT id, order_id, amount_cents FROM ledger'; export const c = 'SELECT id, customer_ref FROM orders';`,
    });
    const report = checkSqlWriterCoverage(repo, { migrationGlobs: ['db/migrations/**/*.sql'] });
    assert.equal(report.ok, false);
    assert.equal(report.status, 'BLOCKED');
    const phantom = report.findings.find((f) => f.code === 'phantom-table');
    assert.equal(phantom?.subject, 'ledger');
    assert.equal(phantom?.level, 'P0');
    assert.equal(phantom?.blocking, true);
    const scored = applyScoreCaps({ categories: { architecture: 100, tests: 100, security: 100, style: 100, reality: 100 }, reports: [report], scope: { entrypoints: 1, migrations: 1 } });
    assert.equal(scored.status, 'BLOCKED');
    assert.equal(scored.ok, false);
    assert.equal(scored.rawScore, 100);
    assert.equal(scored.score, 59);
    assert.equal(scored.grade, 'F');
    assert.ok(scored.appliedCaps.some((c) => c.code === 'cap.p0-blocking'));
  });

  it('passes green when ledger is written by a SQL function called from prod code', () => {
    const repo = tree({
      'db/migrations/0001_init.sql': `CREATE TABLE orders (id bigserial PRIMARY KEY, customer_ref text NOT NULL); CREATE TABLE ledger (id bigserial PRIMARY KEY, order_id bigint NOT NULL, amount_cents integer NOT NULL);
        CREATE OR REPLACE FUNCTION record_order_ledger(p_order_id bigint, p_amount integer) RETURNS void LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ledger (order_id, amount_cents) VALUES (p_order_id, p_amount); END; $$;`,
      'src/orders.ts': `export const w = 'INSERT INTO orders (customer_ref) VALUES ($1)'; export const fn = 'SELECT record_order_ledger($1, $2)'; export const rl = 'SELECT id, order_id FROM ledger'; export const ro = 'SELECT id FROM orders';`,
    });
    const report = checkSqlWriterCoverage(repo, { migrationGlobs: ['db/migrations/**/*.sql'] });
    assert.equal(report.ok, true);
    assert.equal(report.status, 'PASS');
    assert.deepEqual(report.findings, []);
    assert.equal(report.stats['reachableFunctions'], 1);
  });

  it('credits trigger-wired SQL writer function and flags uncalled writer function', () => {
    const trigRepo = tree({
      'db/migrations/0001_init.sql': `CREATE TABLE orders (id bigserial PRIMARY KEY, customer_ref text NOT NULL); CREATE TABLE ledger (id bigserial PRIMARY KEY, order_id bigint NOT NULL);
        CREATE FUNCTION mirror_order() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ledger (order_id) VALUES (NEW.id); RETURN NEW; END; $$;
        CREATE TRIGGER trg_orders AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION mirror_order();`,
      'src/orders.ts': `export const w = 'INSERT INTO orders (customer_ref) VALUES ($1)'; export const r1 = 'SELECT id FROM orders'; export const r2 = 'SELECT id FROM ledger';`,
    });
    assert.equal(checkSqlWriterCoverage(trigRepo, { migrationGlobs: ['db/migrations/**/*.sql'] }).status, 'PASS');

    const uncalledRepo = tree({
      'db/migrations/0001_init.sql': `CREATE TABLE invoices (id bigserial PRIMARY KEY, total_cents integer NOT NULL);
        CREATE FUNCTION backfill_invoices() RETURNS void LANGUAGE plpgsql AS $$ BEGIN INSERT INTO invoices (total_cents) VALUES (100); END; $$;`,
      'src/invoices.ts': `export const r = 'SELECT id, total_cents FROM invoices';`,
    });
    const uncalled = checkSqlWriterCoverage(uncalledRepo, { migrationGlobs: ['db/migrations/**/*.sql'] });
    assert.equal(uncalled.status, 'BLOCKED');
    assert.deepEqual(codes(uncalled.findings), ['phantom-table', 'writer-function-uncalled']);
  });

  it('catches column-drift (omitted NOT NULL without default & unknown column), seed-only-is-declared, and dead-write', () => {
    const driftRepo = tree({
      'db/migrations/0001_init.sql': `CREATE TABLE invoices (id bigserial PRIMARY KEY, order_id bigint NOT NULL, currency text NOT NULL, status text NOT NULL DEFAULT 'open', memo text);`,
      'src/invoices.ts': `export const bad = 'INSERT INTO invoices (order_id) VALUES ($1)'; export const r = 'SELECT id FROM invoices';`,
    });
    const drift = checkSqlWriterCoverage(driftRepo, { migrationGlobs: ['db/migrations/**/*.sql'] });
    assert.equal(drift.status, 'BLOCKED');
    const cf = drift.findings.find((f) => f.code === 'column-drift');
    assert.equal(cf?.level, 'P0');
    assert.equal(cf?.blocking, true);
    assert.match(cf?.message ?? '', /currency/);

    const mixedRepo = tree({
      'db/migrations/0001_init.sql': `CREATE TABLE orders (id bigserial PRIMARY KEY, customer_ref text NOT NULL); CREATE TABLE invoices (id bigserial PRIMARY KEY, label text NOT NULL); CREATE TABLE ledger (id bigserial PRIMARY KEY, note text NOT NULL); CREATE VIEW orders_view AS SELECT id FROM orders;`,
      'db/seeds/seed.sql': `INSERT INTO invoices (label) VALUES ('seed');`,
      'src/app.ts': `export const u = 'UPDATE orders SET missing_col = $1 WHERE id = $2'; export const v = 'SELECT id FROM orders_view'; export const i = 'SELECT label FROM invoices'; export const l = 'INSERT INTO ledger (note) VALUES ($1)';`,
    });
    assert.deepEqual(codes(checkSqlWriterCoverage(mixedRepo, { migrationGlobs: ['db/migrations/**/*.sql'], seedGlobs: ['db/seeds/**/*.sql'] }).findings), ['column-drift', 'dead-write', 'seed-only-is-declared']);
    assert.deepEqual(codes(checkSqlWriterCoverage(mixedRepo, { migrationGlobs: ['db/migrations/**/*.sql'], seedGlobs: ['db/seeds/**/*.sql'], seedOnlyTables: ['invoices'], writeOnlyTables: ['ledger'] }).findings), ['column-drift']);
    assert.equal(parseSqlSchema([{ path: 'db/migrations/0001.sql', content: 'CREATE TABLE orders (id bigserial PRIMARY KEY); ALTER TABLE orders ADD COLUMN currency text NOT NULL;' }]).tables.get('orders')?.columns.get('currency')?.requiredOnInsert, true);
  });

  it('returns INCONCLUSIVE when zero migrations match', () => {
    const report = checkSqlWriterCoverage(tree({ 'src/orders.ts': 'export const q = "SELECT 1 FROM orders";' }), { migrationGlobs: [] });
    assert.equal(report.ok, false);
    assert.equal(report.status, 'INCONCLUSIVE');
  });
});

describe('entrypoint-reachability', () => {
  it('catches unplugged exported prod file and missing declared entrypoint; wires ExecStart and stringRefs', () => {
    const unplugged = checkEntrypointReachability(tree({
      'src/main.ts': `import { handleOrder } from './orders.ts';\nexport const run = () => handleOrder();\n`,
      'src/orders.ts': `export function handleOrder() { return 'ok'; }\n`,
      'src/invoices.ts': `export function generateInvoice() { return 'unplugged'; }\n`,
    }), { entrypoints: ['src/main.ts'], prodGlobs: ['src/**/*.ts'] });
    assert.equal(unplugged.status, 'BLOCKED');
    const f = unplugged.findings.find((x) => x.code === 'unplugged-prod-file');
    assert.equal(f?.subject, 'src/invoices.ts');
    assert.equal(f?.level, 'P0');
    assert.equal(f?.blocking, true);

    const missing = checkEntrypointReachability(tree({ 'src/orders.ts': 'export const x = 1;' }), { entrypoints: ['src/missing_main.ts'] });
    assert.equal(missing.status, 'BLOCKED');
    assert.ok(missing.findings.some((x) => x.code === 'declared-entrypoint-missing'));

    const wired = checkEntrypointReachability(tree({
      'src/main.ts': `export const boot = () => 'src/invoices.ts';\n`,
      'src/invoices.ts': `export const url = 'https://example.invalid/invoices';\n`,
      'src/worker_a.ts': `export const start = () => 'worker_a';\n`,
      'deploy/worker_a.service': `[Service]\nExecStart=/usr/bin/node /opt/app/src/worker_a.js\n`,
    }), { entrypoints: ['src/main.ts'], prodGlobs: ['src/**/*.ts'], execStartScanGlobs: ['deploy/**/*.service'] });
    assert.equal(wired.ok, true);
    assert.equal(wired.status, 'PASS');

    const empty = checkEntrypointReachability(tree({ 'src/orders.ts': 'export const orders = 1;' }), { entrypoints: [] });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 'INCONCLUSIVE');
  });
});

describe('event-queue-coverage', () => {
  it('catches orphan event literals, dropped legacy producer, and worker never started', () => {
    const current = tree({
      'src/orders.ts': `emit('order.created'); emit('ledger.unhandled');`,
      'src/invoices.ts': `subscribe('order.created'); subscribe('invoice.ghost');`,
      'src/worker_a.ts': `export function startAlphaWorker() { return 'worker_a'; }`,
    });
    const legacy = tree({ 'legacy/orders.ts': `emit('order.created'); emit('invoice.legacy_dispatched');` });
    const report = checkEventQueueCoverage(current, { legacyTree: legacy });
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(codes(report.findings), ['legacy-producer-dropped', 'orphan-consumer', 'orphan-producer', 'worker-never-started']);
    assert.equal(report.findings.find((f) => f.code === 'legacy-producer-dropped')?.blocking, true);
    assert.equal(report.findings.find((f) => f.code === 'worker-never-started')?.blocking, true);

    const green = checkEventQueueCoverage(tree({
      'src/main.ts': `import { startAlphaWorker } from './worker_a.ts'; startAlphaWorker();`,
      'src/orders.ts': `emit('order.created');`,
      'src/worker_a.ts': `export function startAlphaWorker() { subscribe('order.created'); }`,
    }), { legacyTree: tree({ 'legacy/orders.ts': `emit('order.created');` }) });
    assert.equal(green.ok, true);
    assert.equal(green.status, 'PASS');
  });
});

describe('neatness-gate-audit', () => {
  it('fires seam9.cap-ratchet on cap raise in same diff as added code and allows tightening', () => {
    const diff = [
      'diff --git a/gates/rules.json b/gates/rules.json', '--- a/gates/rules.json', '+++ b/gates/rules.json',
      '-  "maxLegacyViolations": 4', '+  "maxLegacyViolations": 7',
      'diff --git a/src/orders.ts b/src/orders.ts', '--- a/src/orders.ts', '+++ b/src/orders.ts',
      '+export const newHandler = (x: string) => x.trim();',
    ].join('\n');
    const ratchet = auditNeatnessDiff(diff);
    assert.equal(ratchet.status, 'BLOCKED');
    assert.equal(ratchet.findings.find((f) => f.code === 'seam9.cap-ratchet')?.blocking, true);

    const tightened = auditNeatnessDiff([
      'diff --git a/gates/rules.json b/gates/rules.json', '--- a/gates/rules.json', '+++ b/gates/rules.json',
      '-  "maxLegacyViolations": 8', '+  "maxLegacyViolations": 5', '-  "minCoverage": 70', '+  "minCoverage": 85',
    ].join('\n'));
    assert.equal(tightened.ok, true);

    const viaTrees = auditNeatnessFiles(
      tree({ 'gates/policy.json': '{"maxWarnings": 2}', 'src/ledger.ts': 'export const a = 1;\n' }),
      tree({ 'gates/policy.json': '{"maxWarnings": 6}', 'src/ledger.ts': 'export const a = 1;\nexport const b = 2;\n' }),
    );
    assert.equal(viaTrees.status, 'BLOCKED');
    assert.ok(viaTrees.findings.some((f) => f.code === 'seam9.cap-ratchet'));
  });
});

describe('score-caps & oss hygiene', () => {
  it('returns INCONCLUSIVE on zero scope, caps P1 at 79/C, reality < 50 at 69/D, and passes clean OSS scan', () => {
    const zero = applyScoreCaps({ categories: { architecture: 100, tests: 100, reality: 100 }, reports: [], scope: { entrypoints: 0, migrations: 0 } });
    assert.equal(zero.ok, false);
    assert.equal(zero.status, 'INCONCLUSIVE');
    assert.equal(zero.grade, 'INCONCLUSIVE');

    const p1 = applyScoreCaps({ categories: { architecture: 100, tests: 100, reality: 95 }, reports: [checkEventQueueCoverage(tree({ 'src/orders.ts': `emit('order.orphaned');` }))], scope: { entrypoints: 1, migrations: 1 } });
    assert.equal(p1.score, 79);
    assert.equal(p1.grade, 'C');
    assert.equal(p1.ok, false);

    const clean = checkEntrypointReachability(tree({ 'src/main.ts': 'export const main = 1;' }), { entrypoints: ['src/main.ts'], prodGlobs: ['src/**/*.ts'] });
    const lowReality = applyScoreCaps({ categories: { architecture: 100, tests: 100, reality: 42 }, reports: [clean], scope: { entrypoints: 1, migrations: 1 } });
    assert.equal(lowReality.score, 69);
    assert.equal(lowReality.grade, 'D');

    const pass = applyScoreCaps({ categories: { architecture: 100, tests: 96, reality: 98 }, reports: [clean], scope: { entrypoints: 1, migrations: 1 } });
    assert.equal(pass.ok, true);
    assert.equal(pass.grade, 'A');

    const leak = scanDirectory(dirname(fileURLToPath(import.meta.url)));
    assert.equal(leak.ok, true, JSON.stringify(leak.findings, null, 2));
  });
});
