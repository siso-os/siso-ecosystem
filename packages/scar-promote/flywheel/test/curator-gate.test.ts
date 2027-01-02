// The gate's rules on told results: what its programs print is given as text (test-support/node-tap.ts), so a case starts nothing. Three things
// are real: the solo command, the whole command with a real mutation run, and node's own text (node-tap.test.ts).
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gate, inSlot, kFor, passedIds, soloCmd, TRIAL_SLOTS } from '../bin/siso-curator-gate.ts';
import type { Item, Run } from '../bin/siso-curator-gate.ts';
import { tapOf } from '../../../../test-support/node-tap.ts';
import type { Told } from '../../../../test-support/node-tap.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-curator-gate.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-gate-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp, isAdult } from './core.ts';\n\n"
  + "test('clamp lower', () => {\n  assert.equal(clamp(-5, 0, 10), 0);\n});\ntest('adult', () => {\n  assert.equal(isAdult(30), true);\n});\n";
const KILL_M2 = "test('adult at 18', () => {\n  assert.equal(isAdult(18), true);\n});\n";
const inv = (id: string) => ({ id, module: 'core', statement: id, harm: 2, door: { kind: 'contract', ref: 'fixture' } });
const CHECK = 'node --test --test-reporter=tap "src/**/*.test.ts"';
const FILES: Record<string, string> = {
  '.siso/gate.json': JSON.stringify({
    protected: ['.siso/**', 'INVARIANTS.json', 'mutants.json', 'shipped.json'], check: CHECK,
    testGlob: 'src/**/*.test.ts', metrics: 'node .siso/metrics.mjs', registries: [{ file: 'INVARIANTS.json', key: 'invariants' }], soloK: 59, slowK: 5,
  }),
  '.siso/metrics.mjs': "import { readdirSync, readFileSync } from 'node:fs';\nconst n = readdirSync('src')"
    + ".reduce((a, f) => a + (readFileSync(`src/${f}`, 'utf8').match(/TODO/g) ?? []).length, 0);\nconsole.log(JSON.stringify({ todo: n }));\n",
  'shipped.json': JSON.stringify({ entries: ['src/core.ts'], raw: [] }),
  'src/core.ts': 'export const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);\n'
    + 'export const isAdult = (age: number): boolean => age >= 18;\n',
  'src/core.test.ts': TEST,
  'INVARIANTS.json': JSON.stringify({ invariants: [inv('core.clamp'), inv('core.adult')] }),
  'mutants.json': JSON.stringify({ mutants: [
    { id: 'M-1', invariant: 'core.clamp', file: 'src/core.ts', search: 'x < lo ? lo', replace: 'x < lo ? x', test: 'node --test src/core.test.ts',
      tier: 'unit' },
    { id: 'M-2', invariant: 'core.adult', file: 'src/core.ts', search: 'age >= 18', replace: 'age > 18', test: 'node --test src/core.test.ts', tier: 'unit' },
  ] }),
};
let n = 0;
function tree(edits: Record<string, string | ((s: string) => string)> = {}): string {
  const root = join(tmp, `t${n++}`);
  const files: Record<string, string> = { ...FILES };
  for (const [p, e] of Object.entries(edits)) files[p] = typeof e === 'string' ? e : e(files[p] ?? '');
  for (const [p, s] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); }
  return root;
}
const BASE = tree();
const ITEM: Item = { id: 'R3:kill-mutant:M-2', action: 'kill-mutant', paths: ['src/**/*.test.ts'], moves: 'K', target: 'M-2', merge: 'auto-Z' };
const addTest = (extra = KILL_M2) => (s: string): string => `${s}${extra}`;
const HEAD = tree({ 'src/core.test.ts': addTest() });

