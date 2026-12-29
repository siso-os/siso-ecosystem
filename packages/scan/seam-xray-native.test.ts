import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../contract/contract.api.ts';
import {
  resolveSeamXrayBinary,
  runSeamXray,
  SEAM_XRAY_SCHEMA,
} from './seam-xray-native.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CRATE_DIR = join(REPO_ROOT, 'crates', 'siso-seam-xray');
const ownTarget = process.env['CARGO_TARGET_DIR'] ? null : mkdtempSync(join(tmpdir(), 'siso-seam-xray-target-'));
after(() => {
  if (ownTarget !== null) rmSync(ownTarget, { recursive: true, force: true });
});

let binaryPath = '';

function writeFixture(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function withTempFixture(files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'siso-seam-xray-test-'));
  try {
    writeFixture(dir, files);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

before(() => {
  // This suite proves the source of this checkout, so a binary from the cache or PATH does not stand in for it.
  const existing = resolveSeamXrayBinary(undefined, { ...process.env, SISO_NATIVE_OFF: '1' });
  if (existing !== null) {
    binaryPath = existing;
    return;
  }
  const cargoBin = join(process.env['HOME'] ?? '', '.cargo', 'bin');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${cargoBin}:${process.env['PATH'] ?? ''}`,
    CARGO_TARGET_DIR: process.env['CARGO_TARGET_DIR'] ?? ownTarget ?? join(tmpdir(), 'siso-seam-xray-target'),
    TZ: 'UTC',
  };
  const build = spawnSync('cargo', ['build', '--locked', '--offline', '--release'], {
    cwd: CRATE_DIR,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(build.status, 0, `cargo build --release failed: ${build.stderr}`);
  const built = resolveSeamXrayBinary(undefined, env);
  assert.notEqual(built, null, 'siso-seam-xray binary should exist after cargo build --release');
  binaryPath = built ?? '';
});

describe('siso-seam-xray native engine', () => {
  it('catches planted phantom table in TS template string and exits 1 with --fail-on-findings', () => {
    withTempFixture(
      {
        'sql/001_init.sql': `
          CREATE TABLE accounts (id UUID PRIMARY KEY, email TEXT NOT NULL);
          ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
        `,
        'src/index.ts': `
          import { fetchAccount } from './accounts.ts';
          export const run = fetchAccount;
        `,
        'src/accounts.ts': `
          export async function fetchAccount(db: { query: (sql: string) => Promise<void> }, id: string) {
            await db.query(\`SELECT id, email FROM accounts WHERE id = \${id}\`);
            await db.query(\`SELECT * FROM phantom_ledger WHERE account_id = \${id}\`);
          }
        `,
      },
      (dir) => {
        const res = runSeamXray({
          root: dir,
          sqlDirs: ['sql'],
          codeDirs: ['src'],
          entrypoints: ['src/index.ts'],
          failOnFindings: true,
          bin: binaryPath,
        });
        assert.equal(res.exit, 1);
        assert.equal(res.ok, false);
        assert.ok(res.report !== null);
        assert.equal(res.report.schema, SEAM_XRAY_SCHEMA);
        assert.equal(res.report.findings.phantom_tables.length, 1);
        assert.equal(res.report.findings.phantom_tables[0]?.table, 'phantom_ledger');
        assert.equal(res.report.findings.phantom_tables[0]?.file, 'src/accounts.ts');
        assert.equal(res.report.catalog.tables[0]?.rls_enabled, true);
      },
    );
  });

  it('catches planted DELETE FROM protected_sessions unless allowlisted or waived with reason', () => {
    withTempFixture(
      {
        'sql/001_sessions.sql': `
          CREATE TABLE protected_sessions (id UUID PRIMARY KEY, token_hash TEXT NOT NULL);
        `,
        'src/index.ts': `
          import { revoke } from './auth/session-store.ts';
          import { rogueWipe } from './rogue.ts';
          import { maintenance } from './maintenance.ts';
          export const handlers = [revoke, rogueWipe, maintenance];
        `,
        'src/auth/session-store.ts': `
          export async function revoke(db: { query: (s: string) => Promise<void> }, id: string) {
            await db.query(\`SELECT id FROM protected_sessions WHERE id = \${id}\`);
            await db.query(\`DELETE FROM protected_sessions WHERE id = \${id}\`);
          }
        `,
        'src/rogue.ts': `
          export async function rogueWipe(db: { query: (s: string) => Promise<void> }) {
            await db.query('DELETE FROM protected_sessions');
          }
        `,
        'src/maintenance.ts': `
          export async function maintenance(db: { query: (s: string) => Promise<void> }) {
            // seam-xray: allow protected-table-write scheduled expired token purge
            await db.query('DELETE FROM protected_sessions WHERE expired = true');
          }
        `,
      },
      (dir) => {
        const res = runSeamXray({
          root: dir,
          sqlDirs: ['sql'],
          codeDirs: ['src'],
          entrypoints: ['src/index.ts'],
          protect: ['protected_sessions'],
          allowWriters: { protected_sessions: ['src/auth/session-store.ts'] },
          failOnFindings: true,
          bin: binaryPath,
        });
        assert.equal(res.exit, 1);
        assert.ok(res.report !== null);
        // Only src/rogue.ts should be flagged; session-store.ts is allowlisted and maintenance.ts has inline pragma
        assert.equal(res.report.findings.protected_table_writes.length, 1);
        assert.equal(res.report.findings.protected_table_writes[0]?.file, 'src/rogue.ts');
        assert.equal(res.report.findings.protected_table_writes[0]?.table, 'protected_sessions');
        assert.equal(res.report.findings.protected_table_writes[0]?.operation, 'DELETE');
        assert.equal(res.report.findings.allowed.length, 1);
        assert.equal(res.report.findings.allowed[0]?.file, 'src/maintenance.ts');
      },
    );
  });

  it('produces zero false positives on commented-out SQL (// INSERT INTO fake_table)', () => {
    withTempFixture(
      {
        'sql/001.sql': `
          -- CREATE TABLE comment_only_table (id INT);
          /* CREATE TABLE block_comment_table (id INT); */
          CREATE TABLE items (id UUID PRIMARY KEY, name TEXT);
        `,
        'src/index.ts': `
          // INSERT INTO fake_table (id) VALUES (1)
          /* DELETE FROM protected_sessions; SELECT * FROM ghost_table */
          const pattern = /['"\`]INSERT INTO regex_fake_table/;
          const uiMessage = "Update profile settings and read from disk";
          export async function listItems(db: { query: (s: string) => Promise<void> }) {
            await db.query('SELECT id, name FROM items');
            return [pattern, uiMessage];
          }
        `,
      },
      (dir) => {
        const res = runSeamXray({
          root: dir,
          sqlDirs: ['sql'],
          codeDirs: ['src'],
          entrypoints: ['src/index.ts'],
          failOnFindings: true,
          bin: binaryPath,
        });
        assert.equal(res.exit, 0);
        assert.equal(res.ok, true);
        assert.ok(res.report !== null);
        assert.equal(res.report.findings.phantom_tables.length, 0);
        assert.equal(res.report.findings.orphan_tables.length, 0);
        assert.equal(res.report.findings.unreachable_modules.length, 0);
        assert.equal(res.report.findings.protected_table_writes.length, 0);
        assert.equal(res.report.catalog.tables.length, 1);
        assert.equal(res.report.catalog.tables[0]?.name, 'items');
      },
    );
  });

  it('catches planted unreachable orphan TS module and SQL tables touched only by unreachable code', () => {
    withTempFixture(
      {
        'sql/001.sql': `
          CREATE TABLE orders (id UUID PRIMARY KEY);
          CREATE TABLE abandoned_exports (id UUID PRIMARY KEY);
          CREATE TABLE audit_log (id UUID PRIMARY KEY);
          CREATE OR REPLACE VIEW open_orders AS SELECT id FROM orders;
          CREATE OR REPLACE FUNCTION calc_order_score(oid UUID) RETURNS INT AS $$
          BEGIN
            RETURN 42;
          END;
          $$ LANGUAGE plpgsql;
          CREATE TRIGGER trg_orders_audit AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION calc_order_score(NEW.id);
        `,
        'sql/002_alter.sql': `
          CREATE TABLE legacy_temp (id INT);
          ALTER TABLE legacy_temp RENAME TO renamed_temp;
          DROP TABLE renamed_temp;
        `,
        'src/index.ts': `
          import { createOrder } from './orders.ts';
          export const main = createOrder;
        `,
        'src/orders.ts': `
          export async function createOrder(db: { query: (s: string) => Promise<void> }, id: string) {
            await db.query(\`INSERT INTO orders (id) VALUES (\${id})\`);
            await db.query(\`SELECT id FROM orders WHERE id = \${id}\`);
            await db.query(\`SELECT id, calc_order_score(id) FROM open_orders\`);
            await db.query(\`INSERT INTO audit_log (id) VALUES (\${id})\`);
          }
        `,
        'src/orphan-worker.ts': `
          export async function deadJob(db: { query: (s: string) => Promise<void> }) {
            await db.query('SELECT id FROM abandoned_exports');
          }
        `,
      },
      (dir) => {
        const res = runSeamXray({
          root: dir,
          sqlDirs: ['sql'],
          codeDirs: ['src'],
          entrypoints: ['src/index.ts'],
          failOnFindings: true,
          bin: binaryPath,
        });
        assert.equal(res.exit, 1);
        assert.ok(res.report !== null);
        assert.deepEqual(
          res.report.findings.unreachable_modules.map((m) => m.file),
          ['src/orphan-worker.ts'],
        );
        assert.deepEqual(
          res.report.findings.orphan_tables.map((t) => t.table),
          ['abandoned_exports'],
        );
        assert.deepEqual(
          res.report.findings.write_only_tables.map((t) => t.table),
          ['audit_log'],
        );
        assert.equal(res.report.catalog.views[0]?.name, 'open_orders');
        assert.equal(res.report.catalog.functions[0]?.name, 'calc_order_score');
        assert.equal(res.report.catalog.triggers[0]?.name, 'trg_orders_audit');
        assert.equal(res.report.rpc_calls[0]?.function, 'calc_order_score');
        assert.equal(res.report.stats.tables, 3);
      },
    );
  });

  it('supports --config JSON and returns exit 2 on invalid input', () => {
    withTempFixture(
      {
        'sql/001.sql': 'CREATE TABLE custom_vault (id UUID PRIMARY KEY);',
        'src/index.ts': "export const q = 'SELECT id FROM custom_vault'; export const w = 'INSERT INTO custom_vault (id) VALUES ($1)';",
        'seam.config.json': JSON.stringify({
          sql_dirs: ['sql'],
          code_dirs: ['src'],
          entrypoints: ['src/index.ts'],
          protected_tables: ['custom_vault'],
          allowed_writers: { custom_vault: ['src/index.ts'] },
          use_default_protected: false,
        }),
      },
      (dir) => {
        const clean = runSeamXray({
          root: dir,
          configPath: 'seam.config.json',
          failOnFindings: true,
          bin: binaryPath,
        });
        assert.equal(clean.exit, 0);
        assert.equal(clean.ok, true);
        assert.equal(clean.report?.findings.protected_table_writes.length, 0);

        const bad = runSeamXray({
          root: dir,
          sqlDirs: ['does-not-exist'],
          bin: binaryPath,
        });
        assert.equal(bad.exit, 2);
        assert.equal(bad.ok, false);
        assert.equal(bad.report, null);
        assert.ok((bad.error ?? '').includes('does not exist'));
      },
    );
  });
});

