import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mainAblate, mainCalibrate, mainFalsify, mainProject } from '../src/cli.ts';
import { detectConflicts } from '../src/conflicts.ts';
import { CANARY, runFalsifiers } from '../src/falsify.ts';
import { calibrate, metrics, parsePairs, type Pair } from '../src/judge-calibrate.ts';
import { buildProjection, runProject } from '../src/project.ts';
import { GQ_ID, loadRegistry, normalize } from '../src/registry.ts';
import { ablate, parseRuns, type Arm, type Run } from '../src/skill-ablate.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../../../../test-support/support.ts';

function run(
  fn: (argv: readonly string[], io: { out: { write(s: string): unknown }; err: { write(s: string): unknown } }) => number,
  argv: string[],
): { code: number; out: string; err: string } {
  let out = ''; let err = '';
  const code = fn(argv, { out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
  return { code, out, err };
}
const flat = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `${id} title`, question: 'q?', state: 'scoped', review_due_at: '2027-01-31', falsifiers: ['f1'], ...extra,
});
type Files = Parameters<typeof put>[1];
const REG = (extra: Files = {}): Files => ({
  'GOD-QUESTIONS/registry/GQ-001.json': flat('GQ-001'), 'GOD-QUESTIONS/registry/GQ-023.json': flat('GQ-023'), ...extra,
});

describe('registry', () => {
  test('ID grammar covers GQ-023, GQ-SWE-06 and GQ-ACME-ARCH, and rejects junk', () => {
    for (const ok of ['GQ-023', 'GQ-SWE-06', 'GQ-ACME-ARCH']) assert.ok(GQ_ID.test(ok), ok);
    for (const bad of ['gq-023', 'GQ-', 'Q-023', 'GQ-023 ']) assert.equal(GQ_ID.test(bad), false, bad);
  });
  test('normalizes both record shapes', () => {
    const work = normalize('w.json', {
      name: 'GQ-009 · Observatory',
      research_contract: {
        question_id: 'GQ-009', question: 'why?', state: 'researching', falsifiers: ['a', 'b'],
        program: { freshness: { review_due_at: '2026-08-17' } },
      },
    });
    assert.deepEqual(
      [work?.id, work?.title, work?.state, work?.falsifiers.length, work?.reviewDueAt],
      ['GQ-009', 'Observatory', 'researching', 2, '2026-08-17'],
    );
    assert.equal(normalize('x.json', { name: 'no id' }), null);
  });
  test('the shipped registry loads: 5 kept questions, each with a falsifier and a review date', () => {
    const reg = loadRegistry(join(KIT_ROOT, 'GOD-QUESTIONS/registry'));
    assert.deepEqual(reg.records.map((r) => r.id), ['GQ-001', 'GQ-004', 'GQ-006', 'GQ-012', 'GQ-023']);
    assert.deepEqual(reg.errors, []);
    for (const r of reg.records) assert.ok(r.falsifiers.length >= 2 && r.reviewDueAt, r.id);
    assert.deepEqual(detectConflicts(reg.records), { conflicts: [], warnings: [] });
  });
  test('a missing dir and invalid JSON are reported, not thrown', (t) => {
    assert.equal(loadRegistry('/nonexistent-gq-dir').missing, true);
    const d = makeTmp(t);
    put(d, { 'GQ-001.json': '{nope', 'notes.json': { hello: 1 } });
    const reg = loadRegistry(d);
    assert.match(reg.errors.join(), /GQ-001\.json: invalid JSON/);
    assert.deepEqual(reg.skipped, ['notes.json']);
  });
});