/** What the programs the gate starts in one tree say; `check` answers one run after the other, its last answer again and again. */
interface Says {
  readonly check?: readonly (readonly Told[])[]; readonly K?: readonly string[]; readonly todo?: number;
  readonly solo?: (nth: number, file: string) => { readonly ok: boolean; readonly ms?: number };
}
const PASSES: readonly Told[] = [{ name: 'clamp lower' }, { name: 'adult' }], MORE: readonly Told[] = [...PASSES, { name: 'adult at 18' }];
interface Case { readonly b?: Says; readonly h?: Says; readonly item?: Item }
/** Runs the gate on two trees whose programs answer as told, and keeps the list of what it started. */
async function told(base: string, head: string, { b, h, item = ITEM }: Case = {}) {
  const started: { readonly cmd: string; readonly cwd: string }[] = [];
  const run: Run = async (cmd, { cwd }) => {
    const says: Says = cwd === base ? { check: [PASSES], K: ['M-1'], ...b } : { check: [MORE], K: ['M-1', 'M-2'], ...h };
    const nth = started.filter((x) => x.cmd === cmd && x.cwd === cwd).length;
    started.push({ cmd, cwd });
    await new Promise<void>((done) => { setImmediate(done); });
    const say = (out: string, status = 0, durationMs = 5) => ({ status, signal: null, timedOut: false, error: null, out, durationMs });
    if (cmd.includes('siso-ach-mutate.ts')) return say(`text before the ledger\n${JSON.stringify({ K: says.K })}\n`);
    if (cmd === 'node .siso/metrics.mjs') return say(JSON.stringify({ todo: says.todo ?? 0 }));
    if (cmd.includes('test-isolation=none')) {
      const one = says.solo?.(nth, /"([^"]+)"$/.exec(cmd)?.[1] ?? '') ?? { ok: true };
      return say(tapOf([{ name: 'alone', how: one.ok ? 'pass' : 'fail' }]), one.ok ? 0 : 1, one.ms);
    }
    assert.equal(cmd, CHECK, 'the gate starts nothing else');
    const tests = says.check?.[Math.min(nth, says.check.length - 1)] ?? [];
    return say(tapOf(tests), tests.some((x) => x.how === 'fail') ? 1 : 0);
  };
  const r = await gate(base, head, item, run);
  const starts = (part: string, cwd: string): number => started.filter((x) => x.cmd.includes(part) && x.cwd === cwd).length;
  return { r, why: (k: string): string => r.conditions[k]?.why ?? 'not judged', started, starts };
}

const runCliAsync = (args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  child.on('close', (status) => { done({ status, stdout, stderr }); });
});

