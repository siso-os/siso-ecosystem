// Fast by construction (the old suite took 20.3 s): the statistics and the verdict rules are pure and run on
// injected timings; only a handful of real processes are spawned, and none of them sleeps.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyPlanted, judge, judgeSpike, type JudgeInput } from '../src/judge.ts';
import { checkRadar, loadRadar, type RetiredClaim } from '../src/registry.ts';
import { parseJson, field, readJsonFile } from '../../contract/contract.api.ts';
import { lockfileInputsSha256, trialReceipt, parseTrial } from '../src/trial.ts';
import { main } from '../src/cli.ts';
import { compareInterleaved, timeCommand, type Runner } from '../src/run.ts';
import { choose, median, separation } from '../src/stats.ts';
import { KIT_ROOT, makeTmp, runTs } from '../../../test-support/support.ts';

const RADAR = join(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH = 'packages/radar/bin/siso-radar-bench.ts';
/** Runs the CLI in-process: no node start-up, so the suite stays far under 2 s. */
function cliBase(argv: string[], run: Runner = timeCommand): { status: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const status = main(argv, { write: (s) => (stdout += s) }, { write: (s) => (stderr += s) }, run);
  return { status, stdout, stderr };
}
const retired = (JSON.parse(readFileSync(join(KIT_ROOT, 'corpus/RETIRED-CLAIMS.json'), 'utf8')) as { claims: RetiredClaim[] }).claims;
const zeros = (n: number): number[] => Array.from({ length: n }, () => 0);
const base = (over: Partial<JudgeInput> = {}): JudgeInput => ({
  baselineMs: [100, 102, 104, 106, 108], candidateMs: [10, 11, 12, 13, 14], baselineCodes: zeros(5), candidateCodes: zeros(5), ...over,
});
const caught = { code: 1, output: 'AssertionError: expected 1 got 2' };

describe('exact permutation separation', () => {
  test('5 against 5 reaches p = 1/252', () => {
    assert.equal(choose(10, 5), 252);
    const s = separation([100, 101, 102, 103, 104], [1, 2, 3, 4, 5]);
    assert.equal(s.separated, true);
    assert.equal(s.p, 1 / 252);
    assert.equal(s.pFloor, 1 / 252);
  });
  test('3 against 3 can only reach 1/20, which is why 5 is the minimum', () => {
    assert.equal(separation([10, 11, 12], [1, 2, 3]).p, 1 / 20);
  });
  test('max(candidate) < min(baseline) is strict: a tie or one overlap is not separated', () => {
    assert.equal(separation([10, 20, 30, 40, 50], [1, 2, 3, 4, 10]).separated, false, 'tie at 10');
    assert.equal(separation([10, 20, 30, 40, 50], [1, 2, 3, 4, 15]).separated, false, 'one slow candidate run');
    assert.equal(separation([10, 20, 30, 40, 50], [1, 2, 3, 4, 15]).p, null);
  });
  test('a slower candidate is never separated in its favour', () => {
    assert.equal(separation([1, 2, 3, 4, 5], [10, 11, 12, 13, 14]).separated, false);
  });
  test('median handles odd, even and empty input', () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 2.5);
    assert.ok(Number.isNaN(median([])));
  });
});

describe('planted bug classification: exit 127 is NEVER a catch', () => {
  test('127 missing binary is infrastructure, whatever it printed', () => {
    assert.equal(classifyPlanted({ code: 127, output: 'sh: 1: nope: not found' }), 'infra');
    assert.equal(classifyPlanted({ code: 127, output: 'AssertionError: expected 1 got 2' }), 'infra');
  });
  test('126, a timeout and a signal are infrastructure too', () => {
    for (const code of [126, 124, 128, 137, 139]) assert.equal(classifyPlanted({ code, output: 'x' }), 'infra', String(code));
  });
  test('exit 0 is a miss; exit 1 with no output is not evidence; exit 2 is not an assertion', () => {
    assert.equal(classifyPlanted({ code: 0, output: '' }), 'missed');
    assert.equal(classifyPlanted({ code: 1, output: '  \n' }), 'wrong-failure');
    assert.equal(classifyPlanted({ code: 2, output: 'usage' }), 'wrong-failure');
  });
  test('exit 1 with captured output is a catch; an expected pattern must match', () => {
    assert.equal(classifyPlanted(caught), 'caught');
    assert.equal(classifyPlanted(caught, /AssertionError/), 'caught');
    assert.equal(classifyPlanted(caught, /unrelated crash/), 'wrong-failure');
  });
});

