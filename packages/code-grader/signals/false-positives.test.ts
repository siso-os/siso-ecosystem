// Regression tests for the false positives a real grade of a large monorepo exposed. Each test pairs the data
// that used to match with the real problem the check must still catch, and the scorer test proves that only
// `high`-precision ceilings may lower the score.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';
import { CAP_PLANTS } from '../fixtures/plants-c.ts';
import { cleanFiles, removeRepo, signReceipts, writeRepo } from '../fixtures/repo.ts';
import {
  CAPS, DEFAULT_FRONT_DOORS, collectFacts, factsFrom, isFrontDoor, isRecord, makeFile, scoreFacts, skippedTests, verifyReceiptTrust
} from '../kit/index.ts';
import type { CapDef, Facts, GradeConfig, Signal } from '../kit/index.ts';
import { TOOL_ERROR_CEILING } from '../kit/scorer.ts';
import type { ScoredReport } from '../kit/scorer.ts';
import { SIGNALS } from './index.ts';

const CONFIG: GradeConfig = { exclude: [], liveHosts: [], sliceRoots: ['packages'], sliceBudgetLoc: 12_000, frontDoors: DEFAULT_FRONT_DOORS };

function facts(files: Readonly<Record<string, string>>, config: GradeConfig = CONFIG): Facts {
  return factsFrom('/repo', Object.entries(files).map(([rel, text]) => makeFile(rel, text)), config, null);
}

function linesOf(id: string, f: Facts): number[] {
  const s = SIGNALS.find((x) => x.id === id);
  assert.ok(s !== undefined, id);
  return s.run(f).hits.map((h) => h.line);
}

describe('skipped-test ceiling: real skips only', () => {
  const body = [
    "test.skip('a', () => {});", // 1
    "it.todo('b');", // 2
    "describe.skip('c', () => {});", // 3
    "test('d', { skip: true }, () => {});", // 4
    "it('e', { todo: 'later' }, () => {});", // 5
    "test('f', { skip: false }, () => {});",
    "const baseline = B({ todo: 1 });",
    "assert.equal(sum({ todo: 1 }).ok, false);",
    "assert.deepEqual(counts, { todo: 0, done: 2 });",
    "test('g', () => { assert.deepEqual(r, { todo: 1, skip: 3 }); });",
  ].join('\n');
  const hits = skippedTests(facts({ 'packages/a/test/x.test.ts': body })).map((h) => h.line).toSorted((a, b) => a - b);

  test('test.skip( / it.todo( / describe.skip( and { skip | todo } test options are skipped tests', () => {
    assert.deepEqual(hits, [1, 2, 3, 4, 5]);
  });

  test('{ todo: 1 } / todo: 0 data literals and { skip: false } are not', () => {
    assert.ok(hits.every((l) => l <= 5));
  });

  test('a test file holding only { todo: 1 } data sets no ceiling', () => {
    const r = scoreFacts(facts({ 'packages/a/test/y.test.ts': "test('y', () => { sum({ todo: 1 }); });\n" }), SIGNALS);
    assert.equal(r.caps.find((c) => c.id === 'skipped-test'), undefined);
  });
});

describe('L4.05 capability-not-role: auth roles only', () => {
  const lines = [
    "if (role === 'button') a();", "if (role === 'dialog') a();", "if (role === 'navigation') a();", "if (role === 'tab') a();",
    "if (workerRole === 'primary') a();", "if (node.role === 'leader') a();", "if (n.role !== 'heading') a();",
    "if (user.role === 'admin') a();", // 8
    "if (session.user.role !== 'owner') a();", // 9
    "if (req.user?.role === 'staff') a();", // 10
    "if (memberRole === 'editor') a();", // 11
    "if (role === 'admin') a();", // 12
    "if (actor.roles.includes('manager')) a();", // 13
    "if (jwt.claims.role === 'operator') a();", // 14
  ];
  const hits = linesOf('L4.05', facts({ 'packages/app/http/x.ts': lines.join('\n') }));

  test("ARIA / DOM roles (button, dialog, navigation, tab) and infra roles (workerRole, node.role) are not role branches", () => {
    assert.ok(hits.every((l) => l >= 8), `false positives at ${hits.filter((l) => l < 8).join(',')}`);
  });

  test("user.role === 'admin' and other auth/session/actor/member/jwt role checks are", () => {
    assert.deepEqual(hits, [8, 9, 10, 11, 12, 13, 14]);
  });
});

