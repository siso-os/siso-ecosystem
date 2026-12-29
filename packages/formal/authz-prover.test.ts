// SPDX-License-Identifier: MIT
// Unit, planted-escalation, SQL parser, symbolic RLS, and CLI contract tests for authz-prover.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as formalIndex from './index.ts';
import {
  AUTHZ_MODEL_SCHEMA,
  AUTHZ_PROOF_SCHEMA,
  parsePostgresSql,
  proveAuthzModel,
  proveFromInputs,
  provePostgresSql,
} from './authz-prover.ts';
import type { AuthzModel, AuthzProofReceipt } from './authz-prover.ts';
import { main as authzCliMain, parseAuthzArgs, renderAuthzReceiptText, verdictToExitCode } from './bin/siso-authz-prove.ts';
import { main as formalCliMain } from './bin/siso-formal.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTHZ_CLI = join(ROOT, 'packages', 'formal', 'bin', 'siso-authz-prove.ts');
const FORMAL_CLI = join(ROOT, 'packages', 'formal', 'bin', 'siso-formal.ts');

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CLEAN_SQL = `
CREATE TABLE public.invoices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  amount numeric NOT NULL,
  iban text NOT NULL
);

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoices FORCE ROW LEVEL SECURITY;

CREATE POLICY invoices_tenant_isolation ON public.invoices
  AS PERMISSIVE
  FOR ALL
  TO authenticated
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE OR REPLACE FUNCTION public.get_invoice_total()
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant_id uuid;
BEGIN
  v_tenant_id := NULLIF(current_setting('app.tenant_id', true), '')::uuid;
  RETURN (SELECT coalesce(sum(amount), 0) FROM public.invoices WHERE tenant_id = v_tenant_id);
END;
$$;
`;

function makeCleanModel(): AuthzModel {
  return {
    schema: AUTHZ_MODEL_SCHEMA,
    tenants: ['tenant_a', 'tenant_b'],
    roles: [
      { name: 'viewer', capabilities: ['invoices:read'] },
      { name: 'payout_requester', capabilities: ['invoices:read', 'payout:initiate'] },
      { name: 'payout_approver', capabilities: ['invoices:read', 'payout:approve'] },
      { name: 'admin', capabilities: ['admin', 'policy:write'] },
    ],
    principals: [
      { id: 'alice', tenant: 'tenant_a', roles: ['payout_requester'] },
      { id: 'bob', tenant: 'tenant_a', roles: ['payout_approver'] },
      { id: 'carol', tenant: 'tenant_b', roles: ['viewer'] },
    ],
    abacRules: [
      {
        id: 'read-own-tenant-invoices',
        effect: 'allow',
        roles: ['viewer', 'payout_requester', 'payout_approver'],
        actions: ['select'],
        resource: 'invoices',
        tenantScoped: true,
        condition: 'principal.tenant === resource.tenant',
      },
    ],
    separationOfDuties: [
      { id: 'payout-dual-control', action: 'payout:release', initiateCapability: 'payout:initiate', approveCapability: 'payout:approve' },
    ],
  };
}