describe('verdicts', () => {
  test('PROMOTE: separated, 1.5x or more, clean, planted bug caught on every run', () => {
    const j = judge(base({ planted: [caught, caught, caught, caught, caught] }));
    assert.equal(j.verdict, 'PROMOTE');
    assert.equal(j.gain.speed, true);
    assert.equal(j.separation.p, 1 / 252);
    assert.match(j.reasons.join(' '), /exact permutation p = 1\/252/);
  });
  test('KEEP-IN-RADAR: faster on the median but inside the noise (one overlap)', () => {
    const j = judge(base({ candidateMs: [10, 11, 12, 13, 105] }));
    assert.equal(j.verdict, 'KEEP-IN-RADAR');
    assert.equal(j.gain.speed, false);
    assert.match(j.reasons.join(' '), /not separated/);
  });
  test('KEEP-IN-RADAR: separated but below the 1.5x bar', () => {
    const j = judge(base({ baselineMs: [100, 101, 102, 103, 104], candidateMs: [80, 81, 82, 83, 84] }));
    assert.equal(j.verdict, 'KEEP-IN-RADAR');
    assert.match(j.reasons.join(' '), /below the bar/);
  });
  test('REJECT: slower on every run, flaky, or failing every run', () => {
    assert.equal(judge(base({ baselineMs: [1, 2, 3, 4, 5], candidateMs: [10, 11, 12, 13, 14] })).verdict, 'REJECT');
    const flaky = judge(base({ candidateCodes: [0, 0, 1, 0, 0] }));
    assert.equal(flaky.verdict, 'REJECT');
    assert.match(flaky.reasons[0] ?? '', /flaked: 4\/5/);
    assert.equal(judge(base({ candidateCodes: [1, 1, 1, 1, 1] })).verdict, 'REJECT');
  });
  test('REJECT: a false positive, or a planted bug it missed', () => {
    assert.equal(judge(base({ falsePositives: 1 })).verdict, 'REJECT');
    const miss = judge(base({ planted: [caught, caught, { code: 0, output: '' }, caught, caught] }));
    assert.equal(miss.verdict, 'REJECT');
    assert.equal(miss.metrics.planted?.missed, 1);
  });
  test('INVALID, not REJECT: planted exit 127 is "missing binary", never a catch', () => {
    const j = judge(base({ planted: Array.from({ length: 5 }, () => ({ code: 127, output: 'sh: nope: not found' })) }));
    assert.equal(j.verdict, 'INVALID');
    assert.equal(j.metrics.planted?.caught, 0);
    assert.equal(j.metrics.planted?.infra, 5);
  });
  test('INVALID: fewer than 5 runs, a broken baseline, or a candidate that cannot run', () => {
    assert.equal(judge(base({ baselineMs: [1, 2, 3], candidateMs: [1, 1, 1], baselineCodes: zeros(3), candidateCodes: zeros(3) })).verdict, 'INVALID');
    assert.equal(judge(base({ baselineCodes: [0, 0, 1, 0, 0] })).verdict, 'INVALID');
    assert.equal(judge(base({ candidateCodes: [127, 127, 127, 127, 127] })).verdict, 'INVALID');
    assert.equal(judge(base({ candidateCodes: [0, 0, 124, 0, 0] })).verdict, 'INVALID');
  });
  test('PROMOTE on a token cut or a kill-rate gain without a speed gain', () => {
    const slowish = { baselineMs: [10, 11, 12, 13, 14], candidateMs: [10, 11, 12, 13, 14] };
    assert.equal(judge(base({ ...slowish, baselineTokens: 1000, candidateTokens: 600 })).verdict, 'PROMOTE');
    assert.equal(judge(base({ ...slowish, baselineKillRate: 0.6, candidateKillRate: 0.7 })).verdict, 'PROMOTE');
    assert.equal(judge(base({ ...slowish, baselineTokens: 1000, candidateTokens: 900 })).verdict, 'KEEP-IN-RADAR');
  });
});

