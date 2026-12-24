// Fast by construction (the old suite took 20.3 s): the statistics and the verdict rules are pure and run on
// injected timings; only a handful of real processes are spawned, and none of them sleeps.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, type JudgeInput } from '../src/judge.ts';
import { checkRadar, loadRadar } from '../src/registry.ts';
import { parseJson, field, readJsonFile } from '../../contract/contract.api.ts';
import { main } from '../src/cli.ts';
import { timeCommand, type Runner } from '../src/run.ts';
import { separation } from '../src/stats.ts';
import { makeTmp, runTs } from '../../../test-support/support.ts';

const RADAR = join(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH = 'packages/radar/bin/siso-radar-bench.ts';
/** Runs the CLI in-process: no node start-up, so the suite stays far under 2 s. */
function cliBase(argv: string[], run: Runner = timeCommand): { status: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const status = main(argv, { write: (s) => (stdout += s) }, { write: (s) => (stderr += s) }, run);
  return { status, stdout, stderr };
}
const zeros = (n: number): number[] => Array.from({ length: n }, () => 0);
const base = (over: Partial<JudgeInput> = {}): JudgeInput => ({
  baselineMs: [100, 102, 104, 106, 108], candidateMs: [10, 11, 12, 13, 14], baselineCodes: zeros(5), candidateCodes: zeros(5), ...over,
});
const caught = { code: 1, output: 'AssertionError: expected 1 got 2' };

describe('interleaved runner', () => {
  test('timeCommand captures output and exit codes instead of ignoring stdio', () => {
    const ok = timeCommand('echo hello', {});
    assert.deepEqual([ok.code, ok.output.trim()], [0, 'hello']);
    const bad = timeCommand('echo "AssertionError: boom" >&2; exit 1', {});
    assert.deepEqual([bad.code, bad.output.trim()], [1, 'AssertionError: boom']);
    const nf = timeCommand('radar-no-such-command-xyz', {});
    assert.equal(nf.code, 127);
    assert.match(nf.output, /not found/);
  });
});

describe('siso-radar-bench CLI', () => {
  const FAST = 'echo checked';
  const SLOW = 'i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; echo checked';
  // Keep the end-to-end run on the shell. Verdict tests reuse its deterministic commands with fixed timings.
  const fixed: Runner = (cmd, opts) => {
    const r = timeCommand(cmd, opts);
    return cmd === SLOW ? { ...r, ms: 50 } : cmd === FAST ? { ...r, ms: 1 } : r;
  };
  const samples = new Map([SLOW, FAST].map(cmd => [cmd, fixed(cmd, {})]));
  const cli = (argv: string[]) => cliBase(argv, (cmd, opts) => samples.get(cmd) ?? timeCommand(cmd, opts));
  const benchArgs = (baseCmd: string, cand: string, ...extra: string[]) => ['--candidate', 'odiff', '--baseline-cmd', baseCmd, '--candidate-cmd', cand, '--expect', 'checked', '--no-write', ...extra];
  test('the real entry point runs as a process (the shipped CLI)', () => {
    const r = runTs(BENCH, ['--list']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^odiff\tRADAR\tD07\todiff-vs-pixelmatch\t/m);
    assert.equal(runTs(BENCH, ['--wat']).status, 2);
    assert.match(cli(['--help']).stdout, /--trial <id> .*--check/);
    assert.match(cli(['--candidate', 'unknown']).stderr, /unknown candidate/);
    const missingBaseline = cli(['--candidate', 'odiff', '--candidate-cmd', 'echo done']);
    assert.equal(missingBaseline.status, 2);
    assert.match(missingBaseline.stderr, /usage:/);
  });
  test('PROMOTE end to end: 5 interleaved runs, separated, receipt written to a copy', (t) => {
    const d = makeTmp(t, 'radar');
    for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) cpSync(join(RADAR, f), join(d, f));
    const before = new Set(Object.keys((JSON.parse(readFileSync(join(d, 'benchmarks.json'), 'utf8')) as { runs?: Record<string, unknown> }).runs ?? {}));
    const r = cliBase(['--candidate', 'odiff', '--baseline-cmd', SLOW, '--candidate-cmd', FAST, '--expect', 'checked', '--radar-dir', d], fixed);
    assert.equal(r.status, 0, r.stderr);
    const rec = JSON.parse(r.stdout) as { verdict: string; runs: number; interleaved: boolean; separation: { p: number } };
    assert.deepEqual([rec.verdict, rec.runs, rec.interleaved, rec.separation.p], ['PROMOTE', 5, true, 1 / 252]);
    const db = JSON.parse(readFileSync(join(d, 'benchmarks.json'), 'utf8')) as { runs: Record<string, unknown> };
    assert.deepEqual(Object.keys(db.runs).filter((k) => !before.has(k)), ['odiff']);
  });
  test('planted-cmd exit 127 is INVALID (exit 2) and writes nothing', (t) => {
    const d = makeTmp(t, 'radar');
    for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) cpSync(join(RADAR, f), join(d, f));
    const before = readFileSync(join(d, 'benchmarks.json'), 'utf8');
    const r = cli(['--candidate', 'odiff', '--baseline-cmd', SLOW, '--candidate-cmd', FAST, '--planted-cmd', 'radar-no-such-command-xyz', '--radar-dir', d]);
    assert.equal(r.status, 2);
    assert.equal((JSON.parse(r.stdout) as { verdict: string }).verdict, 'INVALID');
    assert.equal(readFileSync(join(d, 'benchmarks.json'), 'utf8'), before);
  });
  test('planted-cmd that exits 0 is REJECT (exit 1); one that fails an assertion with output is caught', () => {
    assert.equal(cli(benchArgs(SLOW, FAST, '--planted-cmd', 'true')).status, 1);
    const ok = cli(benchArgs(SLOW, FAST, '--planted-cmd', 'echo "AssertionError: planted" >&2; exit 1', '--planted-expect', 'AssertionError'));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal((JSON.parse(ok.stdout) as { metrics: { planted: { caught: number } } }).metrics.planted.caught, 5);
  });
  test('a missing candidate command is INVALID (exit 2), never a quiet pass', () => {
    assert.equal(cli(benchArgs(FAST, 'radar-no-such-command-xyz')).status, 2);
  });
  test('a command that does no work fails --expect (exit 2)', () => {
    assert.equal(cli(benchArgs('echo built', 'true', '--expect', 'built')).status, 2);
  });
});