test('1. clean multi-tenant SQL + RBAC + ABAC + SoD model is PROVED with deterministic SHA-256 receipt', () => {
  const parsed = parsePostgresSql(CLEAN_SQL, '001_clean.sql');
  const model: AuthzModel = { ...makeCleanModel(), tables: parsed.tables, functions: parsed.functions };

  const r1 = proveAuthzModel(model, { strict: true });
  const r2 = proveAuthzModel(model, { strict: true });

  assert.equal(r1.schema, AUTHZ_PROOF_SCHEMA);
  assert.equal(r1.verdict, 'PROVED');
  assert.equal(r1.counterexamples.length, 0);
  assert.equal(r1.stats.invariantsPassed, 5);
  assert.equal(r1.stats.invariantsFailed, 0);
  assert.equal(r1.stats.tablesAnalyzed, 1);
  assert.equal(r1.stats.functionsAnalyzed, 1);
  assert.match(r1.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(r1.digest, r2.digest);
});

test('2. planted USING (true) cross-tenant leak is REFUTED with exact concrete witness', () => {
  const leakySql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
    CREATE POLICY open_read ON invoices FOR SELECT USING (true);
  `;
  const receipt = provePostgresSql(leakySql, 'leaky.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const crossInv = receipt.invariants.find((i) => i.id === 'cross-tenant-isolation');
  assert.equal(crossInv?.status, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.invariant === 'cross-tenant-isolation' && c.table === 'invoices');
  assert.ok(witness !== undefined);
  assert.equal(witness.policy, 'open_read');
  assert.equal(witness.action, 'SELECT');
  assert.equal(witness.tenant, 'tenant_a');
  assert.equal(witness.targetTenant, 'tenant_b');
  assert.equal(witness.expression, 'true');
});

test('3. planted OR tautology / public-flag bypass in USING clause is REFUTED', () => {
  const sql = `
    CREATE TABLE documents (id uuid PRIMARY KEY, tenant_id text NOT NULL, is_public boolean NOT NULL);
    ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
    ALTER TABLE documents FORCE ROW LEVEL SECURITY;
    CREATE POLICY docs_or_leak ON documents FOR SELECT
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '') OR is_public = true);
  `;
  const receipt = provePostgresSql(sql, 'or_leak.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const witness = receipt.counterexamples.find((c) => c.invariant === 'cross-tenant-isolation');
  assert.ok(witness !== undefined);
  assert.equal(witness.table, 'documents');
  assert.equal(witness.row?.['is_public'], true);
  assert.equal(witness.row?.['tenant_id'], 'tenant_b');
});

test('4. planted WITH CHECK (true) on UPDATE/INSERT permits cross-tenant write and is REFUTED', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY invoices_update ON invoices FOR UPDATE
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
      WITH CHECK (true);
  `;
  const receipt = provePostgresSql(sql, 'with_check_leak.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const witness = receipt.counterexamples.find((c) => c.invariant === 'cross-tenant-isolation' && c.clause === 'WITH CHECK');
  assert.ok(witness !== undefined);
  assert.equal(witness.action, 'UPDATE');
  assert.equal(witness.expression, 'true');
});

test('5. planted COALESCE(current_setting(...), empty) NULL-context bypass is REFUTED', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY coalesce_bug ON invoices FOR ALL
      USING (COALESCE(current_setting('app.tenant_id', true), '') = tenant_id)
      WITH CHECK (COALESCE(current_setting('app.tenant_id', true), '') = tenant_id);
  `;
  const receipt = provePostgresSql(sql, 'coalesce.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const missingInv = receipt.invariants.find((i) => i.id === 'fail-closed-missing-context');
  assert.equal(missingInv?.status, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.invariant === 'fail-closed-missing-context');
  assert.ok(witness !== undefined);
  assert.equal(witness.policy, 'coalesce_bug');
  assert.equal(witness.sessionContext?.['app.tenant_id'], null);
  assert.equal(witness.row?.['tenant_id'], '');
});

test('6. planted COALESCE fallback to non-empty sentinel literal is REFUTED via AST constant harvesting', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY coalesce_default ON invoices FOR SELECT
      USING (COALESCE(current_setting('app.tenant_id', true), 'fallback_org') = tenant_id);
  `;
  const receipt = provePostgresSql(sql, 'coalesce_literal.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const witness = receipt.counterexamples.find((c) => c.invariant === 'fail-closed-missing-context');
  assert.ok(witness !== undefined);
  assert.equal(witness.sessionContext?.['app.tenant_id'], null);
  assert.equal(witness.row?.['tenant_id'], 'fallback_org');
});

test('7. planted LIKE current_setting(...) || "%" empty-context bypass is REFUTED', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY like_prefix_bug ON invoices FOR SELECT
      USING (tenant_id LIKE current_setting('app.tenant_id', true) || '%');
  `;
  const receipt = provePostgresSql(sql, 'like_bypass.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const witness = receipt.counterexamples.find((c) => c.invariant === 'fail-closed-missing-context');
  assert.ok(witness !== undefined);
  assert.equal(witness.policy, 'like_prefix_bug');
  assert.equal(witness.sessionContext?.['app.tenant_id'], '');
});

test('8. unguarded text equality without NULLIF fails closed on empty session string', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY raw_text_eq ON invoices FOR ALL
      USING (tenant_id = current_setting('app.tenant_id', true));
  `;
  const receipt = provePostgresSql(sql, 'raw_text.sql');
  assert.equal(receipt.verdict, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.invariant === 'fail-closed-missing-context');
  assert.ok(witness !== undefined);
  assert.equal(witness.sessionContext?.['app.tenant_id'], '');
  assert.equal(witness.row?.['tenant_id'], '');
});

