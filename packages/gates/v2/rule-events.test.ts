import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../bin/siso-gates.ts';
import { evaluateLedgerFile, parseLedger } from '../rule-hygiene.ts';
import { runV2 } from './engine.ts';
import { appendRuleEvents } from './rule-events.ts';

const today = '2026-12-17', tsMs = Date.UTC(2026, 11, 17), file = 'input.core.ts';
const clock = 'determinism/ambient-clock', cast = 'types/double-cast', fanout = 'async/unbounded-promise';
const exempt = (rule: string) => `// siso-exempt(${rule}): reason="temporary fixture waiver" expires=2026-12-22`;
const dynamic = 'await Promise.all(items.map(work));';
const waived = [exempt(cast), 'const value = x as unknown as string;'];

function fixture(t: TestContext, lines: string[]) {
  const repo = mkdtempSync(join(tmpdir(), 'gate-events-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, file), lines.join('\n'));
  const dir = join(repo, '.siso'), ledger = join(dir, 'rule-events.jsonl');
  const opts = { repo, today, paths: new Set([file]), v1: false, noCache: true, env: {} };
  return { repo, dir, ledger, opts };
}

test('the ledger appends one outcome per reported line and rule, omitting unmatched waivers and source details', async (t) => {
  const { opts, ledger, dir } = fixture(t, [
    dynamic, ...waived, exempt(clock), 'Date.now(); new Date();', exempt(clock), 'Date.now();',
    exempt(clock), 'new Date(iso);', 'await Promise.allSettled([a, b].map(work));',
  ]);
  // Fixes are explicit responses from prior review. A fire alone says nothing about correctness.
  mkdirSync(dir);
  const fixes = [clock, clock, clock, cast, cast, cast, cast].map(ruleId => JSON.stringify({ ruleId, kind: 'fix', tsMs }) + '\n').join('');
  writeFileSync(ledger, fixes);
  const result = await runV2({ ...opts, recordRuleEvents: true });
  assert.deepEqual(result.findings.map(f => f.rule), [fanout]);
  const expected = [
    { ruleId: fanout, kind: 'fire', tsMs },
    { ruleId: clock, kind: 'suppress', tsMs },
    { ruleId: clock, kind: 'suppress', tsMs },
    { ruleId: cast, kind: 'suppress', tsMs },
  ];
  assert.equal(readFileSync(ledger, 'utf8'), fixes + expected.map(row => JSON.stringify(row) + '\n').join(''));
  const report = evaluateLedgerFile([], ledger, tsMs);
  assert.deepEqual(report.rules.map(r => [r.ruleId, r.fired, r.suppressed, r.effectiveFpRate, r.verdict]), [
    [fanout, 1, 0, 0, 'HEALTHY'], [clock, 0, 2, 0.4, 'DISABLE'], [cast, 0, 1, 0.2, 'PROBATION'],
  ]);
});

test('recording is opt-in, an explicit false wins, and a blocked .siso leaves the verdict unchanged', async (t) => {
  const { opts, dir, ledger } = fixture(t, [dynamic]);
  const env = { SISO_RULE_EVENTS: '1' };
  const normal = await runV2(opts);
  assert.deepEqual(normal.findings.map(f => f.rule), [fanout]);
  await runV2({ ...opts, env, recordRuleEvents: false });
  assert.equal(existsSync(dir), false);
  await runV2({ ...opts, env });
  assert.deepEqual(parseLedger(readFileSync(ledger, 'utf8')), [{ ruleId: fanout, kind: 'fire', tsMs }]);
  assert.equal(statSync(ledger).mode & 0o077, 0);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'blocked');
  const blocked = await runV2(opts);
  assert.deepEqual(blocked.findings, normal.findings);
  assert.deepEqual(await runV2({ ...opts, recordRuleEvents: true }), blocked);
  assert.equal(readFileSync(dir, 'utf8'), 'blocked');
});

test('a clean scan or invalid day creates nothing and linked paths cannot redirect telemetry', (t) => {
  const { repo, dir, ledger } = fixture(t, []);
  const hits = [{ file, line: 1, rule: clock }];
  appendRuleEvents(repo, today, [], []);
  appendRuleEvents(repo, 'bad-day', hits, []);
  assert.equal(existsSync(dir), false);
  const target = join(repo, 'target');
  mkdirSync(target);
  symlinkSync(target, dir);
  appendRuleEvents(repo, today, hits, []);
  assert.equal(existsSync(ledger), false);
  rmSync(dir);
  mkdirSync(dir);
  const other = join(target, 'other');
  writeFileSync(other, 'untouched');
  symlinkSync(other, ledger);
  appendRuleEvents(repo, today, hits, []);
  rmSync(ledger);
  linkSync(other, ledger);
  appendRuleEvents(repo, today, hits, []);
  assert.equal(readFileSync(other, 'utf8'), 'untouched');
});

test('the CLI records both engines once and limits fires and suppressions to the report scope', async (t) => {
  const { repo, ledger } = fixture(t, ['const total = parseFloat(price);', ...waived, dynamic]);
  writeFileSync(join(repo, 'other.core.ts'), [dynamic, exempt(clock), 'Date.now();'].join('\n'));
  const flags = ['--repo', repo, '--today', today, '--only', 'float-money,v2', '--fail-below', 'T3', '--', file];
  assert.equal(await main(flags), 1);
  assert.equal(existsSync(ledger), false);
  assert.equal(await main(['--record-events', ...flags]), 1);
  assert.deepEqual(parseLedger(readFileSync(ledger, 'utf8')), [
    { ruleId: fanout, kind: 'fire', tsMs },
    { ruleId: 'money/parse-float', kind: 'fire', tsMs },
    { ruleId: cast, kind: 'suppress', tsMs },
  ]);
});
