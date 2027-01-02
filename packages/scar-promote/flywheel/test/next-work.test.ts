import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextWork } from '../bin/siso-next-work.ts';
import type { Item, Opts } from '../bin/siso-next-work.ts';
import { inputsSha } from '../lib/util.ts';
import { DEFAULT_SIM, explore } from '../../../dst/index.ts';
import { reduce } from '../../../dst/demo-session-core.ts';
import type { Reducer } from '../../../dst/demo-session-core.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-next-work.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-nw-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const T = 'tree-1';
const NOW = '2026-12-09T10:00:00Z';
type Over = Record<string, unknown>;
const put = (file: string, data: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === 'string' ? data : `${JSON.stringify(data)}\n`);
};
const mutant = (id: string, status: string, over: Over = {}) => ({ id, invariant: 'm.ok', file: 'src/m.ts', status, tier: 'unit', durationMs: 200, ...over });

/** An all-clean repo and receipt dir; `over` replaces whole receipts (null deletes one). */
let n = 0;
function fixture(over: Record<string, unknown> = {}, repoOver: Record<string, unknown> = {}): { repo: string; receipts: string } {
  const repo = join(tmp, `r${n++}`);
  const receipts = join(repo, '.siso/receipts');
  put(join(repo, 'src/m.ts'), 'export const m = 1;\n');
  put(join(repo, 'INVARIANTS.json'), { invariants: [{ id: 'm.ok', module: 'm', statement: 's', harm: 2, door: { kind: 'contract', ref: 'x' } }] });
  const feature = { id: 'm.feature', module: 'm', kind: 'flow', title: 't', harm: 2, paths: ['src/*.ts'], verifier: 'node --test x', planted: ['M-1'] };
  put(join(repo, 'feature-map.json'), { version: 2, features: [feature] });
  put(join(repo, '.siso/receipts/features/m.feature.json'), { schema: 'siso.feature-receipt/2', feature: 'm.feature', verifier: 'node --test x',
    runs: [{ exit: 0, harnessOk: true, tests: 2 }, { exit: 0, harnessOk: true, tests: 2 }], inputs: inputsSha(repo, ['src/*.ts']),
    planted: { mutants: ['M-1'], killed: ['M-1'] } });
  for (const [f, d] of Object.entries(repoOver)) put(join(repo, f), d);
  const steps = [{ name: 'typecheck', ok: true, ms: 100 }, { name: 'test', ok: true, ms: 900 }];
  const base: Record<string, unknown> = {
    'check.json': { tree: T, runs: [1, 2, 3].map(() => ({ exit: 0, steps })) },
    'pass-k.json': { tree: T, ok: true, runs: 3, quarantine: [] },
    'audit.json': { tree: T, tier: 'T3', hard: 0, soft: 0, findings: [], ratchet: { regressions: [] } },
    'every-test-runs.json': { tree: T, orphans: [] },
    'mutants-ledger.json': { tree: T, K: ['M-1', 'M-2', 'M-3'], error: [], mutants: ['M-1', 'M-2', 'M-3'].map((id) => mutant(id, 'KILLED')) },
    'seeds.json': { tree: T, schema: 'bedrock.seeds/1', freshRuns: 2000, failures: 0, failing: [] },
    ...over,
  };
  for (const [name, data] of Object.entries(base)) if (data !== null) put(join(receipts, name), data);
  return { repo, receipts };
}
const opts = (f: { repo: string; receipts: string }, o: Partial<Opts> = {}): Opts => ({
  repo: f.repo, receipts: f.receipts, tree: T, now: NOW, attempts: null, mu: null, lambda: null, share: 0.25, consumers: 1, limit: 20, only: null, ...o,
});
const run = (f: { repo: string; receipts: string }, o: Partial<Opts> = {}) => {
  const r = nextWork(opts(f, o));
  return { ...r, queue: r.out['queue'] as Item[], held: r.out['held'] as { id: string; why: string }[], state: r.out['state'] };
};
const ledgerWith = (...extra: unknown[]) => ({ tree: T, K: ['M-1', 'M-2', 'M-3'], error: [],
  mutants: [...['M-1', 'M-2', 'M-3'].map((id) => mutant(id, 'KILLED')), ...extra] });
const radar = (...c: [string, string][]) => ({
  candidates: c.map(([id, stage]) => ({ id, trial: { stage, target: 'packages/test/example.ts' }, measuredAt: null })) });
const cli = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