test('9. explicit ::uuid cast or explicit non-empty guard passes fail-closed-missing-context', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
    CREATE POLICY uuid_guarded ON invoices FOR ALL
      USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
      WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
  `;
  const receipt = provePostgresSql(sql, 'uuid_cast.sql');
  assert.equal(receipt.verdict, 'PROVED');
});

test('10. planted 3-hop role privilege escalation (member -> editor -> ops -> admin) is REFUTED with minimal path', () => {
  const model: AuthzModel = {
    schema: AUTHZ_MODEL_SCHEMA,
    roles: [
      { name: 'member', capabilities: ['docs:read'], grants: ['editor'] },
      { name: 'editor', capabilities: ['docs:write'], delegatesTo: ['ops'] },
      { name: 'ops', capabilities: ['deploy:staging'], canGrantRoles: ['admin'] },
      { name: 'admin', capabilities: ['admin', 'policy:write'] },
    ],
    principals: [
      { id: 'eve', tenant: 'tenant_a', roles: ['member'] },
    ],
  };
  const receipt = proveAuthzModel(model);
  assert.equal(receipt.verdict, 'REFUTED');

  const escInv = receipt.invariants.find((i) => i.id === 'no-privilege-escalation');
  assert.equal(escInv?.status, 'REFUTED');
  const witness = receipt.counterexamples.find(
    (c) => c.invariant === 'no-privilege-escalation' && c.rolePath?.[0] === 'member',
  );
  assert.ok(witness !== undefined);
  assert.deepEqual(witness.rolePath, ['member', 'editor', 'ops', 'admin']);
  assert.equal(witness.capability, 'admin');
});

test('11. planted self-grant capability reaching billing:payout is REFUTED', () => {
  const model: AuthzModel = {
    schema: AUTHZ_MODEL_SCHEMA,
    roles: [
      { name: 'intern', capabilities: ['docs:read', 'role:grant:treasurer'] },
      { name: 'treasurer', capabilities: ['billing:payout'] },
    ],
  };
  const receipt = proveAuthzModel(model);
  assert.equal(receipt.verdict, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.invariant === 'no-privilege-escalation');
  assert.ok(witness !== undefined);
  assert.deepEqual(witness.rolePath, ['intern', 'treasurer']);
  assert.equal(witness.capability, 'billing:payout');
});

test('12. planted SECURITY DEFINER function missing tenant check is REFUTED', () => {
  const sql = `
    ${CLEAN_SQL}
    CREATE FUNCTION public.dump_all_invoices() RETURNS SETOF public.invoices
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$ SELECT * FROM public.invoices; $$;
  `;
  const receipt = provePostgresSql(sql, 'sec_definer_no_tenant.sql');
  assert.equal(receipt.verdict, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.fn === 'dump_all_invoices');
  assert.ok(witness !== undefined);
  assert.equal(witness.invariant, 'cross-tenant-isolation');
  assert.match(witness.summary, /missing tenant isolation check/);
});

test('13. planted SECURITY DEFINER function missing SET search_path is REFUTED', () => {
  const sql = `
    CREATE FUNCTION public.fetch_tenant_rows() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
    BEGIN
      PERFORM 1 FROM invoices WHERE tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid;
    END;
    $$;
  `;
  const receipt = provePostgresSql(sql, 'sec_definer_no_sp.sql');
  assert.equal(receipt.verdict, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.fn === 'fetch_tenant_rows');
  assert.ok(witness !== undefined);
  assert.match(witness.summary, /missing SET search_path/);
});

test('14. planted missing FORCE ROW LEVEL SECURITY on invoices and staff_payroll is REFUTED', () => {
  const sql = `
    CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, amount numeric);
    ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
    CREATE POLICY inv_p ON invoices FOR ALL
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

    CREATE TABLE staff_payroll (id uuid PRIMARY KEY, org_id uuid NOT NULL, salary numeric, iban text);
    ALTER TABLE staff_payroll ENABLE ROW LEVEL SECURITY;
    CREATE POLICY pay_p ON staff_payroll FOR ALL
      USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  `;
  const receipt = provePostgresSql(sql, 'missing_force.sql');
  assert.equal(receipt.verdict, 'REFUTED');

  const rlsInv = receipt.invariants.find((i) => i.id === 'rls-mandatory-on-sensitive-tables');
  assert.equal(rlsInv?.status, 'REFUTED');
  assert.equal(rlsInv?.violationCount, 2);
  const tables = receipt.counterexamples
    .filter((c) => c.invariant === 'rls-mandatory-on-sensitive-tables')
    .map((c) => c.table ?? '')
    .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(tables, ['invoices', 'staff_payroll']);
});

test('15. planted missing ENABLE ROW LEVEL SECURITY on PII table is REFUTED on mandatory RLS and cross-tenant isolation', () => {
  const sql = `
    CREATE TABLE customer_contacts (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, email text, phone text);
  `;
  const receipt = provePostgresSql(sql, 'no_rls.sql');
  assert.equal(receipt.verdict, 'REFUTED');
  assert.equal(receipt.invariants.find((i) => i.id === 'rls-mandatory-on-sensitive-tables')?.status, 'REFUTED');
  assert.equal(receipt.invariants.find((i) => i.id === 'cross-tenant-isolation')?.status, 'REFUTED');
});

test('16. planted ABAC rule without tenant scoping is REFUTED on cross-tenant-isolation', () => {
  const model: AuthzModel = {
    schema: AUTHZ_MODEL_SCHEMA,
    tenants: ['acme', 'globex'],
    roles: [{ name: 'support', capabilities: ['tickets:read'] }],
    principals: [{ id: 'agent1', tenant: 'acme', roles: ['support'] }],
    abacRules: [
      { id: 'support-read-any', effect: 'allow', roles: ['support'], actions: ['select'], resource: 'tickets' },
    ],
  };
  const receipt = proveAuthzModel(model);
  assert.equal(receipt.verdict, 'REFUTED');
  const witness = receipt.counterexamples.find((c) => c.invariant === 'cross-tenant-isolation' && c.principal === 'agent1');
  assert.ok(witness !== undefined);
  assert.equal(witness.tenant, 'acme');
  assert.equal(witness.targetTenant, 'globex');
});

test('17. planted self-approval separation-of-duties violations (direct and via delegation) are REFUTED', () => {
  const model: AuthzModel = {
    schema: AUTHZ_MODEL_SCHEMA,
    roles: [
      { name: 'initiator', capabilities: ['payout:initiate'], grants: ['helper_approver'] },
      { name: 'helper_approver', capabilities: ['payout:approve'] },
      { name: 'merge_god', capabilities: ['merge:propose', 'merge:approve'] },
    ],
    principals: [
      { id: 'mallory', tenant: 'tenant_a', roles: ['initiator'] },
    ],
    separationOfDuties: [
      { id: 'payout-sod', action: 'payout:release', initiateCapability: 'payout:initiate', approveCapability: 'payout:approve' },
      { id: 'merge-sod', action: 'merge:main', initiateCapability: 'merge:propose', approveCapability: 'merge:approve' },
    ],
  };
  const receipt = proveAuthzModel(model);
  assert.equal(receipt.verdict, 'REFUTED');
  const sodInv = receipt.invariants.find((i) => i.id === 'separation-of-duties');
  assert.equal(sodInv?.status, 'REFUTED');
  const malloryWitness = receipt.counterexamples.find((c) => c.invariant === 'separation-of-duties' && c.principal === 'mallory');
  assert.ok(malloryWitness !== undefined);
  assert.deepEqual(malloryWitness.rolePath, ['initiator', 'helper_approver']);
  const mergeWitness = receipt.counterexamples.find(
    (c) => c.invariant === 'separation-of-duties' && c.rolePath?.[0] === 'merge_god',
  );
  assert.ok(mergeWitness !== undefined);
});

test('18. malformed SQL and invalid JSON schema fail closed with ERROR verdict', (t) => {
  const badComment = provePostgresSql('CREATE TABLE a (id int); /* never closed', 'bad.sql');
  assert.equal(badComment.verdict, 'ERROR');
  assert.match(badComment.error ?? '', /unterminated block comment/);

  const badParens = provePostgresSql('CREATE TABLE a (id int;', 'bad2.sql');
  assert.equal(badParens.verdict, 'ERROR');
  assert.match(badParens.error ?? '', /unbalanced/);

  const badPolicy = provePostgresSql('CREATE POLICY broken ON invoices FOR SELECT;', 'bad3.sql');
  assert.equal(badPolicy.verdict, 'ERROR');
  assert.match(badPolicy.error ?? '', /neither USING nor WITH CHECK/);

  const dir = makeTempDir(t, 'authz-bad-json-');
  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '{"schema":"wrong/1"}', 'utf8');
  const badModel = proveFromInputs({ modelPath: badJsonPath });
  assert.equal(badModel.verdict, 'ERROR');
  assert.match(badModel.error ?? '', /Invalid model schema/);

  const corruptJsonPath = join(dir, 'corrupt.json');
  writeFileSync(corruptJsonPath, '{not json', 'utf8');
  const corrupt = proveFromInputs({ modelPath: corruptJsonPath });
  assert.equal(corrupt.verdict, 'ERROR');
  assert.match(corrupt.digest, /^sha256:[0-9a-f]{64}$/);
});

test('19. multi-file --sql-dir + --model merge proves cleanly and CLI exits 0 / 1 / 2 with --out and --json', (t) => {
  const dir = makeTempDir(t, 'authz-cli-');
  const sqlDir = join(dir, 'migrations');
  const badSqlDir = join(dir, 'bad-migrations');
  const modelPath = join(dir, 'model.json');
  const outPath = join(dir, 'receipt.json');

  writeFileSync(modelPath, JSON.stringify(makeCleanModel(), null, 2), 'utf8');
  mkdirSync(sqlDir, { recursive: true });
  mkdirSync(badSqlDir, { recursive: true });

  writeFileSync(
    join(sqlDir, '001_tables.sql'),
    'CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, amount numeric NOT NULL);\n',
    'utf8',
  );
  writeFileSync(
    join(sqlDir, '002_rls.sql'),
    [
      'ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE invoices FORCE ROW LEVEL SECURITY;',
      "CREATE POLICY inv_iso ON invoices FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)",
      "  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);",
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(badSqlDir, '001_leaky.sql'),
    'CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id text NOT NULL, amount numeric);\n'
    + 'ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;\n'
    + 'CREATE POLICY p ON invoices FOR ALL USING (true);\n',
    'utf8',
  );

  // Exit 0 (PROVED)
  const passRun = spawnSync(
    process.execPath,
    [AUTHZ_CLI, '--model', modelPath, '--sql-dir', sqlDir, '--json', '--out', outPath, '--strict'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  const passReceipt = JSON.parse(passRun.stdout) as AuthzProofReceipt;
  assert.equal(passReceipt.verdict, 'PROVED');
  const savedReceipt = JSON.parse(readFileSync(outPath, 'utf8')) as AuthzProofReceipt;
  assert.equal(savedReceipt.digest, passReceipt.digest);

  // Exit 1 (REFUTED)
  const failRun = spawnSync(
    process.execPath,
    [AUTHZ_CLI, '--sql-dir', badSqlDir, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(failRun.status, 1);
  const failReceipt = JSON.parse(failRun.stdout) as AuthzProofReceipt;
  assert.equal(failReceipt.verdict, 'REFUTED');
  assert.ok(failReceipt.counterexamples.length >= 2);

  // Exit 2 (ERROR)
  const errRun = spawnSync(
    process.execPath,
    [AUTHZ_CLI, '--sql-dir', join(dir, 'does-not-exist'), '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(errRun.status, 2);
  const errReceipt = JSON.parse(errRun.stdout) as AuthzProofReceipt;
  assert.equal(errReceipt.verdict, 'ERROR');

  // siso-formal authz subcommand dispatch exits 0
  const dispatchRun = spawnSync(
    process.execPath,
    [FORMAL_CLI, 'authz', '--model', modelPath, '--sql-dir', sqlDir, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(dispatchRun.status, 0, dispatchRun.stderr);
  const dispatchReceipt = JSON.parse(dispatchRun.stdout) as AuthzProofReceipt;
  assert.equal(dispatchReceipt.verdict, 'PROVED');
});

test('20. CLI helpers, strict empty model rejection, and formal index barrel exports work cleanly', async () => {
  assert.equal(formalIndex.AUTHZ_MODEL_SCHEMA, AUTHZ_MODEL_SCHEMA);
  assert.equal(formalIndex.AUTHZ_PROOF_SCHEMA, AUTHZ_PROOF_SCHEMA);
  assert.equal(formalIndex.proveAuthzModel, proveAuthzModel);
  assert.equal(formalIndex.provePostgresSql, provePostgresSql);
  assert.equal(formalIndex.parsePostgresSql, parsePostgresSql);

  assert.equal(verdictToExitCode('PROVED'), 0);
  assert.equal(verdictToExitCode('REFUTED'), 1);
  assert.equal(verdictToExitCode('ERROR'), 2);

  const helpParsed = parseAuthzArgs(['--help']);
  assert.ok('usageError' in helpParsed);
  const badFlag = parseAuthzArgs(['--bogus']);
  assert.ok('usageError' in badFlag);
  const missingInputs = parseAuthzArgs(['--json']);
  assert.ok('usageError' in missingInputs);

  const emptyStrict = proveAuthzModel({ schema: AUTHZ_MODEL_SCHEMA }, { strict: true });
  assert.equal(emptyStrict.verdict, 'ERROR');
  assert.match(renderAuthzReceiptText(emptyStrict), /^ERROR siso-authz-prove/);

  const codeFromMain = authzCliMain(['--bogus']);
  assert.equal(codeFromMain, 2);
  const codeFromFormal = await formalCliMain(['authz', '--bogus']);
  assert.equal(codeFromFormal, 2);
});