describe('L3.03 deep imports: *.api.ts is a front door', () => {
  const files = {
    'packages/sample/a.ts': "import { a } from '../contract/contract.api.ts';\nimport { b } from '../contract/internal/secret.ts';\n"
      + 'export const c = (): number => a + b;\n',
    'packages/contract/contract.api.ts': 'export const a = 1;\n',
    'packages/contract/internal/secret.ts': 'export const b = 2;\n',
  };

  test("'../contract/contract.api.ts' is not a deep import; '../contract/internal/secret.ts' is", () => {
    assert.deepEqual(linesOf('L3.03', facts(files)), [2]);
  });

  test('frontDoors is configurable: without *.api.ts both imports are deep', () => {
    assert.deepEqual(linesOf('L3.03', facts(files, { ...CONFIG, frontDoors: ['index.ts'] })), [1, 2]);
  });

  test('isFrontDoor matches basenames: index.ts(x), mod.ts, *.api.ts, never a nested glob', () => {
    assert.deepEqual(DEFAULT_FRONT_DOORS, ['index.ts', 'mod.ts', '*.api.ts']);
    for (const ok of ['packages/x/index.ts', 'packages/x/index.tsx', 'packages/x/mod.ts', 'packages/x/x.api.ts']) assert.ok(isFrontDoor(ok), ok);
    for (const no of ['packages/x/secret.ts', 'packages/x/api.ts', 'packages/x/x.api.ts.bak', 'packages/x/indexes.ts']) assert.ok(!isFrontDoor(no), no);
  });

  test('L4.08 counts a manifest-free contract slice with a *.api.ts front door as the contract package', () => {
    const r = scoreFacts(facts({ ...files, 'packages/app/http/server.ts': "import { createServer } from 'node:http';\ncreateServer();\n" }), SIGNALS);
    assert.equal(r.signals.find((s) => s.id === 'L4.08')?.score, 1);
  });
});

describe('L4.08 zero-dependency contract discovery: slice.json / module.json declare a unit (WH-04)', () => {
  const server = { 'packages/app/http/server.ts': "import { createServer } from 'node:http';\ncreateServer();\n" };
  const score = (files: Readonly<Record<string, string>>): number | undefined =>
    scoreFacts(facts({ ...server, ...files }), SIGNALS).signals.find((s) => s.id === 'L4.08')?.score;

  test('a top-level wire slice declared only by slice.json or module.json is the one contract package', () => {
    assert.equal(score({ 'packages/wire/slice.json': '{ "name": "wire" }\n', 'packages/wire/types.ts': 'export type A = 1;\n' }), 1);
    assert.equal(score({ 'packages/contract/module.json': '{}\n', 'packages/contract/types.ts': 'export type A = 1;\n' }), 1);
  });

  test('planted: a nested slice named wire/contract, even with a manifest or door, is not a package', () => {
    const nested = { 'packages/app/wire/slice.json': '{}\n', 'packages/app/contract/index.ts': 'export type A = 1;\n' };
    assert.equal(score(nested), 0);
    assert.equal(score({ ...nested, 'packages/wire/slice.json': '{}\n' }), 1);
  });

  test('an unrelated manifest name, or a manifest outside a slice root, marks nothing', () => {
    assert.equal(score({ 'packages/wire/config.json': '{}\n', 'packages/wire/types.ts': 'export type A = 1;\n' }), 0);
    assert.equal(score({ 'tools/wire/slice.json': '{}\n' }), 0);
  });
});

function demote(c: CapDef): CapDef {
  return { ...c, advice: { ...c.advice, precision: 'medium' } };
}

