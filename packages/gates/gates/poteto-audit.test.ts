import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { parseConfig } from '../config.ts';
import { buildSpec } from '../prepare.ts';
import type { Finding, GateContext } from '../types.ts';
import { potetoAudit } from './poteto-audit.ts';
import { scan } from '../../scan/index.ts';

const TODAY = '2026-12-27';
const temps: string[] = [];
after(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'siso-poteto-test-'));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

test('teeth: internal fixture jobs run concurrently and return findings in doctrine-file order', { timeout: 5000 }, async () => {
  const totalFixtures = Math.max(2, Math.min(3, availableParallelism()));
  const ruleDefs = [
    { id: 'r1', gate: 'float-money', fixture: 'f1', reviewBy: '2027-01-15' },
    { id: 'r2', gate: 'secret-scan', fixture: 'f2', reviewBy: '2027-01-15' },
    ...(totalFixtures >= 3 ? [{ id: 'r3', gate: 'doc-links', fixture: 'f3', reviewBy: '2027-01-15' }] : []),
  ];
  const files: Record<string, string> = {
    'src/ok.ts': 'export const ok = 1;\n',
    'rules.json': JSON.stringify({ rules: ruleDefs }),
    'f1/a.ts': 'export const a = 1;\n',
    'f2/a.ts': 'export const a = 1;\n',
    'f3/a.ts': 'export const a = 1;\n',
  };
  const root = makeRepo(files);
  const cfg = parseConfig({ audit: { doctrineFiles: ['rules.json'] } });
  const scanned = await scan(root, { spec: buildSpec(root, cfg, []), exclude: cfg.exclude });

  const allEntered = deferred();
  const gates = ruleDefs.map((r) => r.gate);
  const releaseByIndex = ruleDefs.map(() => deferred());
  let entered = 0;
  let active = 0;
  let maxActive = 0;

  const ctx: GateContext = {
    root,
    scan: scanned,
    config: cfg,
    tracked: null,
    today: TODAY,
    runFixture: async (dir, gate) => {
      const idx = ruleDefs.findIndex((r) => r.fixture === dir && r.gate === gate);
      assert.ok(idx >= 0, `unexpected fixture job: ${dir} ${gate}`);
      entered++;
      active++;
      if (active > maxActive) maxActive = active;
      if (entered === totalFixtures) {
        allEntered.resolve();
        // Release in reverse order so the last doctrine rule finishes before the first.
        for (let k = releaseByIndex.length - 1; k >= 0; k--) releaseByIndex[k]?.resolve();
      }
      await allEntered.promise;
      await releaseByIndex[idx]?.promise;
      active--;
      // r2 bites (returns error); r1 (and r3 if present) miss so findings order can be asserted.
      if (idx === 1) {
        const hit: Finding = {
          gate, rule: 'planted', file: `${dir}/a.ts`, line: 1,
          message: 'caught', fix: 'none', see: 'none', severity: 'error', kind: 'safety',
        };
        return [hit];
      }
      return [];
    },
  };

  const out = await potetoAudit(gates).run(ctx);
  assert.equal(maxActive, totalFixtures, `expected all ${totalFixtures} fixture jobs to overlap`);
  assert.equal(out.metrics['doctrineRules'], totalFixtures);
  assert.equal(out.metrics['rulesWithTeeth'], 1);
  const noTeeth = out.findings.filter((f) => f.rule === 'teeth/no-teeth').map((f) => f.message.split(':')[0]);
  const expectedMisses = totalFixtures >= 3 ? ['rule r1', 'rule r3'] : ['rule r1'];
  assert.deepEqual(noTeeth, expectedMisses);
});

test('teeth: mixed command and internal fixture jobs preserve exact bitten count and doctrine order', { timeout: 5000 }, async () => {
  const root = makeRepo({
    'src/ok.ts': 'export const ok = 1;\n',
    'f1/a.ts': 'export const a = 1;\n',
    'f2/a.ts': 'export const a = 1;\n',
    'f3/a.ts': 'export const a = 1;\n',
    'f4/a.ts': 'export const a = 1;\n',
    'rules.json': JSON.stringify({ rules: [
      { id: 'cmd-miss', gate: `${process.execPath} -e process.exit(0)`, fixture: 'f1', reviewBy: '2027-01-15' },
      { id: 'fix-bite', gate: 'float-money', fixture: 'f2', reviewBy: '2027-01-15' },
      { id: 'fix-miss', gate: 'secret-scan', fixture: 'f3', reviewBy: '2027-01-15' },
      { id: 'cmd-bite', gate: `${process.execPath} -e process.exit(1)`, fixture: 'f4', reviewBy: '2027-01-15' },
    ] }),
  });
  const cfg = parseConfig({ audit: { doctrineFiles: ['rules.json'] } });
  const scanned = await scan(root, { spec: buildSpec(root, cfg, []), exclude: cfg.exclude });
  const ctx: GateContext = {
    root,
    scan: scanned,
    config: cfg,
    tracked: null,
    today: TODAY,
    runFixture: async (_dir, gate) => {
      if (gate === 'float-money') {
        return [{ gate, rule: 'money/float-arith', file: 'f2/a.ts', line: 1, message: 'hit', fix: 'use int', see: 'none', severity: 'error', kind: 'safety' }];
      }
      return [];
    },
  };

  const out = await potetoAudit(['float-money', 'secret-scan']).run(ctx);
  assert.equal(out.metrics['doctrineRules'], 4);
  assert.equal(out.metrics['rulesWithTeeth'], 2);
  assert.deepEqual(
    out.findings.filter((f) => f.rule.startsWith('teeth/')).map((f) => `${f.rule} ${f.message.split(':')[0]}`),
    ['teeth/no-teeth rule cmd-miss', 'teeth/no-teeth rule fix-miss'],
  );
});

test('flaky/retry ignores domain data retry: keys in assertions while catching real test-runner retries', async () => {
  const root = makeRepo({
    'src/ok.ts': 'export const ok = 1;\n',
    'test/delivery.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('summary counts retries as domain data', () => {",
      '  const expected = { send: 1, retry: 2, drop: 1 };',
      '  assert.deepEqual({ send: 1, retry: 2, drop: 1 }, expected);',
      '});',
    ].join('\n'),
    'test/flaky.test.ts': [
      "import { test } from 'node:test';",
      "test('hides a race with runner retry', { retry: 2 }, () => {});",
      'test.describe.configure({ retries: 3 });',
      'jest.retryTimes(2);',
      'this.retries(2);',
    ].join('\n'),
  });
  const cfg = parseConfig({});
  const scanned = await scan(root, { spec: buildSpec(root, cfg, []), exclude: cfg.exclude });
  const out = await potetoAudit([]).run({ root, scan: scanned, config: cfg, tracked: null, today: TODAY, runFixture: async () => [] });
  const hits = out.findings.filter((f) => f.rule === 'flaky/retry').map((f) => `${f.file}:${f.line}`);
  assert.deepEqual(hits, [
    'test/flaky.test.ts:2',
    'test/flaky.test.ts:3',
    'test/flaky.test.ts:4',
    'test/flaky.test.ts:5',
  ]);
});