describe('resolveSeamXrayBinary order', () => {
  it('goes override, repo build, hydrated cache, PATH, null, and refuses a cached binary that changed', () => {
    withTempFixture({}, (dir) => {
      const name = `siso-seam-xray-${process.platform}-${process.arch}`, repo = join(dir, 'repo'), home = join(dir, 'home');
      const plant = (path: string): string => {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, '#!/bin/sh\necho "siso-seam-xray 0.1.0"\n');
        chmodSync(path, 0o755);
        return path;
      };
      const pin = (path: string, file: string): void => { writeFileSync(join(path, '..', 'checksums.sha256'), `${sha256(readFileSync(path))}  ${file}\n`); };
      const env: NodeJS.ProcessEnv = { HOME: home, XDG_CACHE_HOME: join(dir, 'xdg'), PATH: `${join(dir, 'path')}:/usr/bin:/bin` };
      const resolved = (over: NodeJS.ProcessEnv = {}, bin?: string) => resolveSeamXrayBinary(bin, { ...env, ...over }, repo);
      assert.equal(resolved(), null, 'nothing anywhere');

      const onPath = plant(join(dir, 'path', 'siso-seam-xray'));
      pin(onPath, 'siso-seam-xray');
      assert.equal(resolved(), onPath);
      const inHome = plant(join(home, '.cache/siso-ecosystem/bin', name));
      pin(inHome, name);
      assert.equal(resolved(), inHome, 'the home cache, though XDG_CACHE_HOME names an empty one');
      const inXdg = plant(join(dir, 'xdg/siso-ecosystem/bin', name));
      pin(inXdg, name);
      assert.equal(resolved(), inXdg);
      assert.equal(resolved({ SISO_NATIVE_OFF: '1' }), null);
      assert.equal(resolved({ SISO_SEAM_XRAY_BIN: join(dir, 'gone') }), inXdg, 'a named binary that is missing is passed over');

      appendFileSync(inXdg, '# one byte more\n');
      assert.throws(() => resolved(), /SHA-256 mismatch/);

      const built = plant(join(repo, 'crates/siso-seam-xray/target/release/siso-seam-xray'));
      assert.equal(resolved(), built, 'a build of this checkout comes before the cache');
      const named = plant(join(dir, 'named'));
      assert.equal(resolved({ SISO_SEAM_XRAY_BIN: named }), named);
      assert.equal(resolved({ SISO_SEAM_XRAY_BIN: named }, onPath), onPath);
    });
  });
});