describe('precision gates the hard ceilings', () => {
  const f = facts({ 'packages/a/test/z.test.ts': "test.skip('z', () => {});\n" });

  test('every built-in ceiling is high precision and binding', () => {
    assert.ok(CAPS.every((c) => c.advice.precision === 'high'));
    const cap = scoreFacts(f, SIGNALS).caps.find((c) => c.id === 'skipped-test');
    assert.equal(cap?.binding, true);
    assert.equal(cap.precision, 'high');
  });

  test('a medium-precision ceiling is reported as advisory and never lowers the score', () => {
    const plant = CAP_PLANTS['skipped-test'];
    assert.ok(plant !== undefined);
    const root = writeRepo(plant(cleanFiles()));
    try {
      const repo = collectFacts(root);
      const medium = CAPS.map((c) => (c.id === 'skipped-test' ? demote(c) : c));
      assert.equal(scoreFacts(repo, SIGNALS).overall, 74);
      const r = scoreFacts(repo, SIGNALS, medium);
      assert.equal(r.caps.find((c) => c.id === 'skipped-test')?.binding, false);
      assert.ok(r.raw > 74);
      assert.equal(r.overall, r.raw);
    } finally {
      removeRepo(root);
    }
  });

  test('every signal carries a precision; heuristic ones are below high', () => {
    const r = scoreFacts(f, SIGNALS);
    assert.ok(r.signals.every((s) => ['high', 'medium', 'low'].includes(s.precision)));
    assert.equal(r.signals.find((s) => s.id === 'L4.05')?.precision, 'medium');
    assert.equal(r.signals.find((s) => s.id === 'L3.03')?.precision, 'high');
  });
});

describe('L2.09 dynamic RegExp: String.raw literals are not dynamic', () => {
  test('new RegExp(String.raw`...`) and new RegExp([...].join()) pass; new RegExp(userInput) does not', () => {
    const src = 'export const a = new RegExp(String.raw`\\bx\\b`, \'g\');\nexport const b = new RegExp([/x/.source].join(\'|\'));\n'
      + 'export const c = (userInput: string): RegExp => new RegExp(userInput);\n';
    assert.deepEqual(linesOf('L2.09', facts({ 'packages/app/http/rx.ts': src })), [3]);
  });
});

describe('L4.12 for-update-safety: row locks only (WB-18)', () => {
  test('CREATE POLICY ... FOR UPDATE is row-security DDL, not a lock; FOR UPDATE OF t SKIP LOCKED is guarded', () => {
    const src = [
      "export const p1 = `CREATE POLICY tenant_rw ON public.items FOR UPDATE USING (tenant = current_setting('app.tenant'))`;", // 1
      "export const p2 = 'CREATE POLICY \"only owner\" ON items AS RESTRICTIVE FOR UPDATE TO app USING (owner = current_user)';", // 2
      "export const q1 = 'SELECT id FROM jobs WHERE state = $1 FOR UPDATE OF jobs SKIP LOCKED';", // 3
      "export const q2 = 'SELECT id FROM jobs j JOIN runs r ON r.job = j.id FOR UPDATE OF j, r NOWAIT';", // 4
      "export const q3 = 'SELECT id FROM jobs WHERE id = $1 FOR UPDATE';", // 5: the real unguarded lock
    ].join('\n');
    assert.deepEqual(linesOf('L4.12', facts({ 'packages/app/db/q.ts': src })), [5]);
  });
  test('a lock that follows a policy in the same script is still a lock', () => {
    const src = "export const m = `CREATE POLICY p ON t FOR UPDATE USING (true);\nSELECT * FROM t WHERE id = 1 FOR UPDATE;`;\n";
    assert.deepEqual(linesOf('L4.12', facts({ 'packages/app/db/m.ts': src })), [2]);
  });
});