describe('conflicts (RED on plants)', () => {
  test('one ID in two files is a conflict', (t) => {
    const d = makeTmp(t);
    put(d, { 'reg/GQ-011.json': flat('GQ-011', { title: 'Compute allocation' }), 'reg/GQ-011-erdos.json': flat('GQ-011', { title: 'Erdos problems' }) });
    const { conflicts } = detectConflicts(loadRegistry(join(d, 'reg')).records);
    assert.ok(conflicts.some((c) => c.kind === 'duplicate-id' && /Compute allocation.*Erdos problems|Erdos problems.*Compute allocation/.test(c.detail)));
    assert.ok(conflicts.some((c) => c.kind === 'filename-id-mismatch'));
  });
  test('warnings, not failures: no falsifier, no review date, missing merge target', () => {
    const recs = [normalize('GQ-001.json', { id: 'GQ-001', title: 't', merge_into: 'GQ-999' })];
    const w = detectConflicts(recs.filter((r) => r !== null)).warnings.map((x) => x.kind).toSorted();
    assert.deepEqual(w, ['merge-target-missing', 'no-falsifier', 'no-review-date']);
  });
});

describe('projection is built on demand, deterministic, and never committed', () => {
  test('same registry bytes give the same projection bytes', () => {
    const reg = loadRegistry(join(KIT_ROOT, 'GOD-QUESTIONS/registry'));
    assert.deepEqual(buildProjection(reg), buildProjection(loadRegistry(join(KIT_ROOT, 'GOD-QUESTIONS/registry'))));
    assert.match(
      buildProjection(reg)['INDEX.md'] ?? '',
      /\| GQ-023 \| Cost per accepted change \(North Star\) \| measuring \| 2 \| 2027-01-31 \| GQ-023\.json \|/,
    );
  });
  test('writes into the build folder; --check writes nothing', (t) => {
    const d = makeTmp(t);
    put(d, REG());
    const chk = runProject({ registryDir: join(d, 'GOD-QUESTIONS/registry'), outDir: join(d, '.out/gq'), check: true, repoRoot: d });
    assert.equal(chk.code, 0);
    assert.equal(existsSync(join(d, '.out')), false);
    const wr = runProject({ registryDir: join(d, 'GOD-QUESTIONS/registry'), outDir: join(d, '.out/gq'), repoRoot: d });
    assert.equal(wr.code, 0);
    assert.ok(existsSync(join(d, '.out/gq/INDEX.md')) && existsSync(join(d, '.out/gq/MANIFEST.json')));
  });
  test('RED: refuses to project into GOD-QUESTIONS/ or docs/generated (a committed copy is a second registry)', (t) => {
    const d = makeTmp(t);
    put(d, REG());
    for (const out of ['GOD-QUESTIONS', 'GOD-QUESTIONS/registry', 'docs/generated/gq']) {
      const r = runProject({ registryDir: join(d, 'GOD-QUESTIONS/registry'), outDir: join(d, out), repoRoot: d });
      assert.equal(r.code, 2, out);
      assert.match(r.messages.join(), /built on demand/);
    }
  });
  test('RED: a duplicate id refuses to project (exit 1)', (t) => {
    const d = makeTmp(t);
    put(d, REG({ 'GOD-QUESTIONS/registry/GQ-001-dup.json': flat('GQ-001') }));
    const r = run(mainProject, ['--registry', join(d, 'GOD-QUESTIONS/registry'), '--out', join(d, '.out/gq'), '--root', d]);
    assert.equal(r.code, 1);
    assert.match(r.err, /CONFLICT \[duplicate-id\]/);
    assert.match(r.err, /Fix: .*\nSee: /s);
    assert.equal(existsSync(join(d, '.out')), false);
  });
  test('exit 2 on a missing registry or missing flag', () => {
    assert.equal(run(mainProject, ['--registry', '/nonexistent-gq-dir']).code, 2);
    assert.equal(run(mainProject, []).code, 2);
    assert.equal(run(mainProject, ['--wat']).code, 2);
  });
});

