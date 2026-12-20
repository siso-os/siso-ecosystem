import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('doctor records kit-only rules and counts each gate-owned match once, including on a warm scan', async (t) => {
  const { repo, opts, ledger } = fixture(t, ['items.sort();', '[...items].sort();', 'new Date();', ...waived]);
  const scan = { ...opts, env: { SISO_GATES_CACHE_DIR: join(repo, '.out'), SISO_RULE_EVENTS: '1' }, noCache: false, includeKitAstGrep: true };
  const expected = [
    { ruleId: 'ast-grep/v3-mutating-array-sort', kind: 'fire', tsMs },
    { ruleId: clock, kind: 'fire', tsMs },
    { ruleId: cast, kind: 'suppress', tsMs },
  ];
  await runV2(scan);
  await runV2(scan);
  assert.deepEqual(parseLedger(readFileSync(ledger, 'utf8')), [...expected, ...expected]);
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

test('CLI usage advertises recording and rejects invalid requests before writing', async (t) => {
  const { repo, dir } = fixture(t, [dynamic]);
  const flags = ['--repo', repo, '--record-events'];
  let error = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => { error += String(chunk); return true; });
  assert.equal(await main([...flags, '--unknown']), 2);
  assert.match(error, /usage: .*\[--record-events\]/);
  error = '';
  assert.equal(await main([...flags, '--write-baseline']), 2);
  assert.match(error, /need --baseline PATH/);
  assert.equal(existsSync(dir), false);
});

test('importing the CLI never runs gates or records events for the caller', (t) => {
  const { repo, dir } = fixture(t, [dynamic]);
  const cli = new URL('../bin/siso-gates.ts', import.meta.url);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import "${cli.href}"`, '--', 'caller', '--record-events'],
    { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(dir), false);
});