describe('a throwing signal fails the grade closed (planted)', () => {
  const f = facts({ 'packages/a/index.ts': 'export const a = 1;\n' });
  const boom: Signal = {
    id: 'L9.99', key: 'planted-crash', layer: 1, title: 'planted crash', target: '0', fix: 'none', run: () => { throw new Error('planted crash'); },
  };

  test('the error is surfaced on the signal and the report, the overall drops to the ceiling, the fix ranks first', () => {
    const clean = scoreFacts(f, SIGNALS);
    const r: ScoredReport = scoreFacts(f, [...SIGNALS, boom]);
    assert.ok(clean.overall > TOOL_ERROR_CEILING);
    const s = r.signals.find((x) => x.id === 'L9.99');
    assert.equal(s?.applicable, false);
    assert.match(s?.value ?? '', /^TOOL ERROR: signal error \(planted crash\)/);
    assert.deepEqual(r.toolErrors, [{ id: 'L9.99', error: 'planted crash' }]);
    assert.equal(r.overall, TOOL_ERROR_CEILING);
    assert.equal(r.grade, 'F');
    assert.equal(r.counts['toolErrors'], 1);
    assert.equal(r.topFixes[0]?.id, 'tool-error:L9.99');
    assert.equal(r.raw, clean.raw, 'the crashed signal invents no layer score');
  });
  test('a clean run carries no toolErrors key and its overall is untouched', () => {
    const r: ScoredReport = scoreFacts(f, SIGNALS);
    assert.equal('toolErrors' in r, false);
    assert.equal(r.counts['toolErrors'], undefined);
    assert.ok(r.signals.every((x) => !x.value.startsWith('TOOL ERROR')));
  });
});

describe('L3.11 live-host-email-leaks: systemd units, retina assets & git@ are not personal emails', () => {
  test('ignores @blue.service, @2x.png and git@github.com while catching real personal emails', () => {
    const leakAddr = ['jane.doe', 'realcorp.io'].join('@');
    const src = [
      "export const u = 'acme-web@blue.service';",
      "export const img = 'icon@2x.png';",
      "export const repo = 'git@github.com:acme/web.git';",
      `export const leak = '${leakAddr}';`,
    ].join('\n');
    assert.deepEqual(linesOf('L3.11', facts({ 'packages/app/ops/u.ts': src })), [4]);
  });
});

function scoreOf(id: string, f: Facts): number {
  const s = SIGNALS.find((x) => x.id === id);
  assert.ok(s !== undefined, id);
  return s.run(f).score;
}