describe('siso-next-work: the six planted-bug bar tests (FABLE-2 §5.5)', () => {
  it('(1) the same inputs twice give byte-identical output', () => {
    const f = fixture({ 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) });
    const a = cli('--repo', f.repo, '--tree', T, '--now', NOW, '--json');
    const b = cli('--repo', f.repo, '--tree', T, '--now', NOW, '--json');
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout, b.stdout);
    assert.ok(a.stdout.length > 200);
  });
  it('(2) one stale receipt gives exit 1, state blocked and no non-R0 item', () => {
    const f = fixture({ 'pass-k.json': { tree: 'tree-0', ok: true }, 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) });
    const r = run(f);
    assert.equal(r.exit, 1);
    assert.equal(r.state, 'blocked');
    assert.deepEqual(r.queue.map((i) => i.id), ['R0:refresh:pass-k.json']);
    assert.ok(r.queue.every((i) => i.class === 'R0'));
    assert.deepEqual(run(f, { only: ['R3'] }).queue, r.queue);
    const capped = run(f, { only: ['R3'], batch: 0 });
    assert.equal(capped.exit, 1);
    assert.deepEqual(capped.queue, []);
    assert.deepEqual(capped.held, [{ id: 'R0:refresh:pass-k.json', why: 'intake-cap' }]);
    assert.equal(cli('--repo', f.repo, '--tree', T, '--now', NOW).status, 1);
  });
  it('(3) an all-clean fixture gives idle, exit 0', () => {
    const r = run(fixture());
    assert.equal(r.state, 'idle');
    assert.equal(r.exit, 0);
    assert.deepEqual(r.queue, []);
  });
  it('(4) a key with 2 rejected attempts is held parked×2; an accepted key drops out (fixed point -> idle)', () => {
    const f = fixture({ 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) });
    const first = run(f).queue[0];
    assert.equal(first?.id, 'R3:kill-mutant:M-9');
    const attempts = join(f.repo, 'attempts.jsonl');
    put(attempts, [1, 2].map(() => JSON.stringify({ key: first?.key, verdict: 'rejected' })).join('\n'));
    const parked = run(f, { attempts });
    assert.deepEqual(parked.held, [{ id: 'R3:kill-mutant:M-9', why: 'parked×2' }]);
    assert.equal(parked.state, 'idle');
    put(attempts, JSON.stringify({ key: first?.key, verdict: 'rejected' }));
    assert.equal(run(f, { attempts }).queue[0]?.attempts, 1, 'one rejection still queues');
    put(attempts, JSON.stringify({ key: first?.key, verdict: 'accepted' }));
    const done = run(f, { attempts });
    assert.equal(done.state, 'idle');
    assert.deepEqual(done.held, []);
  });
  it('(5) four untested candidates give no scout; three open it', () => {
    const four = run(fixture({ 'radar.json': radar(['a', 'typecheck'], ['b', 'typecheck'], ['c', 'typecheck'], ['d', 'typecheck']) }));
    assert.ok(!four.queue.some((i) => i.action === 'scout'));
    assert.ok(four.held.some((h) => h.id === 'R7:scout' && h.why.startsWith('scout-shut untested=4')));
    const three = run(fixture({ 'radar.json': radar(['a', 'typecheck'], ['b', 'typecheck'], ['c', 'typecheck']) }));
    assert.ok(three.queue.some((i) => i.action === 'scout'));
  });
  it('(6) a speed candidate on a stage with f < 0.2 is held not-bottleneck; on the top stage it is benched', () => {
    const r = run(fixture({ 'radar.json': radar(['tsgo', 'typecheck'], ['fast-test', 'test']) }));
    assert.deepEqual(r.held.find((h) => h.id === 'R4:bench:tsgo'), { id: 'R4:bench:tsgo', why: 'not-bottleneck f=0.100' });
    assert.ok(r.queue.some((i) => i.id === 'R4:bench:fast-test'));
  });
  it('routes the registry itself, ignores resolved and unsafe ids, and never executes a scout command', () => {
    const trial = { stage: 'test', target: 'packages/bench/runner.ts' };
    const candidates = [
      { id: 'untested', status: 'CANDIDATE', trial, replay: 'arbitrary command' },
      { id: 'retired', status: 'REJECT', trial }, { id: 'done', status: 'ADOPT', trial },
      { id: 'measured', status: 'RADAR', trial, receipt: 'trial-measured' },
      { id: 'needs-test', status: 'CANDIDATE', bottleneck: null }, { id: 'bad;exit', trial },
    ];
    for (const f of [fixture({}, { 'packages/radar/candidates.json': { candidates } }), fixture({ 'radar.json': { candidates } })]) {
      const { queue, held } = run(f);
      const bench = queue.filter(i => i.class === 'R4');
      assert.deepEqual(bench.map(i => i.verify), ['npm run radar -- --trial untested']);
      assert.deepEqual(bench[0]?.paths, [trial.target]);
      assert.ok(queue.some(i => i.id === 'R6:build-falsifier:needs-test'));
      assert.ok(held.some(i => i.why === 'invalid candidate id'));
    }
  });
  it('(6b) even the top stage is held when its share is below 0.2 (six equal stages: f = 0.167)', () => {
    const steps = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, ok: true, ms: 100 }));
    const r = run(fixture({ 'check.json': { tree: T, runs: [1, 2, 3].map(() => ({ exit: 0, steps })) }, 'radar.json': radar(['faster-a', 'a']) }));
    assert.deepEqual(r.held.find((h) => h.id === 'R4:bench:faster-a'), { id: 'R4:bench:faster-a', why: 'not-bottleneck f=0.167' });
    assert.ok(!r.queue.some((i) => i.class === 'R4'));
  });
});

