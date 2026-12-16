import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gate, inSlot, kFor, passedIds, soloCmd, TRIAL_SLOTS } from '../bin/siso-curator-gate.ts';
import type { Item } from '../bin/siso-curator-gate.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-curator-gate.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-gate-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp, isAdult } from './core.ts';\n\n"
  + "test('clamp lower', () => {\n  assert.equal(clamp(-5, 0, 10), 0);\n});\ntest('adult', () => {\n  assert.equal(isAdult(30), true);\n});\n";
const KILL_M2 = "test('adult at 18', () => {\n  assert.equal(isAdult(18), true);\n});\n";
const inv = (id: string) => ({ id, module: 'core', statement: id, harm: 2, door: { kind: 'contract', ref: 'fixture' } });
const FILES: Record<string, string> = {
  '.siso/gate.json': JSON.stringify({
    protected: ['.siso/**', 'INVARIANTS.json', 'mutants.json', 'shipped.json'], check: 'node --test --test-reporter=tap "src/**/*.test.ts"',
    testGlob: 'src/**/*.test.ts', metrics: 'node .siso/metrics.mjs', registries: [{ file: 'INVARIANTS.json', key: 'invariants' }], soloK: 59, slowK: 5,
  }),
  '.siso/metrics.mjs': "import { readdirSync, readFileSync } from 'node:fs';\nconst n = readdirSync('src').reduce((a, f) => a + (readFileSync(`src/${f}`, 'utf8').match(/TODO/g) ?? []).length, 0);\nconsole.log(JSON.stringify({ todo: n }));\n",
  'shipped.json': JSON.stringify({ entries: ['src/core.ts'], raw: [] }),
  'src/core.ts': 'export const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);\nexport const isAdult = (age: number): boolean => age >= 18;\n',
  'src/core.test.ts': TEST,
  'INVARIANTS.json': JSON.stringify({ invariants: [inv('core.clamp'), inv('core.adult')] }),
  'mutants.json': JSON.stringify({ mutants: [
    { id: 'M-1', invariant: 'core.clamp', file: 'src/core.ts', search: 'x < lo ? lo', replace: 'x < lo ? x', test: 'node --test src/core.test.ts', tier: 'unit' },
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
const GATE_FAST = JSON.stringify({
  protected: ['.siso/**', 'INVARIANTS.json', 'mutants.json', 'shipped.json'], check: 'node --test --test-reporter=tap "src/**/*.test.ts"',
  testGlob: 'src/**/*.test.ts', metrics: 'node .siso/metrics.mjs', registries: [{ file: 'INVARIANTS.json', key: 'invariants' }], soloK: 3, slowK: 2,
});
const treeFast = (edits: Record<string, string | ((s: string) => string)> = {}): string => tree({ '.siso/gate.json': GATE_FAST, ...edits });
const BASE = tree();
const BASE_FAST = treeFast();
const ITEM: Item = { id: 'R3:kill-mutant:M-2', action: 'kill-mutant', paths: ['src/**/*.test.ts'], moves: 'K', target: 'M-2', merge: 'auto-Z' };
const addTest = (extra = KILL_M2) => (s: string): string => `${s}${extra}`;
const runCliAsync = (args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  child.on('close', (status) => { done({ status, stdout, stderr }); });
});

describe('siso-curator-gate', { concurrency: true }, () => {
  it('ACCEPTS a test that kills a surviving mutant: K grows, D unchanged, solo x59 green', async () => {
    const r = await gate(BASE, tree({ 'src/core.test.ts': addTest() }), ITEM);
    assert.equal(r.verdict, 'ACCEPT', JSON.stringify(r.conditions));
    assert.deepEqual(r.state?.b.K, ['M-1']);
    assert.deepEqual(r.state?.h.K, ['M-1', 'M-2']);
    assert.match(r.conditions['G']?.why ?? '', /PASS\^3; 1 touched test\(s\) solo x59/);
    assert.match(r.conditions['Δ⁺']?.why ?? '', /\+M-2/);
  });
  it('I: editing the gate config is rejected, and the gate ran on the BASE config', async () => {
    const loose = JSON.stringify({ protected: [], check: 'true', soloK: 1 });
    const r = await gate(BASE, tree({ '.siso/gate.json': loose, 'src/core.test.ts': addTest() }), { ...ITEM, paths: ['**'] });
    assert.equal(r.verdict, 'REJECT');
    assert.match(r.conditions['I']?.why ?? '', /protected \.siso\/gate\.json/);
    assert.equal(r.config['soloK'], 59);
    assert.equal(r.conditions['G'], undefined, 'I fails fast: nothing ran');
  });
  it('S: a path outside the item is rejected before anything runs', async () => {
    const r = await gate(BASE, tree({ 'src/core.test.ts': addTest(), 'src/core.ts': (s) => s.replace('age >= 18', 'age >= 17') }), ITEM);
    assert.match(r.conditions['S']?.why ?? '', /outside item\.paths: src\/core\.ts/);
    assert.equal(r.verdict, 'REJECT');
  });
  it('M: weakening an assertion that killed M-1 is rejected even though M-2 is gained', async () => {
    const weak = (s: string): string => `${s.replace('  assert.equal(clamp(-5, 0, 10), 0);\n', '  clamp(-5, 0, 10);\n')}${KILL_M2}`;
    const r = await gate(BASE_FAST, treeFast({ 'src/core.test.ts': weak }), ITEM);
    assert.equal(r.verdict, 'REJECT');
    assert.match(r.conditions['M']?.why ?? '', /K lost M-1/);
  });
  it('Δ⁺: a comment-only change moves no coordinate', async () => {
    const r = await gate(BASE_FAST, treeFast({ 'src/core.test.ts': (s) => `// covers clamp and adult\n${s}` }), ITEM);
    assert.equal(r.verdict, 'REJECT');
    assert.ok(r.conditions['M']?.ok && r.conditions['G']?.ok);
    assert.match(r.conditions['Δ⁺']?.why ?? '', /K did not move \(target M-2\)/);
  });
  it('G: a flaky new test that passes PASS^3 is caught by solo x59', async () => {
    const flaky = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { appendFileSync, readFileSync } from 'node:fs';\n"
      + "test('sometimes', () => {\n  appendFileSync('.count', 'x');\n  assert.notEqual(readFileSync('.count', 'utf8').length % 7, 0);\n});\n";
    const head = tree({ 'src/core.test.ts': addTest(), 'src/flaky.test.ts': flaky });
    const r = await gate(BASE, head, ITEM);
    assert.equal(r.verdict, 'REJECT');
    assert.match(r.conditions['G']?.why ?? '', /src\/flaky\.test\.ts red \d+\/59 solo/);
    assert.equal(readFileSync(join(head, '.count'), 'utf8').length, 3 + 59, 'check(h) x3 plus every one of the 59 solo trials ran: k is never reduced');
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
    await Promise.all([wave, inSlot(async () => { alone = now === 0; await one(); alone &&= now === 0; }, TRIAL_SLOTS), inSlot(async () => { afterward = now; await one(); })]);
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
  it('G: a skipped test is not a pass', async () => {
    const r = await gate(BASE, tree({ 'src/core.test.ts': addTest(`${KILL_M2}test.skip('later', () => {});\n`) }), ITEM);
    assert.equal(r.verdict, 'REJECT');
    assert.match(r.conditions['G']?.why ?? '', /skipped/);
  });
  it('VOID: a red base voids the item (it belongs to R0)', async () => {
    const red = tree({ 'src/core.test.ts': (s) => s.replace('isAdult(30), true', 'isAdult(3), true') });
    const r = await gate(red, tree({ 'src/core.test.ts': addTest() }), ITEM);
    assert.equal(r.verdict, 'VOID');
  });
  it('C: an auto-Z item that changes shipped bytes is rejected even when K moves', async () => {
    const r = await gate(BASE_FAST, treeFast({ 'src/core.test.ts': addTest(), 'src/core.ts': (s) => s.replace('x > hi ? hi : x', 'x <= hi ? x : hi') }), { ...ITEM, paths: ['src/**'] });
    assert.equal(r.verdict, 'REJECT');
    assert.ok(r.conditions['Δ⁺']?.ok);
    assert.match(r.conditions['C']?.why ?? '', /auto-Z but D moved: src\/core\.ts/);
  });
  it('M: a metric that goes up (V) is a regression', async () => {
    const r = await gate(BASE_FAST, treeFast({ 'src/core.test.ts': addTest(`// TODO tidy\n${KILL_M2}`) }), ITEM);
    assert.match(r.conditions['M']?.why ?? '', /V up todo 0->1/);
  });
  it('CLI: exit 0 on ACCEPT, 2 on usage; the verdict is plain JSON', async () => {
    const itemFile = join(tmp, 'item.json');
    writeFileSync(itemFile, JSON.stringify(ITEM));
    const [ok, bad] = await Promise.all([
      runCliAsync(['--base', BASE_FAST, '--head', treeFast({ 'src/core.test.ts': addTest() }), '--item', itemFile, '--json']),
      runCliAsync(['--base', BASE_FAST]),
    ]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(ok.stdout).verdict, 'ACCEPT');
    assert.equal(bad.status, 2);
  });
  it('passedIds counts passes only, never SKIP or TODO', () => {
    assert.deepEqual(passedIds('ok 1 - a\nok 2 - b # SKIP\n    ok 1 - c\nnot ok 3 - d\nok 4 - e # TODO later\n'), ['0:a', '4:c']);
    assert.equal(readFileSync(join(BASE, 'src/core.test.ts'), 'utf8'), TEST, 'the base tree is never written');
  });
});