describe('falsifiers: 0 survives, 1 FALSIFIED, 2 unmeasurable', () => {
  const env = (d: string, today = '2026-12-09') => ({ registryDir: join(d, 'GOD-QUESTIONS/registry'), gqDir: join(d, 'GOD-QUESTIONS'), today });
  test('GREEN on the shipped tree', () => {
    const r = runFalsifiers(['all'], { registryDir: join(KIT_ROOT, 'GOD-QUESTIONS/registry'), gqDir: join(KIT_ROOT, 'GOD-QUESTIONS'), today: '2026-12-09' });
    assert.deepEqual(r.results.map((x) => [x.id, x.code]), [['gq-id-conflict', 0], ['gq-006-stale-review', 0], ['gq-009-single-registry', 0]]);
    assert.equal(r.code, 0);
  });
  test('RED: a stale review date is FALSIFIED (1); the same registry earlier is fine', (t) => {
    const d = makeTmp(t);
    put(d, REG());
    assert.equal(runFalsifiers(['gq-006-stale-review'], env(d, '2027-02-01')).code, 1);
    assert.equal(runFalsifiers(['gq-006-stale-review'], env(d, '2027-01-31')).code, 0);
  });
  test('RED: a committed INDEX.md or a second registry is FALSIFIED (1)', (t) => {
    const d = makeTmp(t);
    put(d, REG({ 'GOD-QUESTIONS/INDEX.md': '# index', 'GOD-QUESTIONS/old/GQ-009.json': flat('GQ-009'), 'GOD-QUESTIONS/GQ-099.json': flat('GQ-099') }));
    const r = runFalsifiers(['gq-009-single-registry'], env(d));
    assert.equal(r.code, 1);
    assert.match(r.results[0]?.detail ?? '', /INDEX\.md.*committed projection/);
    assert.match(r.results[0]?.detail ?? '', /old\/ \(a second directory/);
    assert.match(r.results[0]?.detail ?? '', /GQ-099\.json \(GQ records outside registry/);
  });
  test('a directory with a JSON suffix is reported as a second registry without reading it as a file', t => {
    const dir = makeTmp(t);
    put(dir, REG({ 'GOD-QUESTIONS/archive.json/GQ-023.json': flat('GQ-023') }));
    assert.equal(runFalsifiers(['gq-009-single-registry'], env(dir)).code, 1);
  });
  test('only paired MGQ candidate IDs can coexist with the active registry', t => {
    const dir = makeTmp(t), base = 'GOD-QUESTIONS/moonshot-pack/';
    const check = (bank: string, context: Files[string], extra: Files = {}) => {
      put(dir, REG({ [base + 'README.md']: 'candidates', [base + 'moonshot-questions.jsonl']: bank, [base + 'context.json']: context, ...extra }));
      return runFalsifiers(['gq-009-single-registry'], env(dir)).code;
    };
    const row = '{"id":"MGQ-001"}', context = { 'MGQ-001': {} };
    assert.equal(check(row, context), 0);
    assert.equal(check('bad', context), 1);
    assert.equal(check(row, []), 1);
    assert.equal(check(row, { 'MGQ-002': {} }), 1);
    assert.equal(check(row, { ...context, 'MGQ-002': {} }), 1);
    assert.equal(check(row + '\n' + row, context), 1);
    assert.equal(check('{"id":"GQ-001"}', { 'GQ-001': {} }), 1);
    assert.equal(check(row, context, { [base + 'GQ-023.json']: flat('GQ-023') }), 1);
  });
  test('the moonshot pack stays a canary: at most CANARY.rows rows and CANARY.bytes bytes, exactly at the boundary', t => {
    const dir = makeTmp(t), base = 'GOD-QUESTIONS/moonshot-pack/';
    const pack = (n: number, pad = 0) => {
      const ids = Array.from({ length: n }, (_, i) => 'MGQ-' + String(i + 1).padStart(3, '0'));
      const bank = ids.map((id, i) => JSON.stringify({ id, note: i === 0 ? 'x'.repeat(pad) : '' })).join('\n');
      const context = JSON.stringify(Object.fromEntries(ids.map(id => [id, {}])));
      put(dir, REG({ [base + 'README.md']: 'canary', [base + 'moonshot-questions.jsonl']: bank, [base + 'context.json']: context }));
      return { size: Buffer.byteLength(bank) + Buffer.byteLength(context), run: () => runFalsifiers(['gq-009-single-registry'], env(dir)) };
    };
    assert.equal(CANARY.rows, 16);
    assert.equal(CANARY.bytes, 20_480);
    assert.equal(pack(CANARY.rows).run().code, 0);
    const over = pack(CANARY.rows + 1).run();
    assert.equal(over.code, 1);
    assert.match(over.results[0]?.detail ?? '', /moonshot-pack\/ \(a second directory beside registry\/\)/);
    const edge = pack(1).size;
    assert.equal(pack(1, CANARY.bytes - edge).run().code, 0);
    assert.equal(pack(1, CANARY.bytes - edge + 1).run().code, 1);
  });
  test('unmeasurable is 2, never 0: missing registry, bad date, no review date, unknown id', (t) => {
    const d = makeTmp(t);
    assert.equal(runFalsifiers(['gq-id-conflict'], env(d)).code, 2);
    put(d, REG());
    assert.equal(runFalsifiers(['gq-006-stale-review'], env(d, 'tomorrow')).code, 2);
    put(d, { 'GOD-QUESTIONS/registry/GQ-050.json': { id: 'GQ-050', title: 'undated', falsifiers: ['f'] } });
    assert.equal(runFalsifiers(['gq-006-stale-review'], env(d)).code, 2);
    assert.equal(runFalsifiers(['nope'], env(d)).code, 2);
  });
  test('CLI --json emits siso.gq.falsify/1 and carries the worst exit code', (t) => {
    const d = makeTmp(t);
    put(d, REG());
    const r = run(mainFalsify, ['--gq-dir', join(d, 'GOD-QUESTIONS'), '--today', '2028-01-01', '--json']);
    assert.equal(r.code, 1);
    assert.equal((JSON.parse(r.out) as { schema: string }).schema, 'siso.gq.falsify/1');
  });
});

describe('judge calibration: FABLE-2 bar (n >= 73, kappa >= 0.90, bound to a judge model and prompt hash)', () => {
  /** n pairs, `wrong` of them disagreeing, half human-pass; deterministic. */
  const pairs = (n: number, wrong: number): Pair[] => Array.from({ length: n }, (_, i) => {
    const human = i % 2 === 0;
    return { id: `p${i}`, humanPass: human, judgePass: i < wrong ? !human : human };
  });
  const file = (p: Pair[], over: Partial<{ judgeModel: string; promptHash: string }> = {}) => (
    { judgeModel: 'judge-model-a', promptHash: 'sha256:abc', pairs: p, ...over }
  );
  test('the bar is the FABLE-2 bar', () => {
    const c = calibrate(file(pairs(80, 0)));
    assert.deepEqual([c.thresholds.minSamples, c.thresholds.minKappa], [73, 0.9]);
  });
  test('GREEN: 80 pairs, 2 disagreements (kappa 0.95)', () => {
    const c = calibrate(file(pairs(80, 2)));
    assert.equal(c.accepted, true, c.reasons.join());
    assert.equal(c.metrics.kappa, 0.95);
    assert.ok((c.metrics.kappaLowerBound ?? 0) >= 0.8);
  });
  test('RED: 72 pairs is one short, however good they are', () => {
    const c = calibrate(file(pairs(72, 0)));
    assert.equal(c.accepted, false);
    assert.match(c.reasons.join(), /only 72 labelled pair\(s\); need >= 73/);
  });
  test('RED: kappa 0.85 on 80 pairs (v0.2 would have passed it at n=20)', () => {
    const c = calibrate(file(pairs(80, 6)));
    assert.equal(c.accepted, false);
    assert.match(c.reasons.join(), /kappa 0\.85 < 0\.9/);
    assert.equal(
      calibrate(file(pairs(20, 2)), { minSamples: 20, minKappa: 0.8, minMcc: 0.8, minKappaLowerBound: 0 }).accepted,
      true,
      'the old bar still passes 20 pairs at kappa 0.8 when relaxed explicitly',
    );
  });
  test('RED: unbound receipt (no judge model, no prompt hash)', () => {
    const c = calibrate(file(pairs(80, 0), { judgeModel: '', promptHash: ' ' }));
    assert.equal(c.accepted, false);
    assert.match(c.reasons.join(), /judge model id/);
    assert.match(c.reasons.join(), /prompt hash/);
  });
  test('RED: a constant judge has undefined kappa and MCC', () => {
    const c = calibrate(file(Array.from({ length: 80 }, (_, i) => ({ humanPass: i % 2 === 0, judgePass: true }))));
    assert.equal(c.accepted, false);
    assert.equal(c.metrics.mcc, null);
    assert.match(c.reasons.join(), /MCC undefined/);
  });
  test('high self-consistency is reported and never rescues a bad judge', () => {
    const p = pairs(80, 20).map((r) => Object.assign({}, r, { judgeRun2Pass: r.judgePass }));
    const c = calibrate(file(p));
    assert.equal(c.accepted, false);
    assert.equal(c.metrics.selfConsistency, 1);
    assert.match(c.reasons.join(), /NatWest/);
  });
  const cell = (n: number, humanPass: boolean, judgePass: boolean): Pair[] => Array.from({ length: n }, () => ({ humanPass, judgePass }));
  test('metrics are exact on a known 2x2', () => {
    const m = metrics([...cell(40, true, true), ...cell(10, false, true), ...cell(10, true, false), ...cell(40, false, false)]);
    assert.deepEqual([m.tp, m.fp, m.fn, m.tn, m.agreement, m.kappa, m.mcc], [40, 10, 10, 40, 0.8, 0.6, 0.6]);
  });
  test('parsePairs accepts an array, a wrapped object and JSON lines, and rejects bad rows', () => {
    assert.equal(parsePairs('[{"humanPass":true,"judgePass":true}]').pairs.length, 1);
    assert.equal(parsePairs('{"judgeModel":"m","promptHash":"h","pairs":[{"humanPass":true,"judgePass":false}]}').judgeModel, 'm');
    assert.equal(parsePairs('{"humanPass":true,"judgePass":true}\n{"humanPass":false,"judgePass":false}').pairs.length, 2);
    assert.throws(() => parsePairs(''), /empty/);
    assert.throws(() => parsePairs('[{"humanPass":"yes","judgePass":true}]'), /must be booleans/);
    assert.throws(() => parsePairs('[{"id":"a","humanPass":true,"judgePass":true},{"id":"a","humanPass":true,"judgePass":true}]'), /duplicate id/);
  });
  test('CLI exit codes: 0 accepted, 1 refused, 2 bad input', (t) => {
    const d = makeTmp(t);
    put(d, { 'good.json': file(pairs(80, 2)), 'bad.json': file(pairs(80, 20)) });
    assert.equal(run(mainCalibrate, [join(d, 'good.json')]).code, 0);
    assert.equal(run(mainCalibrate, [join(d, 'bad.json')]).code, 1);
    assert.equal(run(mainCalibrate, [join(d, 'nope.json')]).code, 2);
    assert.equal(run(mainCalibrate, []).code, 2);
  });
});

describe('skill ablation: three arms, three replicates, a prune rule fixed in advance', () => {
  const mk = (
    rates: Record<Arm, (c: number, r: number) => boolean>,
    tokens: Record<Arm, number> = { full: 3000, domain: 1500, minimal: 500 },
    cases = 4, reps = 3,
  ): Run[] => {
    const out: Run[] = [];
    for (let c = 0; c < cases; c++) {
      for (const arm of ['full', 'domain', 'minimal'] as const) {
        for (let r = 0; r < reps; r++) out.push({ caseId: `case${c}`, arm, replicate: r, passed: rates[arm](c, r), tokens: tokens[arm] });
      }
    }
    return out;
  };
  const always = () => true;
  const never = () => false;
  test('keep-domain: domain beats minimal and is cheaper than full', () => {
    const a = ablate(mk({ full: always, domain: always, minimal: (c) => c < 2 }));
    assert.equal(a.accepted, true);
    assert.equal(a.decision, 'keep-domain');
    assert.equal(a.lift.domain, 0.5);
  });
  test('keep-full only when domain does not qualify', () => {
    const a = ablate(mk({ full: always, domain: (c) => c < 2, minimal: (c) => c < 2 }));
    assert.equal(a.decision, 'keep-full');
  });
  test('RED: no arm beats minimal => delete to minimal, do not reword', () => {
    const a = ablate(mk({ full: always, domain: always, minimal: always }));
    assert.equal(a.accepted, false);
    assert.equal(a.decision, 'delete-to-minimal');
    assert.match(a.reasons.join(), /delete the prose to the minimal arm, do not reword it/);
  });
  test('RED: an arm that regresses a case minimal always passes is not kept', () => {
    const a = ablate(mk({ full: (c, r) => !(c === 0 && r === 0), domain: always, minimal: (c) => c !== 3 }, undefined, 4, 3));
    assert.deepEqual(a.regressions.full, ['case0']);
    assert.equal(a.decision, 'keep-domain');
  });
  test('RED: fewer than 3 cases, fewer than 3 replicates, repeated replicate numbers are invalid evidence', () => {
    assert.match(ablate(mk({ full: always, domain: always, minimal: never }, undefined, 2)).reasons.join(), /only 2 case/);
    assert.match(ablate(mk({ full: always, domain: always, minimal: never }, undefined, 4, 2)).reasons.join(), /need >= 3 replicates/);
    const dup = mk({ full: always, domain: always, minimal: never });
    dup.push({ ...(dup[0] as Run) });
    assert.match(ablate(dup).reasons.join(), /repeats a replicate number/);
    assert.equal(ablate(dup).decision, 'invalid');
  });
  test('parseRuns validates every field', () => {
    assert.throws(() => parseRuns('[{"caseId":"a","arm":"huge","replicate":1,"passed":true,"tokens":1}]'), /arm must be one of/);
    assert.throws(() => parseRuns('[{"caseId":"a","arm":"full","replicate":1.5,"passed":true,"tokens":1}]'), /replicate must be an integer/);
    assert.throws(() => parseRuns('[{"caseId":"a","arm":"full","replicate":1,"passed":true,"tokens":-1}]'), /tokens/);
    assert.equal(parseRuns('{"results":[{"caseId":"a","arm":"full","replicate":1,"passed":true,"tokens":1}]}').length, 1);
  });
  test('CLI exit codes: 0 keep, 1 delete to minimal, 2 bad input', (t) => {
    const d = makeTmp(t);
    put(d, { 'keep.json': mk({ full: always, domain: always, minimal: (c) => c < 2 }), 'drop.json': mk({ full: always, domain: always, minimal: always }) });
    assert.equal(run(mainAblate, [join(d, 'keep.json')]).code, 0);
    assert.equal(run(mainAblate, [join(d, 'drop.json')]).code, 1);
    assert.equal(run(mainAblate, [join(d, 'nope.json')]).code, 2);
  });
});

describe('bin entry points', () => {
  test('siso-gq-project --check runs as a process on the shipped registry', () => {
    const r = runTs('packages/knowledge/god-questions/bin/siso-gq-project.ts', ['--registry', 'GOD-QUESTIONS/registry', '--check']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ok: 5 questions, no conflicts/);
  });
  test('the other three bins refuse with exit 2 and no arguments', () => {
    for (const b of ['siso-judge-calibrate', 'siso-skill-ablate']) assert.equal(runTs(`packages/knowledge/god-questions/bin/${b}.ts`, []).status, 2, b);
    assert.equal(runTs('packages/knowledge/god-questions/bin/siso-gq-falsify.ts', ['--wat']).status, 2);
  });
  test('the shipped GOD-QUESTIONS folder holds only registry/ and the doctrine', () => {
    assert.equal(existsSync(join(KIT_ROOT, 'GOD-QUESTIONS/INDEX.md')), false);
    assert.equal(readFileSync(join(KIT_ROOT, 'GOD-QUESTIONS/DOCTRINE.md'), 'utf8').split('\n').length <= 50, true);
  });
});