describe('siso-curator-gate', { concurrency: true }, () => {
  it('ACCEPTS a test that kills a surviving mutant: K grows, D unchanged, solo x59 green', async () => {
    const { r, why, starts, started } = await told(BASE, HEAD);
    assert.equal(r.verdict, 'ACCEPT', JSON.stringify(r.conditions));
    assert.deepEqual([r.state?.b.K, r.state?.h.K], [['M-1'], ['M-1', 'M-2']]);
    assert.match(why('G'), /PASS\^3; 1 touched test\(s\) solo x59/);
    assert.match(why('Δ⁺'), /\+M-2/);
    assert.deepEqual([starts(CHECK, BASE), starts(CHECK, HEAD), starts('test-isolation=none', HEAD), starts('test-isolation=none', BASE)], [1, 3, 59, 0]);
    const mutate = started.filter((x) => x.cmd.includes('siso-ach-mutate.ts'));
    assert.equal(mutate.length, 2);
    const byBase = mutate.every((x) => x.cmd.includes(join(BASE, 'mutants.json')) && x.cmd.includes(join(BASE, 'INVARIANTS.json')));
    assert.ok(byBase, 'both trees are measured with the base\'s registries');
  });
  it('I: editing the gate config is rejected, and the gate ran on the BASE config', async () => {
    const loose = JSON.stringify({ protected: [], check: 'true', soloK: 1 });
    const { r, why, started } = await told(BASE, tree({ '.siso/gate.json': loose, 'src/core.test.ts': addTest() }), { item: { ...ITEM, paths: ['**'] } });
    assert.equal(r.verdict, 'REJECT');
    assert.match(why('I'), /protected \.siso\/gate\.json/);
    assert.equal(r.config['soloK'], 59);
    assert.deepEqual([why('G'), started.length], ['not judged', 0], 'I fails fast: nothing ran');
  });
  it('S: a path outside the item and an empty change are rejected before anything runs', async () => {
    const out = await told(BASE, tree({ 'src/core.test.ts': addTest(), 'src/core.ts': (s) => s.replace('age >= 18', 'age >= 17') }));
    assert.match(out.why('S'), /outside item\.paths: src\/core\.ts/);
    const same = await told(BASE, tree());
    assert.equal(same.why('S'), 'empty diff');
    assert.deepEqual([out.r.verdict, same.r.verdict, out.started.length, same.started.length], ['REJECT', 'REJECT', 0, 0]);
  });
  it('M: weakening an assertion that killed M-1 is rejected even though M-2 is gained', async () => {
    const weak = (s: string): string => `${s.replace('  assert.equal(clamp(-5, 0, 10), 0);\n', '  clamp(-5, 0, 10);\n')}${KILL_M2}`;
    const { r, why } = await told(BASE, tree({ 'src/core.test.ts': weak }), { h: { K: ['M-2'] } });
    assert.equal(r.verdict, 'REJECT');
    assert.match(why('M'), /K lost M-1/);
  });
  it('M: a test green on two of three checks is lost, as is a registry row; a metric that goes up is a regression', async () => {
    const other = [{ name: 'clamp lower' }, { name: 'adult at 18' }];
    const lost = await told(BASE, HEAD, { h: { check: [MORE, other, MORE] } });
    assert.match(lost.why('M'), /^E lost 0:adult$/);
    const config = JSON.stringify({ protected: [], check: CHECK, testGlob: 'src/**/*.test.ts', registries: [{ file: 'src/rows.json', key: 'rows' }] });
    const rows = (...ids: string[]): Record<string, string> =>
      ({ '.siso/gate.json': config, 'src/rows.json': JSON.stringify({ rows: ids.map((id) => ({ id })) }) });
    const cut = await told(tree(rows('a', 'b')), tree({ ...rows('a'), 'src/core.test.ts': addTest() }), { item: { ...ITEM, paths: ['src/**'] } });
    assert.match(cut.why('M'), /^R lost src\/rows\.json#b$/);
    const up = await told(BASE, HEAD, { h: { todo: 1 } });
    assert.match(up.why('M'), /V up todo 0->1/);
    assert.deepEqual([lost, cut, up].map((x) => x.r.verdict), ['REJECT', 'REJECT', 'REJECT']);
  });
  it('M: only a delete-dead item may drop tests, and a gate without a list of mistakes plants none', async () => {
    const fewer: Says = { check: [[{ name: 'clamp lower' }]] };
    const kept = await told(BASE, HEAD, { h: fewer }), dead = await told(BASE, HEAD, { h: fewer, item: { ...ITEM, action: 'delete-dead' } });
    assert.deepEqual([kept.why('M'), dead.why('M')], ['E lost 0:adult', 'ok']);
    const none = { '.siso/gate.json': JSON.stringify({ check: CHECK, testGlob: 'src/**/*.test.ts', mutants: 'none.json' }) };
    const bare = await told(tree(none), tree({ ...none, 'src/core.test.ts': addTest() }));
    assert.deepEqual([bare.started.filter((x) => x.cmd.includes('ach-mutate')).length, bare.r.state?.h.K], [0, []]);
  });
  it('Δ⁺: a comment-only change moves no coordinate', async () => {
    const { r, why } = await told(BASE, tree({ 'src/core.test.ts': (s) => `// covers clamp and adult\n${s}` }), { h: { check: [PASSES], K: ['M-1'] } });
    assert.equal(r.verdict, 'REJECT');
    assert.ok(r.conditions['M']?.ok && r.conditions['G']?.ok && r.conditions['C']?.ok);
    assert.match(why('Δ⁺'), /K did not move \(target M-2\)/);
  });
  it('Δ⁺: each coordinate moves by its own measure, and only in its own direction', async () => {
    const moves = async (coordinate: string, base: string, head: string, says: Case = {}): Promise<boolean | undefined> => {
      const { target: _, ...item } = ITEM;
      return (await told(base, head, { ...says, item: { ...item, moves: coordinate, paths: ['**'] } })).r.conditions['Δ⁺']?.ok;
    };
    const still: Says = { check: [PASSES], K: ['M-1'], todo: 1 }, shorter = tree({ 'src/core.ts': (s) => s.replace('\nexport', ' export') });
    assert.deepEqual([await moves('K', BASE, HEAD), await moves('K', BASE, HEAD, { h: still })], [true, false]);
    assert.deepEqual([await moves('E', BASE, HEAD), await moves('E', BASE, HEAD, { h: still })], [true, false]);
    assert.deepEqual([await moves('V', BASE, HEAD, { b: { todo: 2 }, h: still }), await moves('V', BASE, HEAD, { b: { todo: 1 }, h: still })], [true, false]);
    assert.deepEqual([await moves('L', BASE, shorter), await moves('L', BASE, HEAD)], [true, false]);
    assert.deepEqual([await moves('X', BASE, HEAD), await moves('R', BASE, HEAD)], [false, false]);
  });
  it('G: a flaky new test that passes PASS^3 is caught by solo x59', async () => {
    const head = tree({ 'src/core.test.ts': addTest(), 'src/flaky.test.ts': `${TEST}// new\n` });
    const { r, why, starts } = await told(BASE, head, { h: { solo: (nth, file) => ({ ok: file !== 'src/flaky.test.ts' || nth !== 40 }) } });
    assert.equal(r.verdict, 'REJECT');
    assert.equal(why('G'), 'src/flaky.test.ts red 1/59 solo');
    assert.equal(starts('"src/flaky.test.ts"', head), 59, 'every one of the 59 solo trials ran: k is never reduced');
  });
  it('G: a slow test is timed again with the pool to itself: still slow it runs 5 times, else all 59', async () => {
    const slow = await told(BASE, HEAD, { h: { solo: () => ({ ok: true, ms: 1000 }) } });
    const loaded = await told(BASE, HEAD, { h: { solo: (nth) => ({ ok: true, ms: nth === 0 ? 1000 : 420 }) } });
    assert.match(slow.why('G'), /solo x5$/);
    assert.match(loaded.why('G'), /solo x59$/);
    assert.deepEqual([slow.starts('test-isolation=none', HEAD), loaded.starts('test-isolation=none', HEAD)], [5, 59]);
    const once = { '.siso/gate.json': JSON.stringify({ check: CHECK, testGlob: 'src/**/*.test.ts', slowK: 1 }) };
    const two = await told(tree(once), tree({ ...once, 'src/core.test.ts': addTest() }), { h: { solo: () => ({ ok: true, ms: 1000 }) } });
    assert.match(two.why('G'), /solo x2$/, 'the re-time is a trial too, and is counted');
  });
  it('G: the shared trial pool never runs more than TRIAL_SLOTS trials at once, and runs every one', async () => {
    let now = 0, peak = 0, ran = 0;
    const job = async (): Promise<void> => {
      peak = Math.max(peak, ++now);
      await new Promise<void>((done) => { setImmediate(done); });
      now--;
      ran++;
    };
    await Promise.all(Array.from({ length: Math.min(TRIAL_SLOTS * 3 + 1, 4096) }, () => inSlot(job)));
    assert.equal(ran, TRIAL_SLOTS * 3 + 1);
    assert.ok(peak >= 1 && peak <= TRIAL_SLOTS, `peak ${peak} trials at once over ${TRIAL_SLOTS} slots (the other gates share the pool)`);
  });
  it('G: a re-time that needs the whole pool runs with no other trial beside it, and later trials wait their turn', async () => {
    let now = 0, alone = false, afterward = 0;
    const one = async (): Promise<void> => {
      now++;
      await new Promise<void>((done) => { setImmediate(done); });
      now--;
    };
    const wave = Promise.all(Array.from({ length: Math.min(TRIAL_SLOTS, 4096) }, () => inSlot(one)));
    await Promise.all([wave, inSlot(async () => { alone = now === 0; await one(); alone &&= now === 0; }, TRIAL_SLOTS),
      inSlot(async () => { afterward = now; await one(); })]);
    assert.equal(alone, true, 'the whole-pool re-time shared the pool');
    assert.equal(afterward, 0);
  });
  it('G: k is 59 when either the first trial or its whole-pool re-time ran under 1 s, else 5', () => {
    assert.equal(kFor([300], 59, 5), 59);
    assert.equal(kFor([1500, 420], 59, 5), 59, 'a fast test slowed by load keeps all 59 trials');
    assert.equal(kFor([1500, 1200], 59, 5), 5);
  });
  it('G: a solo trial is one node process running one file with test isolation off, and its TAP is a provable green', () => {
    const cmd = soloCmd('src/core.test.ts');
    assert.match(cmd, /" --test --(?:experimental-)?test-isolation=none --test-reporter=tap "src\/core\.test\.ts"$/);
    const env = { ...process.env };
    delete env['NODE_TEST_CONTEXT'];
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: BASE, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(passedIds(r.stdout), ['0:adult', '0:clamp lower']);
  });
  it('G: a head that is red on any of its three checks is rejected, and a skipped test is not a pass', async () => {
    const third = await told(BASE, HEAD, { h: { check: [MORE, MORE, [...PASSES, { name: 'adult at 18', how: 'fail' }]] } });
    assert.match(third.why('G'), /^check\(h\) red on run 3\/3: .*1 fail/);
    const skipped = await told(BASE, HEAD, { h: { check: [[...MORE, { name: 'later', how: 'skip' }]] } });
    assert.match(skipped.why('G'), /^check\(h\) red on run 1\/3: .*skipped/);
    assert.deepEqual([third.r.verdict, skipped.r.verdict], ['REJECT', 'REJECT']);
  });
  it('VOID: a red base voids the item (it belongs to R0)', async () => {
    const { r, started } = await told(BASE, HEAD, { b: { check: [[{ name: 'clamp lower' }, { name: 'adult', how: 'fail' }]] } });
    assert.deepEqual([r.verdict, started.length], ['VOID', 1], 'nothing runs after the red base');
  });
  it('C: an auto-Z item that changes shipped bytes is rejected even when K moves; a curated one is not', async () => {
    const head = tree({ 'src/core.test.ts': addTest(), 'src/core.ts': (s) => s.replace('x > hi ? hi : x', 'x <= hi ? x : hi') });
    const item = { ...ITEM, paths: ['src/**'] };
    const { r, why } = await told(BASE, head, { item });
    assert.equal(r.verdict, 'REJECT');
    assert.ok(r.conditions['Δ⁺']?.ok);
    assert.match(why('C'), /auto-Z but D moved: src\/core\.ts/);
    assert.equal((await told(BASE, head, { item: { ...item, merge: 'curate' } })).r.verdict, 'ACCEPT');
  });
  it('C: an old test file never loses an assertion call', async () => {
    const fewer = (s: string): string => s.replace('  assert.equal(isAdult(30), true);\n', '');
    const { r, why } = await told(BASE, tree({ 'src/core.test.ts': fewer }));
    assert.deepEqual([r.verdict, why('C')], ['REJECT', 'src/core.test.ts: assertion calls 2 -> 1']);
  });
  it('a gate without a check, or a mutation run that says nothing readable, is an error and never a verdict', async () => {
    await assert.rejects(told(tree({ '.siso/gate.json': '{}' }), HEAD), /has no check command/);
    const mute: Run = async (cmd) => ({
      status: 0, signal: null, timedOut: false, error: null, out: cmd.includes('ach-mutate') ? 'crashed' : tapOf(PASSES), durationMs: 5 });
    await assert.rejects(gate(BASE, HEAD, ITEM, mute), /mutant run unreadable/);
  });
  it('CLI, real mutation run and solo trial: exit 0 on ACCEPT, 1 on REJECT, 2 on usage; the verdict is plain JSON', async () => {
    const all = JSON.parse(FILES['mutants.json'] ?? '') as { mutants: { id: string }[] };
    const M2 = JSON.stringify({ mutants: all.mutants.filter((m) => m.id === 'M-2') });
    const real = (tests: readonly Told[], edits: Record<string, (s: string) => string> = {}): string => tree({
      '.siso/gate.json': JSON.stringify({
        protected: ['.siso/**', 'mutants.json'], check: 'cat src/told.tap', testGlob: 'src/**/*.test.ts', soloK: 1, slowK: 1 }),
      'mutants.json': M2, 'src/told.tap': tapOf(tests), ...edits });
    const base = real(PASSES), itemFile = join(tmp, 'item.json'), files = ['--base', base, '--item', itemFile, '--json'];
    writeFileSync(itemFile, JSON.stringify({ ...ITEM, paths: ['src/**'] }));
    const [ok, no, bad] = await Promise.all([
      runCliAsync([...files, '--head', real(MORE, { 'src/core.test.ts': addTest() })]), runCliAsync([...files, '--head', base]),
      runCliAsync(['--base', base])]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const said = JSON.parse(ok.stdout) as { verdict: string; state: { b: { K: string[] }; h: { K: string[] } } };
    assert.deepEqual([said.verdict, said.state.b.K, said.state.h.K], ['ACCEPT', [], ['M-2']]);
    assert.deepEqual([no.status, bad.status], [1, 2]);
  });
  it('passedIds counts passes only, never SKIP or TODO', () => {
    assert.deepEqual(passedIds('ok 1 - a\nok 2 - b # SKIP\n    ok 1 - c\nnot ok 3 - d\nok 4 - e # TODO later\n'), ['0:a', '4:c']);
    assert.equal(readFileSync(join(BASE, 'src/core.test.ts'), 'utf8'), TEST, 'the base tree is never written');
  });
});

it('G: an idle pool gives a re-time all its slots at once', async () => {
  let ran = false;
  void inSlot(async () => { ran = true; }, TRIAL_SLOTS); // the other gates have ended, so nobody would hand it a slot later
  await new Promise<void>((done) => { setImmediate(done); });
  assert.equal(ran, true);
});