describe('GitHub trials', () => {
  const data = loadRadar(RADAR);
  const get = (id: string) => {
    const row = data.candidates.find(c => c.id === id);
    assert.ok(row);
    return row;
  };
  const ox = get('oxlint-tsgolint'), pilot = get('rewrite-parity');
  const metrics = { cases: 10, controls: 10, baseline: 10, misses: 0, falsePositives: 0 };

  test('every committed trial reproduces its actual observations on this checkout', () => {
    for (const row of data.candidates.filter(c => c.trial && c.receipt)) {
      const output = cliBase(['--trial', row.id]);
      const rc = data.benchmarks.receipts[row.receipt ?? ''];
      assert.ok(rc);
      assert.equal(output.status, rc.verdict === 'REJECT' ? 1 : 0, output.stderr);
      const observed = parseJson(output.stdout);
      assert.deepEqual(field(observed, 'metrics'), rc.metrics);
      assert.equal(field(observed, 'verdict'), rc.verdict);
      assert.equal(field(observed, 'inputsSha256'), rc.inputsSha256);
      assert.equal(field(observed, 'falsifier'), row.falsifier);
      assert.deepEqual(field(observed, 'trial'), row.trial);
      assert.equal(field(observed, 'replay'), 'npm run radar -- --trial ' + row.id);
      assert.equal(field(observed, 'machine'), process.platform + '/' + process.arch + ' node ' + process.version);
    }
  });

  test('queue preserves the problem, scope and next action. Recording changes only the matching evidence', t => {
    const dir = makeTmp(t, 'trial');
    for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) cpSync(join(RADAR, f), join(dir, f));
    const before = readJsonFile(join(dir, 'candidates.json'));
    const beforeDoc = before as Record<string, unknown>;
    const queue = cliBase(['--queue', '--radar-dir', dir]);
    const items = field(parseJson(queue.stdout), 'candidates');
    assert.ok(Array.isArray(items));
    const find = (id: string) => (items as unknown[]).find(row => field(row, 'id') === id);
    assert.equal(find(ox.id), undefined);
    assert.equal(field(find('jj'), 'next'), 'design test');
    assert.equal(field(find('jj'), 'replay'), null);
    assert.equal(field(items[0], 'id'), pilot.id);
    assert.equal(field(find(pilot.id), 'next'), 'revisit scope');
    assert.equal(field(find(pilot.id), 'falsifier'), pilot.falsifier);
    assert.equal(field(find(pilot.id), 'replay'), 'npm run radar -- --trial rewrite-parity');
    const path = join(dir, 'benchmarks.json');
    const db = loadRadar(dir).benchmarks;
    const key = pilot.receipt ?? '';
    delete db.receipts[key];
    writeFileSync(path, JSON.stringify(db));
    const rows = loadRadar(dir).candidates;
    const pending = rows.find(c => c.id === pilot.id);
    assert.ok(pending);
    pending.grade = 'PRIMARY';
    pending.receipt = null;
    writeFileSync(join(dir, 'candidates.json'), JSON.stringify({ ...beforeDoc, candidates: rows }));
    const args = ['--trial', pilot.id, '--radar-dir', dir];
    assert.match(cliBase(['--queue', '--radar-dir', dir]).stdout, /"next": "run trial"/);
    assert.deepEqual(checkRadar(dir), []);
    const missing = rows.map(row => row === pending ? { ...row, id: 'nonexistent-driver' } : row);
    writeFileSync(join(dir, 'candidates.json'), JSON.stringify({ ...beforeDoc, candidates: missing }));
    assert.match(checkRadar(dir).join('\n'), /candidate nonexistent-driver: .*nonexistent-driver\.test\.ts/);
    writeFileSync(join(dir, 'candidates.json'), JSON.stringify({ ...beforeDoc, candidates: rows }));
    assert.equal(cliBase(args).status, 0);
    assert.equal(loadRadar(dir).benchmarks.receipts[key], undefined);
    assert.deepEqual(loadRadar(dir).candidates, rows);
    const run = cliBase([...args, '--record']);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readJsonFile(join(dir, 'candidates.json')), before);
    assert.equal(loadRadar(dir).benchmarks.receipts[key]?.verdict, 'KEEP-IN-RADAR');
    assert.deepEqual(checkRadar(dir), []);
  });

  test('two no-op commands and a claimed saving do not buy a promotion', () => {
    const args = ['--candidate', 'mergiraf', '--baseline-cmd', 'true', '--candidate-cmd', 'true',
      '--baseline-tokens', '100', '--candidate-tokens', '60', '--no-write'];
    assert.equal(cliBase(args).status, 2);
    const same: Runner = () => ({ output: 'checked', ms: 1, code: 0 });
    assert.equal(cliBase([...args, '--expect', 'checked'], same).status, 2);
    assert.equal(judge(base({ falsePositives: -1 })).verdict, 'INVALID');
    assert.equal(judge(base({ candidateMs: [1] })).verdict, 'INVALID');
    assert.equal(judge(base({ planted: [caught] })).verdict, 'REJECT');
  });
});