describe('G2: a mutation receipt earns credit only when signed and bound to its inputs', () => {
  const clean = cleanFiles();
  const receipt = 'receipts/mutation-receipt.json';
  const withReceipt = (text: string): Readonly<Record<string, string>> => ({ ...clean, [receipt]: text });
  const signed = clean[receipt] ?? '';

  test('the signed clean receipt verifies and scores 1', () => {
    assert.match(signed, /"sig":"[A-Za-z0-9+/]{86}=="/);
    assert.equal(scoreOf('L6.01', facts(clean)), 1);
  });

  test('a planted unsigned fake-mutation-receipt.json {"mutationScore": 95} scores 0', () => {
    const files = { 'packages/a/test/x.test.ts': "test('x', () => {});\n", 'receipts/fake-mutation-receipt.json': '{"mutationScore": 95}\n' };
    assert.equal(scoreOf('L6.01', facts(files)), 0);
    const trust = verifyReceiptTrust({
      rel: 'receipts/fake-mutation-receipt.json', name: 'fake-mutation-receipt.json', data: { mutationScore: 95 }
    }, '/repo', () => null);
    assert.deepEqual(trust, { verified: false, why: 'unsigned' });
  });

  test('editing the signed score, stripping the signature or changing an input scores 0', () => {
    assert.equal(scoreOf('L6.01', facts(withReceipt(signed.replace('"mutationScore":95', '"mutationScore":99')))), 0);
    assert.equal(scoreOf('L6.01', facts(withReceipt(signed.replace(/,"sig":"[^"]+"/, '')))), 0);
    const money = 'packages/core/domain/money.ts';
    assert.equal(scoreOf('L6.01', facts({ ...clean, [money]: `${clean[money] ?? ''}\n// edited after signing\n` })), 0);
  });

  test('a receipt signed by a key with no committed anchor scores 0', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const forged = signReceipts(clean, privateKey);
    assert.equal(scoreOf('L6.01', facts({ ...forged, 'receipt-signer.json': clean['receipt-signer.json'] ?? '' })), 0);
  });

  test('inputs that escape the repo or are missing are refused', () => {
    const parsed: unknown = JSON.parse(signed);
    assert.ok(isRecord(parsed));
    const read = (rel: string): string | null => clean[rel] ?? null;
    const r = (data: unknown): ReturnType<typeof verifyReceiptTrust> =>
      verifyReceiptTrust({ rel: receipt, name: 'mutation-receipt.json', data }, '/repo', read);
    assert.equal(r(parsed).verified, true);
    assert.equal(r({ ...parsed, inputs: ['../etc/passwd'] }).why, 'no inputs bound');
    assert.equal(r({ ...parsed, inputs: ['/etc/passwd'] }).why, 'no inputs bound');
    assert.equal(r({ ...parsed, inputs: [] }).why, 'no inputs bound');
    assert.equal(r({ ...parsed, inputs: ['nope.ts'] }).why, 'an input is missing');
    assert.equal(r({ ...parsed, inputsSha256: 'x' }).why, 'no inputsSha256');
    assert.equal(r({ ...parsed, inputsSha256: '0'.repeat(64) }).why, 'stale: inputs changed since signing');
    assert.equal(r('a string').why, 'not an object');
  });
});

describe('G4: string and comment bait earns no credit', () => {
  test('L6.04 real I/O: the words localhost / pg / createServer in strings or comments are not I/O', () => {
    const bait = "const host = 'localhost'; const driver = 'pg'; // createServer( spawn( mkdtemp(\ntest('x', () => { assert.equal(host, 'localhost'); });\n";
    assert.equal(scoreOf('L6.04', facts({ 'packages/a/test/bait.test.ts': bait })), 0);
    const real = "import { createServer } from 'node:http';\ntest('x', () => { createServer().listen(0); });\n";
    assert.equal(scoreOf('L6.04', facts({ 'packages/a/test/real.test.ts': real })), 1);
    assert.equal(scoreOf('L6.04', facts({ 'packages/a/test/db.test.ts': "import pg from 'pg';\ntest('x', () => {});\n" })), 1);
  });

  test('L7.10 CSV formula guard: a "formula" string or comment is not a guard', () => {
    const writer = "export const type = 'text/csv';\n";
    assert.equal(scoreOf('L7.10', facts({ 'packages/a/csv.ts': `${writer}export const note = 'formula'; // guardFormula(cell)\n` })), 0);
    assert.equal(scoreOf('L7.10', facts({ 'packages/a/csv.ts': `${writer}export function guardFormula(c: string): string { return c; }\n` })), 1);
  });

  test('L5.03 property tests: "fast-check" in a string or fc.assert( in a comment is not a property', () => {
    const bait = "const lib = 'fast-check'; // fc.assert(fc.property())\ntest('x', () => { assert.equal(lib.length, 10); });\n";
    assert.equal(scoreOf('L5.03', facts({ 'packages/a/test/bait.test.ts': bait })), 0);
    assert.equal(scoreOf('L5.03', facts({ 'packages/a/test/p.test.ts': "test('x', () => { fc.assert(fc.property(fc.nat(), (n) => n >= 0)); });\n" })), 1);
  });

  test('L6.12 / L6.13 CI checks: YAML # comments do not count', () => {
    const wf = '.github/workflows/ci.yml';
    const yml = (run: string): string => `on: [pull_request]\njobs:\n  t:\n    steps:\n      - run: ${run}\n`;
    assert.equal(scoreOf('L6.12', facts({ [wf]: yml('npm test # TODO: nx affected, --changed') })), 0);
    assert.equal(scoreOf('L6.12', facts({ [wf]: yml('npx nx affected -t test') })), 1);
    const sql = { 'db/migrations/0001_init.sql': 'CREATE TABLE t (id bigint);\n' };
    assert.equal(scoreOf('L6.13', facts({ ...sql, [wf]: yml('npm test # migration duplicate guard someday') })), 0);
    assert.equal(scoreOf('L6.13', facts({ ...sql, [wf]: yml('node ops/check-migration.ts --fail-on duplicate') })), 1);
  });
});

function outcomeOf(id: string, f: Facts): { score: number; value: string } {
  const s = SIGNALS.find((x) => x.id === id);
  assert.ok(s !== undefined, id);
  const o = s.run(f);
  return { score: o.score, value: o.value };
}

describe('G2/G4 edges: each changed condition decides on its own', () => {
  const wf = '.github/workflows/ci.yml';
  const yml = (run: string): string => `on: [pull_request]\njobs:\n  t:\n    steps:\n      - run: ${run}\n`;
  const sql = { 'db/migrations/0001_init.sql': 'CREATE TABLE t (id bigint);\n' };

  test('L6.01 with no mutation receipt reports the missing receipt, not a refusal', () => {
    assert.deepEqual(outcomeOf('L6.01', facts({ 'packages/a/test/x.test.ts': "test('x', () => {});\n" })),
      { score: 0, value: 'no mutation receipt (0 mutant test files)' });
    assert.deepEqual(outcomeOf('L6.01', facts({ 'packages/a/test/mutation.test.ts': "test('x', () => {});\n" })),
      { score: 0.3, value: 'no mutation receipt (1 mutant test files)' });
    const forged = { 'receipts/fake-mutation-receipt.json': '{"mutationScore": 95}\n' };
    assert.deepEqual(outcomeOf('L6.01', facts(forged)), { score: 0, value: '1 mutation receipt(s) unsigned or stale: no credit' });
    assert.deepEqual(outcomeOf('L6.01', facts(cleanFiles())), { score: 1, value: 'kill score 95%' });
  });

  test('L6.01 reads a signer or input the walk did not load from disk under the repo root', () => {
    const all = cleanFiles();
    const root = writeRepo(all);
    try {
      const loaded = Object.entries(all).filter(([rel]) => rel !== 'receipt-signer.json' && rel !== 'packages/core/domain/money.ts')
        .map(([rel, text]) => makeFile(rel, text));
      assert.equal(scoreOf('L6.01', factsFrom(root, loaded, CONFIG, null)), 1);
      assert.equal(scoreOf('L6.01', factsFrom(`${root}-missing`, loaded, CONFIG, null)), 0);
    } finally {
      removeRepo(root);
    }
  });

  test('L6.04: fetch( alone or a loopback URL alone is not real I/O; together they are', () => {
    const t = (body: string): number => scoreOf('L6.04', facts({ 'packages/a/test/h.test.ts': body }));
    assert.equal(t("test('x', async () => { await fetch(url); });\n"), 0);
    assert.equal(t("const url = 'http://127.0.0.1:8080/';\ntest('x', () => { assert.ok(url); });\n"), 0);
    assert.equal(t("test('x', async () => { await fetch('http://127.0.0.1:8080/'); });\n"), 1);
    assert.equal(t("test('x', async () => { await fetch('http://localhost/'); });\n"), 1);
    assert.equal(t("test('x', () => { spawnSync('node', ['-v']); });\n"), 1);
    assert.equal(t("test('x', () => { mkdtempSync('/tmp/x'); });\n"), 1);
    assert.equal(t("test('x', async () => { await chromium.launch(); });\n"), 1);
  });

  test('L5.03: an fc.assert( call alone or a fast-check import alone is a property test', () => {
    assert.equal(scoreOf('L5.03', facts({ 'packages/a/test/p.test.ts': "test('x', () => { fc.assert(prop); });\n" })), 1);
    assert.equal(scoreOf('L5.03', facts({ 'packages/a/test/p.test.ts': "import fc from 'fast-check';\ntest('x', () => { run(fc); });\n" })), 1);
    assert.equal(scoreOf('L5.03', facts({ 'packages/a/test/p.test.ts': "import x from 'not-fast-check';\ntest('x', () => { run(x); });\n" })), 0);
  });

  test('L7.10 reports formula guards', () => {
    const writer = "export const type = 'text/csv';\n";
    assert.deepEqual(outcomeOf('L7.10', facts({ 'packages/a/csv.ts': `${writer}export const g = guardFormula(cell);\n` })),
      { score: 1, value: '1/1 formula guards' });
    assert.deepEqual(outcomeOf('L7.10', facts({ 'packages/a/csv.ts': `${writer}export const note = 'formula';\n` })),
      { score: 0, value: '0/1 formula guards' });
  });

  test('L6.12: a # comment at line start or after a tab is stripped; a # inside a word is kept', () => {
    assert.deepEqual(outcomeOf('L6.12', facts({ [wf]: `# nx affected\n${yml('npm test')}` })), { score: 0, value: '0/1 affected-graph checks' });
    assert.equal(scoreOf('L6.12', facts({ [wf]: yml('npm test\t# --changed') })), 0);
    assert.deepEqual(outcomeOf('L6.12', facts({ [wf]: yml('npx nx affected -t test#1') })), { score: 1, value: '1/1 affected-graph checks' });
    assert.equal(scoreOf('L6.12', facts({ [wf]: yml('run#--changed') })), 1);
    assert.equal(scoreOf('L6.12', facts({ 'scripts/ci.ts': "run(['--changed']); // see notes\n" })), 1);
    assert.equal(scoreOf('L6.12', facts({ 'scripts/ci.ts': "run(['--all']); // --changed someday\n" })), 0);
  });

  test('L6.13 needs both a migration step and a collision check', () => {
    assert.equal(scoreOf('L6.13', facts({ ...sql, [wf]: yml('node ops/check-migration.ts') })), 0);
    assert.equal(scoreOf('L6.13', facts({ ...sql, [wf]: yml('node ops/check.ts --fail-on duplicate') })), 0);
    assert.equal(scoreOf('L6.13', facts({ ...sql, [wf]: yml('node ops/check.ts --fail-on duplicate # migration') })), 0);
    assert.equal(scoreOf('L6.13', facts({ ...sql, 'scripts/migrations.ts': "checkMigrations('duplicate'); // collision guard\n" })), 1);
  });
});

describe('injection ceiling: a fixed piece of SQL is not a spliced value', () => {
  const USE = 'export const stage = `SELECT r.id, ${pressMark} AS mark FROM rooms r`;\n';
  const USE_OF_PARAMETER = 'export function q(pressMark: string): string {\n  return `SELECT ${pressMark} FROM rooms`;\n}\n';
  const cap = CAPS.find((c) => c.id === 'injection-or-secret');
  const injectionFiles = (files: Readonly<Record<string, string>>): string[] | undefined => cap?.detect(facts(files)).map((h) => h.file);

  test('a module-level const set from a sql`` template is a fixed piece of SQL, not a spliced value', () => {
    assert.deepEqual(injectionFiles({
      'packages/app/http/fixed.ts': "export const pressMark = sql`coalesce(r.show::text, 'legacy')`;\n" + USE,
      'packages/app/http/fixed-typed.ts': "const pressMark: Sql = db.sql`coalesce(r.show::text, 'legacy')`\n\n" + USE,
    }), []);
  });

  test('a name that is not provably such a const is still a spliced value', () => {
    const flagged: Readonly<Record<string, string>> = {
      'a-parameter': USE_OF_PARAMETER,
      'b-let': 'let pressMark = sql`r.show`;\n' + USE,
      'c-call': "const pressMark = read('mark');\n" + USE,
      'd-untagged': 'const pressMark = `r.show`;\n' + USE,
      'e-variable': 'const pressMark = other;\n' + USE,
      'f-other-scope': 'export function f(): void {\n  const pressMark = sql`r.show`;\n}\n' + USE,
      'g-other-scope-unindented': 'export function f(): void {\nconst pressMark = sql`r.show`;\n}\n' + USE,
      'h-shadowed-by-parameter': 'const pressMark = sql`r.show`;\n' + USE_OF_PARAMETER,
      'i-value-added': 'const pressMark = sql`r.show`\n  + other;\n' + USE,
      'j-only-in-a-comment': '/*\nconst pressMark = sql`r.show`;\n*/\n' + USE,
      'k-other-tag': 'const pressMark = html`r.show`;\n' + USE,
    };
    const files = Object.fromEntries(Object.entries(flagged).map(([k, v]) => [`packages/app/http/${k}.ts`, v]));
    assert.deepEqual(injectionFiles(files), Object.keys(files));
  });
});