describe('siso-next-work: classes, order and caps', () => {
  it('a missing required receipt is an R0 refresh naming its producer, never an empty all-clear', () => {
    const r = run(fixture({ 'seeds.json': null }));
    assert.equal(r.exit, 1);
    assert.match(r.queue[0]?.verify ?? '', /dst-explore/);
  });
  it('a red check, an expired loan, an orphan test and a mutant ERROR are R0', () => {
    const r = run(fixture({
      'check.json': { tree: T, runs: [{ exit: 1, steps: [] }] },
        'pass-k.json': { tree: T, ok: true, quarantine: [{ test: 'a.test.ts', expires: '2026-12-01' }] },
      'every-test-runs.json': { tree: T, orphans: ['x.test.ts'] }, 'mutants-ledger.json': { ...ledgerWith(), error: ['M-7'] },
    }));
    assert.deepEqual(r.queue.map((i) => i.id).toSorted(), ['R0:fix-hard:check-red-on-base', 'R0:fix-sensor:M-7', 'R0:repay-loan:a.test.ts',
      'R0:wire-test:x.test.ts']);
    // The curator gate reads moves; only a K item names its target, the mutant to kill.
    assert.deepEqual(r.queue.map((i) => `${i.id} ${i.moves} ${i.accept.moves} ${i.target ?? '-'}`).toSorted(), [
      'R0:fix-hard:check-red-on-base V V -', 'R0:fix-sensor:M-7 K K M-7', 'R0:repay-loan:a.test.ts E E -', 'R0:wire-test:x.test.ts E E -']);
  });
  it('a failing seed from the explorer is the first R1 item, with its replay command', () => {
    const buggy: Reducer = (s, c) => {
      const st = reduce(s, c);
      return c.kind === 'start-private' && st.outcome === 'applied'
        ? { ...st, session: { ...st.session, rooms: s.rooms.map((r) => (r.id === c.room ? { ...r, mode: 'private' as const } : r)) } } : st;
    };
    const seeds = explore(300, 1, { ...DEFAULT_SIM, reducer: buggy }, T);
    const r = run(fixture({ 'seeds.json': seeds, 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) }));
    assert.equal(r.queue[0]?.class, 'R1');
    assert.equal(r.queue[0]?.action, 'regress-seed');
    assert.match(r.queue[0]?.verify ?? '', /^BEDROCK_DST_SEED=\d+ /);
    assert.ok(seeds.failing.length >= 1);
    assert.deepEqual(r.queue.map((i) => i.class), [...seeds.failing.map(() => 'R1'), 'R3']);
  });
  it('inside a class: weight x 1000 / cost, then id; harm comes from INVARIANTS.json', () => {
    const r = run(fixture({ 'mutants-ledger.json': ledgerWith(mutant('M-b', 'SURVIVED', { durationMs: 100 }), mutant('M-a', 'SURVIVED', { durationMs: 100 }),
      mutant('M-c', 'SURVIVED', { durationMs: 50 })) }));
    assert.deepEqual(r.queue.map((i) => i.id), ['R3:kill-mutant:M-c', 'R3:kill-mutant:M-a', 'R3:kill-mutant:M-b']);
    assert.equal(r.queue[0]?.weight, 2);
    assert.match(r.queue[0]?.verify ?? '', /--only M-c/);
  });
  it('rho >= 0.8 moves R4 to right after R0; the intake cap is floor(share x mu)', () => {
    const f = fixture({ 'radar.json': radar(['fast-test', 'test']), 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) });
    assert.deepEqual(run(f).queue.map((i) => i.class), ['R3', 'R4']);
    assert.deepEqual(run(f, { mu: 10, lambda: 9 }).queue.map((i) => i.class), ['R4', 'R3']);
    assert.equal(run(f, { mu: 4, lambda: 1 }).queue.length, 1);
  });
  it('M2: intake is never uncapped, what waits is held in sight, rho >= 1 is drain-only, a fresh checkout gets .siso/receipts', () => {
    const survivors = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => mutant(`M-${x}`, 'SURVIVED'));
    const f = fixture({ 'radar.json': radar(['fast-test', 'test']), 'mutants-ledger.json': ledgerWith(...survivors) });
    const capped = run(f);
    assert.equal(capped.queue.length, 5, 'no --mu: the default batch of 5, not all 8');
    assert.deepEqual(capped.held.filter((h) => h.why === 'intake-cap').map((h) => h.id), ['R3:kill-mutant:M-f', 'R3:kill-mutant:M-g', 'R4:bench:fast-test']);
    assert.match(String(capped.out['notes']), /no --mu: intake capped at 5/);
    assert.equal(run(f, { batch: 2 }).queue.length, 2);
    const drained = run(f, { mu: 10, lambda: 22 });
    assert.equal(drained.state, 'drain');
    assert.deepEqual(drained.queue.map((i) => i.id), ['R4:bench:fast-test'], 'only work that adds no merge');
    assert.equal(drained.held.filter((h) => h.why === 'drain-only rho=2.20').length, 7);
    assert.equal(run(f, { mu: 10, lambda: 9 }).state, 'work', 'rho 0.9 still admits');
    const fresh = join(tmp, 'fresh');
    mkdirSync(fresh);
    const r = cli('--repo', fresh, '--tree', T, '--now', NOW);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /^blocked: 1\. R0:refresh:/);
    assert.ok(existsSync(join(fresh, '.siso/receipts')));
  });
  it('a stale feature receipt (inputs hash moved) raises prove-feature; an invariant with < 3 mutants raises plant-mutants', () => {
    const f = fixture({ 'mutants-ledger.json': { tree: T, K: ['M-1'], error: [], mutants: [mutant('M-1', 'KILLED')] } });
    put(join(f.repo, 'src/m.ts'), 'export const m = 2;\n');
    assert.deepEqual(run(f).queue.map((i) => i.id), ['R3:plant-mutants:m.ok', 'R3:prove-feature:m.feature']);
  });
  it('R5 needs a licence; serial-Δ waits behind the release batch; assumptions route to R1, R2, R6 or H', () => {
    const soft = { tree: T, tier: 'T3', hard: 0, findings: [{ rule: 'long-fn', file: 'src/m.ts', module: 'm', severity: 'soft' },
      { rule: 'x', file: 'q.ts', module: 'q', severity: 'soft' }] };
    const r = run(fixture({ 'audit.json': soft }));
    assert.deepEqual(r.queue.map((i) => i.id), ['R5:fix-soft:long-fn:src/m.ts']);
    assert.deepEqual(r.held, [{ id: 'R5:fix-soft:x:q.ts', why: 'no-licence' }]);
    const capped = run(fixture({ 'audit.json': soft, 'release.json': { tree: T, commitsAhead: 1200, cap: 50 } }));
    assert.ok(capped.held.some((h) => h.why === 'release-batch'));
    const assumptions = { assumptions: [
      { id: 'A1', status: 'FALSIFIED', dependents: ['x'], falsifierCmd: 'f1' }, { id: 'A2', status: 'OPEN', dependents: [] },
      { id: 'A3', status: 'UNMEASURED', dependents: ['y'], reviewBy: '2027-03-01', falsifierCmd: 'f3' }, { id: 'A4', needs: 'a real recording',
        dependents: ['z'] },
    ] };
    const a = run(fixture({}, { 'ASSUMPTIONS.json': assumptions }));
    assert.deepEqual(a.queue.map((i) => i.id), ['R1:resolve-falsified:A1', 'R2:retire-row:A2', 'R6:build-falsifier:A3']);
    assert.deepEqual(a.out['human'], [{ id: 'H:assumption:A4', needs: 'a real recording' }]);
  });
  it('a referenced assumption expires strictly after its review deadline', () => {
    const assumptions = [{ id: 'A1', status: 'OPEN', reviewBy: '2026-12-09', dependents: ['consumer'] }];
    const f = fixture({}, { 'ASSUMPTIONS.json': { assumptions } });
    assert.deepEqual(run(f, { now: '2026-12-09T00:00:00Z' }).queue, []);
    assert.deepEqual(run(f, { now: '2026-12-09T00:00:00.001Z' }).queue.map((i) => i.id), ['R2:retire-row:A1']);
  });
  it('17 assumptions without dependents stay visible and leave all five slots for actionable work', () => {
    const assumptions = Array.from({ length: 17 }, (_, i) => ({ id: `A${String(i + 1).padStart(2, '0')}`, status: 'UNMEASURED' }));
    const survivors = ['a', 'b', 'c', 'd', 'e'].map((id) => mutant(id, 'SURVIVED'));
    const f = fixture({ 'mutants-ledger.json': ledgerWith(...survivors) }, { 'ASSUMPTIONS.json': { assumptions } });
    const r = run(f);
    assert.deepEqual(r.queue.map((i) => i.id), survivors.map((m) => `R3:kill-mutant:${m.id}`));
    assert.deepEqual(r.held, assumptions.map(({ id }) => ({ id: `R6:check-dependents:${id}`, why: 'unknown-dependents' })));
    const filtered = run(f, { only: ['R2'] });
    assert.deepEqual(filtered.queue, []);
    assert.deepEqual(filtered.held, r.held);
  });
  it('expiry and falsification cannot resolve malformed dependents or displace human work', () => {
    const unknown = [null, 'x', {}, [false], [''], ['x', '  '], ['x', null]].map((dependents, i) => ({
      id: `U${i}`, dependents, status: 'FALSIFIED', reviewBy: '2026-12-01',
    }));
    const assumptions = [...unknown, { id: 'H', needs: 'a measurement' }];
    const r = run(fixture({}, { 'ASSUMPTIONS.json': { assumptions } }));
    assert.deepEqual(r.queue, []);
    assert.deepEqual(r.held, unknown.map(({ id }) => ({ id: `R6:check-dependents:${id}`, why: 'unknown-dependents' })));
    assert.deepEqual(r.out['human'], [{ id: 'H:assumption:H', needs: 'a measurement' }]);
  });
  it('all human items stay visible without truncation and idle notes open human or held obligations', () => {
    const assumptions = [1, 2, 3, 4].map((i) => ({ id: `H${i}`, needs: `human step ${i}` }));
    const r = run(fixture({}, { 'ASSUMPTIONS.json': { assumptions } }));
    assert.equal(r.state, 'idle');
    assert.equal((r.out['counts'] as Record<string, number>)['H'], 4);
    assert.equal((r.out['human'] as unknown[]).length, 4);
    assert.match(String(r.out['notes']), /idle queue with 4 human and 0 held item\(s\) still open/);
    const clean = run(fixture());
    assert.doesNotMatch(String(clean.out['notes']), /idle queue with/);
    const softTwo = [{ rule: 'b', file: 'b.ts', module: 'q', severity: 'soft' }, { rule: 'a', file: 'a.ts', module: 'q', severity: 'soft' }];
    const heldOnly = run(fixture({ 'audit.json': { tree: T, tier: 'T3', hard: 0, findings: softTwo } }));
    assert.equal(heldOnly.state, 'idle');
    assert.match(String(heldOnly.out['notes']), /idle queue with 0 human and 2 held item\(s\) still open/);
    assert.deepEqual(heldOnly.held.map((h) => h.id), ['R5:fix-soft:a:a.ts', 'R5:fix-soft:b:b.ts']);
    const drained = run(fixture({ 'mutants-ledger.json': ledgerWith(mutant('M-9', 'SURVIVED')) }), { mu: 1, lambda: 2 });
    assert.match(String(drained.out['notes']), /drain-only/);
  });
  it('usage and unreadable inputs exit 2', () => {
    assert.equal(cli('--repo', tmp).status, 2);
    assert.equal(cli('--repo', join(tmp, 'nope'), '--tree', T).status, 2);
    assert.equal(cli('--tree', T, '--repo', fixture().repo, '--now', 'yesterday').status, 2);
  });
});