describe('interleaved runner', () => {
  test('alternates who goes first and runs every arm the same number of times', () => {
    const order: string[] = [];
    const fake: Runner = (cmd) => { order.push(cmd); return { ms: 1, code: 0, output: '' }; };
    const r = compareInterleaved('B', 'C', 5, {}, fake);
    assert.deepEqual(order, ['B', 'C', 'C', 'B', 'B', 'C', 'C', 'B', 'B', 'C']);
    assert.equal(r.baseline.length, 5);
    assert.equal(r.candidate.length, 5);
  });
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

describe('the registry is the three files and nothing else', () => {
  test('the shipped radar is consistent and free of retired claims', () => {
    assert.deepEqual(checkRadar(RADAR, retired), []);
  });
  test('scouted.json and the hand-edited README table are gone', () => {
    assert.equal(existsSync(join(RADAR, 'scouted.json')), false);
    assert.equal(existsSync(join(RADAR, 'README.md')), false);
  });
  test('the falsified claims are removed: reflink, PGlite, Stryker, Z3', () => {
    const ids = new Set(loadRadar(RADAR).candidates.map((c) => c.id));
    for (const gone of ['reflink-pgdata-clone', 'pglite', 'stryker', 'z3']) assert.ok(!ids.has(gone), gone);
  });
  test('no unbenchmarked tool is ADOPT, and every ADOPT cites a MEASURED receipt', () => {
    const r = loadRadar(RADAR);
    for (const c of r.candidates.filter((x) => x.status === 'ADOPT')) assert.equal(r.benchmarks.receipts[c.receipt ?? '']?.grade, 'MEASURED', c.id);
    assert.ok(r.candidates.filter((x) => x.receipt === null).every((x) => x.status !== 'ADOPT'));
  });
  test('the Round-1 receipts hold the measured numbers', () => {
    const { receipts: rc, runs = {} } = loadRadar(RADAR).benchmarks;
    assert.equal(rc['pg16-rollback-per-test']?.metrics['candidateMs'], 0.172);
    assert.equal(rc['pg16-rollback-per-test']?.multiplier?.x, 4029);
    assert.equal(rc['pg16-tmpfs-nosync']?.multiplier?.x, 18.6);
    assert.equal(rc['pg16-template-db']?.metrics['candidateMs'], 146);
    assert.equal(rc['bwrap-sandbox']?.metrics['bwrapNodeMedianMs'], 20.78);
    assert.equal(rc['grants-closure-plain-js']?.metrics['candidateMs'], 0.45);
    assert.equal(rc['grants-closure-plain-js']?.metrics['baselineLowMs'], 160);
    assert.equal(rc['grants-closure-plain-js']?.metrics['baselineHighMs'], 217);
    assert.equal(rc['pixelmatch-compare']?.metrics['compareHdMs'], 8.8);
    assert.equal(rc['odiff-vs-pixelmatch']?.multiplier?.x, 1.5);
    for (const r of Object.values(rc)) {
      assert.ok(r.machine && r.source, r.id);
      if (r.id === 'capacity-dispatch-20261212') assert.equal(r.provenance, 'local-preflight-integration-2026-12-12');
      else if (r.id.startsWith('trial-')) assert.deepEqual([r.id, r.provenance, r.source],
        [`trial-${r.candidate}`, 'trial/1', `packages/radar/test/${r.candidate}.test.ts`], r.id);
      else if (r.id.startsWith('spike-')) assert.deepEqual([r.id, r.provenance], [`spike-${r.candidate}`, 'spike/1'], r.id);
      else if (r.provenance === 'radar-run/2') assert.deepEqual([r.source, runs[r.candidate]?.verdict, r.verdict],
        [`packages/radar/benchmarks.json#runs.${r.candidate}`, 'PROMOTE', 'PROMOTE'], r.id);
      else assert.match(r.provenance, /^(?:round-1-import|bench-1-import|frontier-[1-5]-(?:import|integration))$/, r.id);
    }
  });
  test('a capacity check measures holds and approvals, with no implied production multiplier', () => {
    const r = loadRadar(RADAR).benchmarks.receipts['capacity-dispatch-20261212'];
    assert.equal(r?.candidate, 'disk-os-capacity');
    assert.equal(r?.metrics['smallApprovedOfFive'], 5);
    assert.equal(r?.metrics['largeHeldOfFive'], 5);
    assert.equal(r?.n, 10);
    assert.equal(r?.multiplier, null);
  });
  test('the frontier receipts hold the measured numbers', () => {
    const rc = loadRadar(RADAR).benchmarks.receipts;
    assert.equal(rc['frontier1-traced-cache']?.metrics['servedMedianMs'], 0.755);
    assert.equal(rc['frontier2-pg18']?.metrics['pg18SkipScanWarmMs'], 0.065);
    assert.equal(rc['frontier2-pg18']?.metrics['walRandomUuidMB'], 43);
    assert.equal(rc['frontier2-exclude-gist']?.metrics['gistInsertUs'], 19.5);
    assert.equal(rc['frontier3-dst-differential']?.metrics['killedDifferential'], 12);
    assert.equal(rc['frontier3-dst-differential']?.metrics['killedInvariantsOnly'], 4);
    assert.equal(rc['frontier5-retry-budget']?.metrics['naiveBottomCalls'], 243);
    assert.equal(rc['frontier4-qwen35-2b']?.metrics['steadyMiB'], 1473);
  });
  test('every multiplier names its metric and machine (x on <metric>, measured on <machine>)', () => {
    for (const r of Object.values(loadRadar(RADAR).benchmarks.receipts)) if (r.multiplier) assert.ok(r.multiplier.metric.length > 10 && r.multiplier.machine.length > 5, r.id);
  });
  test('RED: every drift is caught on a planted copy', (t) => {
    const d = makeTmp(t, 'radar');
    for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) cpSync(join(RADAR, f), join(d, f));
    assert.deepEqual(checkRadar(d, retired), []);
    writeFileSync(join(d, 'scouted.json'), '{}');
    assert.match(checkRadar(d, retired).join('\n'), /scouted\.json must not exist/);
    const cand = JSON.parse(readFileSync(join(d, 'candidates.json'), 'utf8')) as { candidates: Record<string, unknown>[] };
    cand.candidates.push({ id: 'pglite', name: 'PGlite', dimension: 'D04', bottleneck: null, status: 'ADOPT', grade: 'MEASURED', receipt: null, falsifier: 'x', note: 'x' });
    cand.candidates.push({ id: 'bad-status', name: 'x', dimension: 'D04', bottleneck: 'nope', status: 'stacked', grade: 'MEASURED', receipt: 'ghost', falsifier: '', note: 'x' });
    writeFileSync(join(d, 'candidates.json'), JSON.stringify(cand));
    const problems = checkRadar(d, retired).join('\n');
    assert.match(problems, /candidate pglite is a retired claim/);
    assert.match(problems, /candidate pglite: ADOPT needs a MEASURED receipt/);
    assert.match(problems, /status "stacked" is not one of/);
    assert.match(problems, /a falsifier is required/);
    assert.match(problems, /bottleneck "nope" is not in floors\.json/);
    assert.match(problems, /receipt "ghost" is not in benchmarks\.json/);
  });
  test('RED: the retired reflink wording sneaking back into a radar file', (t) => {
    const d = makeTmp(t, 'radar');
    for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) cpSync(join(RADAR, f), join(d, f));
    writeFileSync(join(d, 'floors.json'), readFileSync(join(d, 'floors.json'), 'utf8').replace('"bottleneck": "Per-test database isolation"', '"bottleneck": "reflink clone <5 ms per worker"'));
    assert.match(checkRadar(d, retired).join('\n'), /retired claim R01-REFLINK-5MS/);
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
  test('--check and --list work on the shipped registry', () => {
    const c = cli(['--check']);
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /registry is consistent/);
    assert.match(cli(['--list']).stdout, /^pg16-rollback-per-test\tADOPT\tD04\tpg16-rollback-per-test\t/m);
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
  test('the bench preserves the physical floor, host identity and run options even for planted cases', () => {
    const calls: string[] = [];
    const runner: Runner = (cmd, options) => {
      assert.equal(options.timeoutMs, 50);
      calls.push(cmd);
      return { code: cmd === 'bug' ? 1 : 0, output: cmd === 'bug' ? 'planted' : 'checked', ms: cmd === 'old' ? 10 : 1 };
    };
    const args = ['--candidate', 'pg16-rollback-per-test', '--baseline-cmd', 'old', '--candidate-cmd', 'new', '--runs', '6',
      '--timeout-ms', '50', '--expect', 'checked', '--planted-cmd', 'bug', '--planted-expect', 'planted', '--no-write'];
    const result = cliBase(args, runner);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls.length, 18);
    const observation = parseJson(result.stdout);
    assert.equal(field(observation, 'machine'), process.platform + '/' + process.arch + ', node ' + process.version);
    assert.equal(field(observation, 'atPhysicalFloor'), false);
    assert.match(String(field(observation, 'physicalFloor')), /transaction round trip/);
    assert.equal(cliBase(args.slice(0, -3).concat('--no-write'), runner).status, 2);
  });
  test('a missing candidate command is INVALID (exit 2), never a quiet pass', () => {
    assert.equal(cli(benchArgs(FAST, 'radar-no-such-command-xyz')).status, 2);
  });
  test('a command that does no work fails --expect (exit 2)', () => {
    assert.equal(cli(benchArgs('echo built', 'true', '--expect', 'built')).status, 2);
  });
  test('usage errors exit 2: fewer than 5 runs, unknown candidate, unknown flag', () => {
    assert.equal(cli(benchArgs(FAST, FAST, '--runs', '3')).status, 2);
    assert.match(cli(benchArgs(FAST, FAST, '--runs', 'lots')).stderr, /--runs must be a number/);
    assert.equal(cli(['--candidate', 'ghost', '--baseline-cmd', 'a', '--candidate-cmd', 'b']).status, 2);
    assert.equal(cli(['--wat']).status, 2);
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

  test('lockfileInputsSha256 ignores repo version bumps but shifts when a dependency changes', () => {
    const base = {
      name: 'demo', version: '3.1.2', lockfileVersion: 3,
      packages: { '': { name: 'demo', version: '3.1.2' }, 'node_modules/a': { version: '1.0.0' } },
    };
    const bumped = {
      ...base, version: '3.1.3',
      packages: { ...base.packages, '': { name: 'demo', version: '3.1.3' } },
    };
    const depChanged = {
      ...base,
      packages: { ...base.packages, 'node_modules/a': { version: '1.0.1' } },
    };
    const h = (v: unknown): string => lockfileInputsSha256(Buffer.from(JSON.stringify(v), 'utf8'));
    assert.equal(h(base), h(bumped));
    assert.notEqual(h(base), h(depChanged));
  });

  test('clean paired improvement promotes only at integrated scope, any regression rejects', () => {
    const score = (patch: Partial<typeof metrics>) => trialReceipt(ox, { ...metrics, ...patch }, 'test').verdict;
    assert.equal(score({}), 'PROMOTE');
    assert.equal(score({ baseline: 0 }), 'KEEP-IN-RADAR');
    assert.equal(score({ misses: 1 }), 'REJECT');
    assert.equal(score({ falsePositives: 1 }), 'REJECT');
    assert.equal(trialReceipt(pilot, metrics, 'test').verdict, 'KEEP-IN-RADAR');
    for (const patch of [{ cases: 0 }, { controls: 0 }, { misses: -1 }, { baseline: 11 }, { falsePositives: 11 }, { baseline: 0.5 }])
      assert.throws(() => score(patch), /must be an integer/);
    assert.throws(() => trialReceipt(ox, {}, 'test'), /required/);
  });

  test('the local driver cannot be replaced by shell text or a path from a scout', () => {
    for (const patch of [{ target: '../outside.ts' }, { revision: 'main' }, { revision: '0'.repeat(40) }, { scope: 'local' },
      { level: 'vague' }, { license: '' }, { stage: '' }, { baseline: '' }, { metric: '' }, { cmd: 'true' }]) {
      assert.throws(() => parseTrial(ox.repo, { ...ox.trial, ...patch }), /trial\./);
    }
    assert.throws(() => parseTrial('https://example.com/owner/repo', ox.trial), /GitHub/);
    for (const id of ['radar', '../repo', '  ']) assert.throws(() => trialReceipt({ ...ox, id }, metrics, 'test'), /invalid trial/);
    assert.equal(cliBase(['--trial', 'jj']).status, 2);
    assert.match(cliBase(['--trial', ox.id, '--baseline-cmd', 'true']).stderr, /trial inputs come from the registry/);
    assert.equal(cliBase(['--trial', ox.id, '--no-write', '--record']).status, 2);
  });

  test('adoption refuses borrowed, contradictory, changed or superseded evidence', t => {
    const dir = makeTmp(t, 'evidence');
    const check = (patch: Partial<typeof ox>, updates = {}, runs = {}) => {
      const candidates = data.candidates.map(row => row === ox ? Object.assign({}, row, patch) : row);
      const receipts = { ...data.benchmarks.receipts, ...updates };
      writeFileSync(join(dir, 'candidates.json'), JSON.stringify({ candidates }));
      writeFileSync(join(dir, 'benchmarks.json'), JSON.stringify({ receipts, runs }));
      writeFileSync(join(dir, 'floors.json'), JSON.stringify(data.floors));
      return checkRadar(dir).join('\n');
    };
    assert.equal(check({}), '');
    assert.match(check({ receipt: 'bench1-oxlint-acme' }), /belongs to oxlint/);
    assert.match(cliBase(['--check', '--radar-dir', dir]).stderr, /candidate oxlint-tsgolint: cite the matching trial/);
    assert.match(check({ grade: 'PRIMARY' }), /ADOPT needs/);
    assert.match(check({ note: 'Changed goal' }), /stale or inconsistent/);
    assert.match(check({ falsifier: 'different failure' }), /stale or inconsistent/);
    assert.ok(ox.trial);
    assert.match(check({ trial: { ...ox.trial, revision: 'a'.repeat(40) } }), /stale or inconsistent/);
    assert.match(check({ trial: { ...ox.trial, target: 'packages/radar/src/stats.ts' } }), /stale or inconsistent/);
    assert.match(check({}, {}, { [ox.id]: { verdict: 'REJECT' } }), /rejected run/);
    const key = ox.receipt ?? '';
    const change = (patch: Record<string, unknown>) => check({}, { [key]: { ...data.benchmarks.receipts[key], ...patch } });
    assert.match(change({ grade: 'PRIMARY' }), /without measured evidence/);
    assert.match(change({ verdict: 'KEEP-IN-RADAR' }), /affirmative verdict/);
    assert.match(change({ n: 0 }), /missing sample count/);
    assert.match(change({ metrics: {} }), /trial-oxlint-tsgolint: Error: cases: required/);
    assert.match(change({ metrics: { ...metrics, misses: 1 } }), /stale or inconsistent/);
    assert.match(change({ inputsSha256: 'fake' }), /stale or inconsistent/);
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

  test('two-track radar: judgeSpike promotes clean 0-to-1 OSS spikes, blocks misses/infra, and --spike-queue surfaces parked candidates', (t) => {
    const ok = judgeSpike({ controlRuns: [{ code: 0, output: 'ok' }], plantedRuns: [caught], plantedExpect: /AssertionError/ });
    assert.equal(ok.verdict, 'SPIKE-PASS');
    assert.match(ok.reasons[0] ?? '', /1\/1 planted fault\(s\) caught/);
    const okNoPlanted = judgeSpike({ controlRuns: [{ code: 0, output: 'ok' }] });
    assert.equal(okNoPlanted.verdict, 'SPIKE-PASS');
    assert.match(okNoPlanted.reasons[0] ?? '', /live control run\(s\) verified/);
    assert.equal(judgeSpike({ controlRuns: [{ code: 0, output: 'ok' }], plantedRuns: [caught], plantedExpect: /NeverMatches/ }).verdict, 'REJECT');
    assert.equal(judgeSpike({ controlRuns: [{ code: 127, output: 'not found' }] }).verdict, 'INVALID');
    assert.equal(judgeSpike({ controlRuns: [{ code: 1, output: 'fail' }] }).verdict, 'REJECT');
    assert.equal(judgeSpike({ controlRuns: [{ code: 0, output: 'ok' }], plantedRuns: [{ code: 0, output: '' }] }).verdict, 'REJECT');

    const parsed = parseTrial('https://github.com/vercel-labs/agent-browser', {
      level: 'tool', revision: 'a'.repeat(40), license: 'Apache-2.0', target: 'toolchain:agent-browser',
      baseline: 'raw DOM dump', metric: 'snapshot bytes', stage: 'ui-verify', scope: 'spike',
    });
    assert.equal(parsed.trial.scope, 'spike');
    assert.equal(parsed.trial.target, 'toolchain:agent-browser');

    const sq = cliBase(['--spike-queue', '--json']);
    assert.equal(sq.status, 0, sq.stderr);
    const parsedSq = JSON.parse(sq.stdout) as { schema: string; total: number; candidates: Array<{ id: string; status: string; track: string; next: string }> };
    assert.equal(parsedSq.schema, 'siso.radar.spike-queue/1');
    assert.ok(parsedSq.total > 0);
    assert.equal(parsedSq.candidates.some((c) => c.id === 'agent-browser'), false, 'adopted spike must leave spike-queue');
    assert.equal(parsedSq.candidates[0]?.track, 'spike', '0-to-1 spikes sort ahead of bench replacements');
    assert.equal(parsedSq.candidates[0]?.status, 'CANDIDATE', 'CANDIDATE sorts ahead of RADAR within spike track');
    assert.match(parsedSq.candidates[0]?.next ?? '', /SPIKE-PASS/);
    const benchItem = parsedSq.candidates.find((c) => c.track === 'bench');
    assert.ok(benchItem !== undefined, 'incumbent bottleneck candidate must route to bench track');
    assert.match(benchItem.next, /5-run interleaved bench/);
    const sqText = cliBase(['--spike-queue']);
    assert.equal(sqText.status, 0, sqText.stderr);
    assert.match(sqText.stdout, /^spike\tCANDIDATE\t/m);
    assert.match(sqText.stdout, /^bench\t/m);

    // Spike track cannot bypass bench track when replacing an incumbent, and bench track cannot adopt on SPIKE-PASS.
    const dir = makeTmp(t, 'radar-spike-replaces-');
    cpSync(join(RADAR, 'candidates.json'), join(dir, 'candidates.json'));
    cpSync(join(RADAR, 'benchmarks.json'), join(dir, 'benchmarks.json'));
    cpSync(join(RADAR, 'floors.json'), join(dir, 'floors.json'));
    const doc = readJsonFile(join(dir, 'candidates.json')) as { candidates: Array<Record<string, unknown>> };
    const ab = doc.candidates.find((c) => c['id'] === 'agent-browser');
    assert.ok(ab);
    ab['replaces'] = 'siso-ui';
    writeFileSync(join(dir, 'candidates.json'), JSON.stringify(doc, null, 2));
    assert.match(checkRadar(dir, retired).join('\n'), /replacing "siso-ui" requires the bench track/);

    delete ab['replaces'];
    ab['adoptionTrack'] = 'bench';
    const bdoc = readJsonFile(join(dir, 'benchmarks.json')) as { receipts: Record<string, Record<string, unknown>> };
    const abRec = bdoc.receipts['spike-agent-browser'];
    assert.ok(abRec);
    abRec['provenance'] = 'bench/1';
    writeFileSync(join(dir, 'candidates.json'), JSON.stringify(doc, null, 2));
    writeFileSync(join(dir, 'benchmarks.json'), JSON.stringify(bdoc, null, 2));
    assert.match(checkRadar(dir, retired).join('\n'), /ADOPT needs a MEASURED receipt with an affirmative verdict/);
  });
});
