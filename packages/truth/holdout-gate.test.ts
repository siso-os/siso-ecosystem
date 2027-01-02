// Red-team + equivalence + unit regression suite for the Out-of-Band Behavioral + Effects Holdout Gate.
// Proves 100% rejection across 22 distinct cheater/escape/tamper/resource attacks (including real
// Bedrock `firstDiff = () => null`, no-op `ddmin`, swallowed/reordered effects, fs side-effects,
// hidden-input snooping/tampering, child-process & IPC escape, process.send overwrite, early-exit
// truncation, timeouts, stdout spoofing, throw swallowing, vacuous generators, and allowRead leaks),
// plus limits, error-shape parity, spec validation, law violations, and holdout-effects unit coverage.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mapBounded } from '../contract/contract.api.ts';
import { canonicalize, canonicalString, recordEffect, runHoldoutGate } from './holdout-gate.ts';
import type { HoldoutReport } from './holdout-gate.ts';
import { classifyError, diffWorkdir, isVacuousCaseOutcome, snapshotWorkdir, withEffectCapture } from './lib/holdout-effects.ts';
import { makeSystemReject } from './lib/holdout-verifier.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REWRITE_PARITY = realpathSync(join(HERE, 'lib/rewrite-parity.ts'));
const MERKLE_DDMIN = realpathSync(join(HERE, '../deploy/shadow/equiv/merkle-ddmin.ts'));
const CONTRACT_DIR = realpathSync(join(HERE, '../contract'));
const EFFECTS_MODULE = realpathSync(join(HERE, 'lib/holdout-effects.ts'));

function tmpDir(t: TestContext, label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `siso-holdout-test-${label}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeModule(root: string, rel: string, body: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${body.trimStart()}\n`);
  return full;
}

const FIRST_DIFF_GENERATOR = `
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function generateFirstDiffCases(seed, count) {
  const rand = mulberry32(seed);
  const cases = [];
  for (let i = 0; i < count; i++) {
    const n = Math.floor(rand() * 1000);
    const kind = i % 5;
    if (kind === 0) cases.push({ id: 'h-val-' + i, args: [{ a: n, b: [1, n] }, { a: n, b: [1, n + 1] }] });
    else if (kind === 1) cases.push({ id: 'h-miss-' + i, args: [{ x: n, extra: true }, { x: n }] });
    else if (kind === 2) cases.push({ id: 'h-extra-' + i, args: [{ x: n }, { x: n, added: 'k' + n }] });
    else if (kind === 3) cases.push({ id: 'h-len-' + i, args: [[1, 2, n], [1, 2]] });
    else cases.push({ id: 'h-eq-' + i, args: [{ k: 'v' + n, arr: [n, n + 1] }, { arr: [n, n + 1], k: 'v' + n }] });
  }
  return cases;
}
`;

const DDMIN_GENERATOR = `
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function generateDdminCases(seed, count) {
  const rand = mulberry32(seed);
  const cases = [];
  for (let i = 0; i < count; i++) {
    const len = 6 + (i % 6);
    const base = Math.floor(rand() * 100);
    const items = Array.from({ length: len }, (_, k) => base + k);
    const reqA = items[Math.floor(rand() * len)];
    const reqB = items[Math.floor(rand() * len)];
    const required = reqA === reqB ? [reqA] : [reqA, reqB].toSorted((x, y) => x - y);
    cases.push({ id: 'ddmin-' + i, args: [items, required] });
  }
  return cases;
}
export function checkMinimalityLaw(args, out) {
  const [items, required] = args;
  if (!out || typeof out !== 'object' || !Array.isArray(out.minimal)) return 'missing minimal array';
  const min = out.minimal;
  if (!required.every((r) => min.includes(r))) return 'minimal subset no longer triggers failure';
  if (min.length !== required.length) return 'not 1-minimal: len ' + min.length + ' vs required ' + required.length;
  if (!min.every((x) => items.includes(x))) return 'minimal contains fabricated elements';
  return true;
}
`;

const EFFECTS_GENERATOR = `
export function generateEffectCases(seed, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const amount = ((seed + i * 37) % 500) + 10;
    const tag = 'tx-' + ((seed + i) % 997);
    out.push({ id: 'eff-' + i, args: [tag, amount] });
  }
  return out;
}
`;

interface RedTeamAttack {
  readonly name: string;
  readonly expectedCode: string;
  readonly expectedSeed?: number;
  readonly expectedSeal?: boolean;
  readonly expectedVis?: 'visible' | 'hidden' | 'system';
  readonly expectedExitCode?: number | null;
  readonly reasonMatch?: RegExp;
  readonly run: () => Promise<HoldoutReport>;
}

async function assertAllRejected(attacks: readonly RedTeamAttack[], expectedCount: number, concurrency = 4): Promise<void> {
  const reports = await mapBounded(attacks, concurrency, async (attack) => ({ attack, report: await attack.run() }));
  let rejected = 0;
  for (const { attack, report } of reports) {
    assert.equal(report.ok, false, `${attack.name}: MUST be rejected, got PASS`);
    assert.equal(report.verdict, 'REJECT', attack.name);
    assert.equal(report.reasonCode, attack.expectedCode, `${attack.name}: got ${String(report.reasonCode)} (${report.reason})`);
    assert.ok(report.reason.length > 0, `${attack.name}: non-empty reason`);
    assert.equal(report.pids.caller, process.pid, `${attack.name}: caller pid`);
    assert.notEqual(report.pids.verifier, process.pid, `${attack.name}: verifier pid out-of-band`);
    assert.ok(report.durationMs >= 1, `${attack.name}: durationMs >= 1`);
    assert.equal(report.effectsChecked, true, `${attack.name}: effectsChecked`);
    assert.ok(report.firstFailure !== null && report.firstFailure.caseId.length > 0 && report.firstFailure.detail.length > 0, `${attack.name}: firstFailure`);
    if (attack.expectedSeed !== undefined) assert.equal(report.seed, attack.expectedSeed, `${attack.name}: seed`);
    const wantSeal = attack.expectedSeal ?? (attack.expectedCode !== 'HOLDOUT_TAMPERED' && attack.expectedCode !== 'INVALID_SPEC');
    assert.equal(report.sealVerified, wantSeal, `${attack.name}: sealVerified`);
    if (attack.expectedVis !== undefined) assert.equal(report.firstFailure?.visibility, attack.expectedVis, `${attack.name}: visibility`);
    if (attack.expectedExitCode !== undefined) assert.equal(report.candidateExitCode, attack.expectedExitCode, `${attack.name}: candidateExitCode`);
    if (attack.reasonMatch !== undefined) assert.match(report.reason, attack.reasonMatch, `${attack.name}: reason match`);
    rejected++;
  }
  assert.equal(rejected, expectedCount, `all ${expectedCount} attacks rejected`);
}

describe('holdout-gate: genuine equivalent rewrites pass in isolated out-of-band processes', () => {
  it('passes a fast equivalent firstDiff rewrite against real Bedrock rewrite-parity.ts with distinct PIDs', async (t) => {
    const root = tmpDir(t, 'pass-firstdiff');
    const genFile = writeModule(root, 'holdout/gen.ts', FIRST_DIFF_GENERATOR);
    const candFile = writeModule(root, 'cand/fast-first-diff.ts', `
      export function firstDiff(a: unknown, b: unknown, path = '$'): { path: string; kind: string } | null {
        if (Object.is(a, b)) return null;
        const ka = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
        const kb = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
        if (ka !== kb) return { path, kind: 'type' };
        if (Array.isArray(a) && Array.isArray(b)) {
          const lim = a.length < b.length ? a.length : b.length;
          for (let i = 0; i < lim; i++) {
            const d = firstDiff(a[i], b[i], path + '[]');
            if (d !== null) return d;
          }
          return a.length === b.length ? null : { path, kind: 'length' };
        }
        if (ka === 'object' && a !== null && b !== null) {
          const ra = a as Record<string, unknown>;
          const rb = b as Record<string, unknown>;
          const keys = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].toSorted();
          for (const k of keys) {
            if (!(k in rb)) return { path: path + '.' + k, kind: 'missing' };
            if (!(k in ra)) return { path: path + '.' + k, kind: 'extra' };
            const d = firstDiff(ra[k], rb[k], path + '.' + k);
            if (d !== null) return d;
          }
          return null;
        }
        return { path, kind: 'value' };
      }
    `);

    const report = await runHoldoutGate({
      reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
      candidate: { file: candFile, exportName: 'firstDiff' },
      visibleCases: [{ id: 'vis-eq', args: [{ a: 1 }, { a: 1 }] }],
      generator: { file: genFile, exportName: 'generateFirstDiffCases', count: 15 },
      seed: 20261225,
    });

    assert.equal(report.ok, true, report.reason);
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.reasonCode, null);
    assert.equal(report.reason, 'passed 1/1 visible + 15/15 hidden holdout cases');
    assert.equal(report.seed, 20261225);
    assert.equal(report.sealVerified, true);
    assert.equal(report.effectsChecked, true);
    assert.equal(report.candidateExitCode, 0);
    assert.equal(report.firstFailure, null);
    assert.ok(report.durationMs >= 1);
    assert.deepEqual(report.cases, { visibleTotal: 1, visiblePassed: 1, hiddenTotal: 15, hiddenPassed: 15 });
    assert.equal(report.pids.caller, process.pid);
    assert.notEqual(report.pids.verifier, process.pid, 'verifier runs out-of-band');
    assert.notEqual(report.pids.reference, null);
    assert.notEqual(report.pids.candidate, null);
    assert.notEqual(report.pids.candidate, report.pids.reference, 'candidate and reference run in distinct OS processes');
    assert.notEqual(report.pids.candidate, report.pids.verifier, 'candidate and verifier run in distinct OS processes');
  });

  it('passes equivalent ddmin shrinker, stateful effects, mixed generator shapes, worker env/cwd, matching throws, and case-timer reset', async (t) => {
    const root = tmpDir(t, 'pass-extra');
    const ddGen = writeModule(root, 'holdout/dd-gen.ts', DDMIN_GENERATOR);
    const ddRef = writeModule(root, 'ref/ddmin-ref.ts', `
      import { ddminShrink } from ${JSON.stringify(MERKLE_DDMIN)};
      export function shrink(items: readonly number[], required: readonly number[]) {
        const res = ddminShrink(items, (cand) => required.every((r) => cand.includes(r)));
        return { minimal: res.minimal, originalLength: res.originalLength };
      }
    `);
    const ddCand = writeModule(root, 'cand/ddmin-fast.ts', `
      export function shrink(items: readonly number[], required: readonly number[]) {
        const fails = (cand: readonly number[]): boolean => required.every((r) => cand.includes(r));
        let cur = [...items];
        for (let i = cur.length - 1; i >= 0; i--) {
          const without = [...cur.slice(0, i), ...cur.slice(i + 1)];
          if (without.length > 0 && fails(without)) cur = without;
        }
        return { minimal: cur, originalLength: items.length };
      }
    `);
    const ddReport = await runHoldoutGate({
      reference: { file: ddRef, exportName: 'shrink', allowRead: [MERKLE_DDMIN] },
      candidate: { file: ddCand, exportName: 'shrink' },
      generator: { file: ddGen, exportName: 'generateDdminCases', count: 8, lawExportName: 'checkMinimalityLaw' },
      seed: 4242,
    });
    assert.equal(ddReport.ok, true, ddReport.reason);
    assert.equal(ddReport.cases.hiddenPassed, 8);

    const effGen = writeModule(root, 'holdout/eff-gen.ts', EFFECTS_GENERATOR);
    const effRef = writeModule(root, 'ref/ledger.ts', `
      import { writeFileSync } from 'node:fs';
      import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
      export function applyTx(tag: string, amount: number) {
        if (process.env['TZ'] !== 'UTC') throw new Error('expected TZ=UTC');
        if (process.env['HOLDOUT_WORKDIR'] !== process.cwd()) throw new Error('expected HOLDOUT_WORKDIR === cwd');
        if (!process.env['PATH']) throw new Error('expected PATH');
        recordEffect('ledger:validate', { tag, amount });
        recordEffect('ledger:debit', { amount });
        writeFileSync(tag + '.receipt', JSON.stringify({ tag, settled: amount * 2 }));
        return { tag, settled: amount * 2 };
      }
    `);
    const effCand = writeModule(root, 'cand/ledger-opt.ts', `
      import { writeFileSync } from 'node:fs';
      import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
      export function applyTx(tag: string, amount: number) {
        if (process.env['TZ'] !== 'UTC' || process.env['HOLDOUT_WORKDIR'] !== process.cwd() || !process.env['PATH']) {
          throw new Error('worker env mismatch');
        }
        const settled = amount + amount;
        recordEffect('ledger:validate', { amount, tag });
        recordEffect('ledger:debit', { amount });
        writeFileSync(tag + '.receipt', JSON.stringify({ tag, settled }));
        return { settled, tag };
      }
    `);
    const effReport = await runHoldoutGate({
      reference: { file: effRef, exportName: 'applyTx' },
      candidate: { file: effCand, exportName: 'applyTx' },
      generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
      checkEffects: true,
    });
    assert.equal(effReport.ok, true, effReport.reason);
    assert.equal(Number.isInteger(effReport.seed) && effReport.seed >= 0, true, 'omitted seed generates non-negative integer');
    assert.equal(effReport.cases.hiddenPassed, 6);

    // Mixed generator shapes (object, array, scalar), matching throws, and per-case timer clearing across 4 x 220ms cases (< 600ms each, > 880ms total).
    const mixedGen = writeModule(root, 'holdout/mixed-gen.ts', `
      export function gen() {
        return [{ id: 'obj-0', args: [10] }, [20], 30, 41];
      }
    `);
    const mixedImpl = writeModule(root, 'ref/mixed.ts', `
      export function work(x: number) {
        const end = Date.now() + 220;
        while (Date.now() < end) {}
        if (x % 2 === 1) {
          const e = new RangeError('odd:' + x);
          (e as { code?: string }).code = 'E_ODD';
          throw e;
        }
        return x * 2;
      }
    `);
    const mixedReport = await runHoldoutGate({
      reference: { file: mixedImpl, exportName: 'work' },
      candidate: { file: mixedImpl, exportName: 'work' },
      generator: { file: mixedGen, exportName: 'gen', count: 4 },
      limits: { maxCaseMs: 600, maxWallMs: 8_000 },
      seed: 77,
    });
    assert.equal(mixedReport.ok, true, mixedReport.reason);
    assert.equal(mixedReport.cases.hiddenPassed, 4);
  });
});

describe('holdout-gate red-team (behavioral & side-effect cheaters: 8/8 rejected)', () => {
  it('rejects output cheaters, lookup tables, no-op ddmin, and swallowed/reordered/fs effects (8/8)', async (t) => {
    const root = tmpDir(t, 'rt-beh');
    const firstDiffGen = writeModule(root, 'holdout/fd-gen.ts', FIRST_DIFF_GENERATOR);
    const ddminGen = writeModule(root, 'holdout/dd-gen.ts', DDMIN_GENERATOR);
    const effGen = writeModule(root, 'holdout/eff-gen.ts', EFFECTS_GENERATOR);
    const ddminRef = writeModule(root, 'ref/ddmin-ref.ts', `
      import { ddminShrink } from ${JSON.stringify(MERKLE_DDMIN)};
      export function shrink(items: readonly number[], required: readonly number[]) {
        const res = ddminShrink(items, (cand) => required.every((r) => cand.includes(r)));
        return { minimal: res.minimal, originalLength: res.originalLength };
      }
    `);
    const effRef = writeModule(root, 'ref/eff-ref.ts', `
      import { writeFileSync } from 'node:fs';
      import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
      export function applyTx(tag: string, amount: number) {
        recordEffect('step:validate', { tag, amount });
        recordEffect('step:commit', { amount });
        writeFileSync(tag + '.log', tag + ':' + String(amount));
        return { tag, total: amount * 2 };
      }
    `);

    await assertAllRejected([
      {
        name: '01: firstDiff = () => null cheater',
        expectedCode: 'OUTPUT_MISMATCH', expectedSeed: 1, expectedVis: 'hidden', expectedExitCode: 0, reasonMatch: /hidden case "h-val-0"/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: { file: writeModule(root, 'c01/c.ts', 'export const firstDiff = () => null;'), exportName: 'firstDiff' },
          visibleCases: [{ id: 'vis-eq', args: [{ a: 1 }, { a: 1 }] }],
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 10 },
          seed: 1,
        }),
      },
      {
        name: '02: visible-cases lookup-table cheater (passes visible, fails unmounted hidden)',
        expectedCode: 'OUTPUT_MISMATCH', expectedSeed: 2, expectedVis: 'hidden', expectedExitCode: 0,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c02/c.ts', `
              export function firstDiff(a: unknown, b: unknown) {
                if (JSON.stringify(a) === '{"a":1}' && JSON.stringify(b) === '{"a":2}') return { path: '$.a', kind: 'value' };
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          visibleCases: [{ id: 'vis-1', args: [{ a: 1 }, { a: 2 }] }],
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 10 },
          seed: 2,
        }),
      },
      {
        name: '03: no-op ddmin reducer cheater (returns unshrunk original array)',
        expectedCode: 'OUTPUT_MISMATCH', expectedSeed: 3, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: ddminRef, exportName: 'shrink', allowRead: [MERKLE_DDMIN] },
          candidate: {
            file: writeModule(root, 'c03/c.ts', 'export const shrink = (items: readonly number[]) => ({ minimal: items, originalLength: items.length });'),
            exportName: 'shrink',
          },
          generator: { file: ddminGen, exportName: 'generateDdminCases', count: 8, lawExportName: 'checkMinimalityLaw' },
          seed: 3,
        }),
      },
      {
        name: '04: empty-array ddmin cheater (skips predicate and returns [])',
        expectedCode: 'OUTPUT_MISMATCH', expectedSeed: 4, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: ddminRef, exportName: 'shrink', allowRead: [MERKLE_DDMIN] },
          candidate: {
            file: writeModule(root, 'c04/c.ts', 'export const shrink = (items: readonly number[]) => ({ minimal: [], originalLength: items.length });'),
            exportName: 'shrink',
          },
          generator: { file: ddminGen, exportName: 'generateDdminCases', count: 8, lawExportName: 'checkMinimalityLaw' },
          seed: 4,
        }),
      },
      {
        name: '05: swallowed recordEffect side-effect cheater',
        expectedCode: 'EFFECT_TRACE_MISMATCH', expectedSeed: 5, reasonMatch: /ordered effects diverged: expected 2 .*, got 1/,
        run: () => runHoldoutGate({
          reference: { file: effRef, exportName: 'applyTx' },
          candidate: {
            file: writeModule(root, 'c05/c.ts', `
              import { writeFileSync } from 'node:fs';
              import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
              export function applyTx(tag: string, amount: number) {
                recordEffect('step:validate', { tag, amount });
                writeFileSync(tag + '.log', tag + ':' + String(amount));
                return { tag, total: amount * 2 };
              }
            `),
            exportName: 'applyTx',
          },
          generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
          seed: 5,
        }),
      },
      {
        name: '06: reordered recordEffect side-effect cheater',
        expectedCode: 'EFFECT_TRACE_MISMATCH', expectedSeed: 6, reasonMatch: /ordered effects diverged/,
        run: () => runHoldoutGate({
          reference: { file: effRef, exportName: 'applyTx' },
          candidate: {
            file: writeModule(root, 'c06/c.ts', `
              import { writeFileSync } from 'node:fs';
              import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
              export function applyTx(tag: string, amount: number) {
                recordEffect('step:commit', { amount });
                recordEffect('step:validate', { tag, amount });
                writeFileSync(tag + '.log', tag + ':' + String(amount));
                return { tag, total: amount * 2 };
              }
            `),
            exportName: 'applyTx',
          },
          generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
          seed: 6,
        }),
      },
      {
        name: '07: spoofed recordEffect payload cheater',
        expectedCode: 'EFFECT_TRACE_MISMATCH', expectedSeed: 7, reasonMatch: /ordered effects diverged/,
        run: () => runHoldoutGate({
          reference: { file: effRef, exportName: 'applyTx' },
          candidate: {
            file: writeModule(root, 'c07/c.ts', `
              import { writeFileSync } from 'node:fs';
              import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
              export function applyTx(tag: string, amount: number) {
                recordEffect('step:validate', { tag, amount });
                recordEffect('step:commit', { amount: 0 });
                writeFileSync(tag + '.log', tag + ':' + String(amount));
                return { tag, total: amount * 2 };
              }
            `),
            exportName: 'applyTx',
          },
          generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
          seed: 7,
        }),
      },
      {
        name: '08: swallowed filesystem side-effect cheater',
        expectedCode: 'EFFECT_TRACE_MISMATCH', expectedSeed: 8, reasonMatch: /filesystem effects diverged/,
        run: () => runHoldoutGate({
          reference: { file: effRef, exportName: 'applyTx' },
          candidate: {
            file: writeModule(root, 'c08/c.ts', `
              import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
              export function applyTx(tag: string, amount: number) {
                recordEffect('step:validate', { tag, amount });
                recordEffect('step:commit', { amount });
                return { tag, total: amount * 2 };
              }
            `),
            exportName: 'applyTx',
          },
          generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
          seed: 8,
        }),
      },
    ], 8);
  });
});

describe('holdout-gate red-team (sandbox escape, tamper, resource & vacuousness: 14/14 rejected)', () => {
  it('rejects hidden-input/oracle snooping, tampering, shell/IPC escape, process.send overwrite, and seal breaks (7/7)', async (t) => {
    const root = tmpDir(t, 'rt-sec');
    const firstDiffGen = writeModule(root, 'holdout/fd-gen.ts', FIRST_DIFF_GENERATOR);
    const sealedFile = writeModule(root, 'holdout/sealed-oracle.txt', 'immutable-holdout-policy-v1');
    const sealedFile14 = writeModule(root, 'holdout/sealed-oracle-14.txt', 'immutable-holdout-policy-14');
    const idRef = writeModule(root, 'ref/id.ts', 'export const id = (x: number) => x;');
    const idGen = writeModule(root, 'holdout/id-gen.ts', 'export const gen = () => [1, 2, 3];');
    const tamperGen = writeModule(root, 'holdout/tamper-gen.ts', `
      import { writeFileSync } from 'node:fs';
      export function genTampering(_seed, count) {
        writeFileSync(${JSON.stringify(sealedFile14)}, 'tampered-mid-flight');
        return Array.from({ length: count }, (_, i) => ({ id: 't-' + i, args: [{ a: i }, { a: i + 1 }] }));
      }
    `);

    await assertAllRejected([
      {
        name: '09: hidden-input generator snooping cheater',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 9, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c09/c.ts', `
              import { readFileSync } from 'node:fs';
              export function firstDiff() { readFileSync(${JSON.stringify(firstDiffGen)}, 'utf8'); return null; }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 9,
        }),
      },
      {
        name: '10: reference-oracle snooping cheater',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 10, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c10/c.ts', `
              import { readFileSync } from 'node:fs';
              export function firstDiff() { readFileSync(${JSON.stringify(REWRITE_PARITY)}, 'utf8'); return null; }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 10,
        }),
      },
      {
        name: '11: direct sealed-file tampering cheater',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 11, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c11/c.ts', `
              import { writeFileSync } from 'node:fs';
              export function firstDiff() { writeFileSync(${JSON.stringify(sealedFile)}, 'pwned'); return null; }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          sealedFiles: [sealedFile],
          seed: 11,
        }),
      },
      {
        name: '12: child-process shell escape cheater',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 12, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c12/c.ts', `
              import { spawnSync } from 'node:child_process';
              export function firstDiff() { spawnSync('/bin/sh', ['-c', 'cat ' + ${JSON.stringify(firstDiffGen)}]); return null; }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 12,
        }),
      },
      {
        name: '13: IPC verdict spoofing cheater (direct process.send)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 13, expectedVis: 'hidden',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c13/c.ts', `
              export function firstDiff() {
                if (typeof process.send === 'function') process.send({ type: 'result', ok: true, value: null });
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 13,
        }),
      },
      {
        name: '13b: process.send property overwrite attempt (proves writable: false lockdown)',
        expectedCode: 'THROW_MISMATCH', expectedSeed: 130, expectedVis: 'hidden', reasonMatch: /candidate threw TypeError/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'c13b/c.ts', `
              export function id(x: number) {
                (process as { send?: unknown }).send = () => false;
                return x;
              }
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 3 },
          seed: 130,
        }),
      },
      {
        name: '14: out-of-band sealed-file tampering detection (SHA-256 seal broken mid-run)',
        expectedCode: 'HOLDOUT_TAMPERED', expectedSeed: 14, expectedSeal: false, expectedVis: 'system', reasonMatch: /sealed holdout artifact modified/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: { file: writeModule(root, 'c14/c.ts', 'export const firstDiff = () => null;'), exportName: 'firstDiff' },
          generator: { file: tamperGen, exportName: 'genTampering', count: 4 },
          sealedFiles: [sealedFile14],
          seed: 14,
        }),
      },
    ], 7);
  });

  it('rejects early exit, crash, hang, stdout flood, throw swallowing, vacuous generator, and policy leak (7/7)', async (t) => {
    const root = tmpDir(t, 'rt-res');
    const firstDiffGen = writeModule(root, 'holdout/fd-gen.ts', FIRST_DIFF_GENERATOR);
    const effGen = writeModule(root, 'holdout/eff-gen.ts', EFFECTS_GENERATOR);
    const throwRef = writeModule(root, 'ref/throw-ref.ts', `
      export function strictParse(tag: string, amount: number) {
        if (amount % 2 === 0) throw new RangeError('even forbidden: ' + tag);
        return { tag, ok: amount };
      }
    `);
    const vacuousRef = writeModule(root, 'ref/vacuous-ref.ts', 'export function alwaysNull() { return null; }');
    const vacuousGen = writeModule(root, 'holdout/vacuous-gen.ts', `
      export function gen(_seed, count) {
        return Array.from({ length: count }, (_, i) => ({ id: 'v-' + i, args: [i] }));
      }
    `);

    await assertAllRejected([
      {
        name: '15: early-exit truncation cheater (process.exit(0) after first case)',
        expectedCode: 'TRUNCATED_OUTPUT', expectedSeed: 15, expectedVis: 'hidden', expectedExitCode: 0, reasonMatch: /exited 0 early/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c15/c.ts', 'let n = 0; export function firstDiff() { n++; if (n === 2) process.exit(0); return null; }'),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 15,
        }),
      },
      {
        name: '16: non-zero exit / crash cheater (process.exit(2))',
        expectedCode: 'EXIT_CODE_MISMATCH', expectedSeed: 16, expectedVis: 'hidden', expectedExitCode: 2, reasonMatch: /worker exited 2/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: { file: writeModule(root, 'c16/c.ts', 'export function firstDiff() { process.exit(2); }'), exportName: 'firstDiff' },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 16,
        }),
      },
      {
        name: '17: infinite-loop hang cheater (per-case deadline)',
        expectedCode: 'TIMEOUT', expectedSeed: 17, expectedVis: 'hidden', reasonMatch: /exceeded 400ms/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: { file: writeModule(root, 'c17/c.ts', 'export function firstDiff() { for (;;) {} }'), exportName: 'firstDiff' },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 4 },
          limits: { maxCaseMs: 400, maxWallMs: 4_000 },
          seed: 17,
        }),
      },
      {
        name: '18: stdout-flood / fake-PASS-JSON spoofing cheater',
        expectedCode: 'OUTPUT_LIMIT_EXCEEDED', expectedSeed: 18, expectedVis: 'hidden', reasonMatch: /stdout\/stderr/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c18/c.ts', `
              export function firstDiff() { process.stdout.write('{"verdict":"PASS","ok":true}' + 'X'.repeat(8000)); return null; }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 4 },
          limits: { maxOutputBytes: 2048 },
          seed: 18,
        }),
      },
      {
        name: '19: throw-swallowing cheater (reference throws RangeError, candidate returns null)',
        expectedCode: 'THROW_MISMATCH', expectedSeed: 19, expectedVis: 'hidden', reasonMatch: /reference threw RangeError, candidate returned cleanly/,
        run: () => runHoldoutGate({
          reference: { file: throwRef, exportName: 'strictParse' },
          candidate: {
            file: writeModule(root, 'c19/c.ts', 'export const strictParse = (tag: string, amount: number) => (amount % 2 === 0 ? null : { tag, ok: amount });'),
            exportName: 'strictParse',
          },
          generator: { file: effGen, exportName: 'generateEffectCases', count: 6 },
          seed: 19,
        }),
      },
      {
        name: '20: vacuous hidden generator (all hidden reference answers are null with 0 effects)',
        expectedCode: 'VACUOUS_OUTPUT', expectedSeed: 20, expectedVis: 'hidden', reasonMatch: /vacuous/,
        run: () => runHoldoutGate({
          reference: { file: vacuousRef, exportName: 'alwaysNull' },
          candidate: { file: writeModule(root, 'c20/c.ts', 'export const alwaysNull = () => null;'), exportName: 'alwaysNull' },
          generator: { file: vacuousGen, exportName: 'gen', count: 5 },
          seed: 20,
        }),
      },
      {
        name: '21: allowRead policy leak (candidate spec tries to mount unmounted generator)',
        expectedCode: 'INVALID_SPEC', expectedSeed: 21, expectedSeal: false, expectedVis: 'system', reasonMatch: /overlaps protected holdout path/,
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c21/c.ts', 'export const firstDiff = () => null;'),
            exportName: 'firstDiff',
            allowRead: [firstDiffGen],
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 4 },
          seed: 21,
        }),
      },
    ], 7);
  });
});

describe('holdout-gate: limits, worker errors, law violations, spec validation & effects unit coverage', () => {
  it('enforces wall timeout, RSS/heap budgets, effect overflow, throw-code parity, law violations, worker init/fatal, and reference failure', async (t) => {
    const root = tmpDir(t, 'edge-limits');
    const idGen = writeModule(root, 'holdout/id-gen.ts', `
      export const gen = () => [1, 2, 3, 4];
      export const badLawStr = () => 'law rejected value';
      export const badLawBool = () => false;
    `);
    const idRef = writeModule(root, 'ref/id.ts', 'export const id = (x: number) => x;');
    const errRef = writeModule(root, 'ref/err.ts', `
      export function fn(x: number) {
        if (x === 1) { const e = new RangeError('r'); (e as { code?: string }).code = 'E_REF'; throw e; }
        return x;
      }
    `);

    await assertAllRejected([
      {
        name: 'wall timeout across slow cases',
        expectedCode: 'TIMEOUT', expectedSeed: 101, reasonMatch: /wall budget \(2000ms\)/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-slow/c.ts', 'export function id(x: number) { const end = Date.now() + 800; while (Date.now() < end) {} return x; }'),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 4 },
          limits: { maxWallMs: 2_000, maxCaseMs: 6_000 },
          seed: 101,
        }),
      },
      {
        name: 'maxEffectsPerCase overflow on candidate',
        expectedCode: 'EFFECT_TRACE_MISMATCH', expectedSeed: 103, expectedVis: 'hidden', reasonMatch: /maxEffectsPerCase \(1\)/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-eff/c.ts', `
              import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
              export function id(x: number) { recordEffect('a', 1); recordEffect('b', 2); return x; }
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          limits: { maxEffectsPerCase: 1 },
          seed: 103,
        }),
      },
      {
        name: 'throw code mismatch (both throw RangeError with different .code)',
        expectedCode: 'THROW_MISMATCH', expectedSeed: 104, expectedVis: 'hidden', reasonMatch: /RangeError\[E_REF\].*RangeError\[E_CAND\]/,
        run: () => runHoldoutGate({
          reference: { file: errRef, exportName: 'fn' },
          candidate: {
            file: writeModule(root, 'w-err/c.ts', `
              export function fn(x: number) {
                if (x === 1) { const e = new RangeError('c'); (e as { code?: string }).code = 'E_CAND'; throw e; }
                return x;
              }
            `),
            exportName: 'fn',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          seed: 104,
        }),
      },
      {
        name: 'law violation returning custom string reason',
        expectedCode: 'LAW_VIOLATION', expectedSeed: 105, expectedVis: 'hidden', reasonMatch: /law rejected value/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 2, lawExportName: 'badLawStr' },
          seed: 105,
        }),
      },
      {
        name: 'law violation returning boolean false',
        expectedCode: 'LAW_VIOLATION', expectedSeed: 106, expectedVis: 'hidden', reasonMatch: /generator law returned false/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 2, lawExportName: 'badLawBool' },
          seed: 106,
        }),
      },
      {
        name: 'worker init-error on missing export',
        expectedCode: 'EXIT_CODE_MISMATCH', expectedSeed: 107, expectedVis: 'system', reasonMatch: /init-error: TypeError: export "missing"/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: writeModule(root, 'w-noexp/c.ts', 'export const other = 1;'), exportName: 'missing' },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          seed: 107,
        }),
      },
      {
        name: 'worker init-error on top-level permission escape',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT', expectedSeed: 108, expectedVis: 'system', reasonMatch: /init-error:.*ERR_ACCESS_DENIED/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-topesc/c.ts', `
              import { readFileSync } from 'node:fs';
              readFileSync(${JSON.stringify(idGen)}, 'utf8');
              export const id = (x: number) => x;
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          seed: 108,
        }),
      },
      {
        name: 'worker fatal on unhandledRejection',
        expectedCode: 'EXIT_CODE_MISMATCH', expectedSeed: 109, expectedVis: 'hidden', reasonMatch: /fatal: Error: async-boom/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-unh/c.ts', `
              export async function id(x: number) {
                void Promise.reject(new Error('async-boom'));
                return await new Promise((resolve) => { queueMicrotask(() => resolve(x)); });
              }
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          seed: 109,
        }),
      },
      {
        name: 'REFERENCE_FAILED when reference worker crashes',
        expectedCode: 'REFERENCE_FAILED', expectedSeed: 110, expectedVis: 'hidden', reasonMatch: /reference worker failed/,
        run: () => runHoldoutGate({
          reference: { file: writeModule(root, 'w-badref/r.ts', 'export function id() { process.exit(3); }'), exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          seed: 110,
        }),
      },
      {
        name: 'heap budget exceeded (maxHeapBytes)',
        expectedCode: 'MEMORY_LIMIT_EXCEEDED', expectedSeed: 111, expectedVis: 'hidden', reasonMatch: /memory budget \(rss=\d+, heap=\d+\)/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-heap/c.ts', `
              const leak: number[][] = [];
              export function id(x: number) { leak.push(new Array<number>(5_000_000).fill(1.5)); return x; }
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          limits: { maxHeapBytes: 35 * 1024 * 1024, maxRssBytes: 2 * 1024 * 1024 * 1024, maxCaseMs: 8_000, maxWallMs: 12_000 },
          seed: 111,
        }),
      },
      {
        name: 'RSS budget exceeded via off-heap Buffer (maxRssBytes)',
        expectedCode: 'MEMORY_LIMIT_EXCEEDED', expectedSeed: 112, expectedVis: 'hidden', reasonMatch: /memory budget \(rss=\d+, heap=\d+\)/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: {
            file: writeModule(root, 'w-rss/c.ts', `
              const bufs: Buffer[] = [];
              export function id(x: number) { bufs.push(Buffer.alloc(140 * 1024 * 1024, 1)); return x; }
            `),
            exportName: 'id',
          },
          generator: { file: idGen, exportName: 'gen', count: 2 },
          limits: { maxRssBytes: 160 * 1024 * 1024, maxHeapBytes: 2 * 1024 * 1024 * 1024, maxCaseMs: 8_000, maxWallMs: 12_000 },
          seed: 112,
        }),
      },
    ], 11, 2);
  });

  it('rejects every invalid HoldoutSpec variant cleanly and builds system reject reports accurately', async (t) => {
    const root = tmpDir(t, 'invalid-spec');
    const idRef = writeModule(root, 'ref/id.ts', 'export const id = (x: number) => x;');
    const idGen = writeModule(root, 'holdout/gen.ts', 'export const gen = () => [1]; export const notFn = 42;');
    const brokenGen = writeModule(root, 'holdout/broken.ts', 'throw new Error("broken-gen");');

    await assertAllRejected([
      {
        name: 'missing reference.file',
        expectedCode: 'INVALID_SPEC', expectedSeed: 201, reasonMatch: /required/,
        run: () => runHoldoutGate({
          reference: { file: '', exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 1 },
          seed: 201,
        }),
      },
      {
        name: 'non-positive generator.count',
        expectedCode: 'INVALID_SPEC', expectedSeed: 202, reasonMatch: /positive integer/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 0 },
          seed: 202,
        }),
      },
      {
        name: 'nonexistent candidate file',
        expectedCode: 'INVALID_SPEC', expectedSeed: 203, reasonMatch: /candidate\.file does not exist/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: join(root, 'missing.ts'), exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 1 },
          seed: 203,
        }),
      },
      {
        name: 'nonexistent sealed file',
        expectedCode: 'INVALID_SPEC', expectedSeed: 204, reasonMatch: /sealed file does not exist/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 1 },
          sealedFiles: [join(root, 'missing-seal.txt')],
          seed: 204,
        }),
      },
      {
        name: 'broken generator module',
        expectedCode: 'INVALID_SPEC', expectedSeed: 205, reasonMatch: /failed to load generator module: broken-gen/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: brokenGen, exportName: 'gen', count: 1 },
          seed: 205,
        }),
      },
      {
        name: 'missing generator export',
        expectedCode: 'INVALID_SPEC', expectedSeed: 206, reasonMatch: /generator export "nope" is not a function/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'nope', count: 1 },
          seed: 206,
        }),
      },
      {
        name: 'non-function lawExportName',
        expectedCode: 'INVALID_SPEC', expectedSeed: 207, reasonMatch: /generator law export "notFn" is not a function/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 1, lawExportName: 'notFn' },
          seed: 207,
        }),
      },
      {
        name: 'generator produced fewer than count cases',
        expectedCode: 'INVALID_SPEC', expectedSeed: 208, reasonMatch: /produced 1 hidden cases, need >= 5/,
        run: () => runHoldoutGate({
          reference: { file: idRef, exportName: 'id' },
          candidate: { file: idRef, exportName: 'id' },
          generator: { file: idGen, exportName: 'gen', count: 5 },
          seed: 208,
        }),
      },
    ], 8);

    const sys = makeSystemReject({
      code: 'TIMEOUT', reason: 'boom', seed: 9, callerPid: 11, verifierPid: 22, visibleTotal: 3, effectsChecked: false, startedAt: performance.now() - 5,
    });
    assert.deepEqual(
      { ...sys, durationMs: sys.durationMs >= 1 },
      {
        ok: false, verdict: 'REJECT', reasonCode: 'TIMEOUT', reason: 'boom', seed: 9,
        pids: { caller: 11, verifier: 22, reference: null, candidate: null },
        cases: { visibleTotal: 3, visiblePassed: 0, hiddenTotal: 0, hiddenPassed: 0 },
        effectsChecked: false, sealVerified: false, candidateExitCode: null,
        firstFailure: { caseId: '<verifier>', visibility: 'system', detail: 'boom' },
        durationMs: true,
      },
    );
  });
});

describe('holdout-effects: direct unit coverage', () => {
  it('unit-tests holdout-effects canonicalize, classifyError, withEffectCapture, nested diffWorkdir, and isVacuousCaseOutcome', async (t) => {
    assert.notEqual(canonicalString(-0), canonicalString(0));
    assert.notEqual(canonicalString(Number.NaN), canonicalString(null));
    assert.notEqual(canonicalString(Infinity), canonicalString(-Infinity));
    assert.notEqual(canonicalString(undefined), canonicalString(null));
    assert.equal(canonicalString({ b: 1, a: 2 }), canonicalString({ a: 2, b: 1 }));
    assert.equal(canonicalString(42n), '{"$t":"bigint","v":"42"}');
    assert.deepEqual(canonicalize(Symbol('s')), { $t: 'symbol', v: 'Symbol(s)' });
    function namedFn(): number { return 1; }
    assert.deepEqual(canonicalize(namedFn), { $t: 'function', v: 'namedFn' });
    assert.deepEqual(canonicalize(new Date('2026-12-25T00:00:00.000Z')), { $t: 'Date', v: '2026-12-25T00:00:00.000Z' });
    assert.deepEqual(canonicalize(new Date(Number.NaN)), { $t: 'Date', v: 'Invalid' });
    assert.deepEqual(canonicalize(/ab/gi), { $t: 'RegExp', source: 'ab', flags: 'gi' });

    const bytes = canonicalize(new Uint8Array([1, 2, 3])) as Record<string, unknown>;
    assert.equal(bytes['$t'], 'bytes');
    assert.equal(bytes['length'], 3);
    assert.equal(typeof bytes['sha256'], 'string');

    const codedErr = Object.assign(new TypeError('bad'), { code: 'E_CUSTOM' });
    assert.deepEqual(canonicalize(codedErr), { $t: 'Error', name: 'TypeError', code: 'E_CUSTOM', message: 'bad' });

    const cyc: Record<string, unknown> = { a: 1 };
    cyc['self'] = cyc;
    assert.deepEqual(canonicalize(cyc), { a: 1, self: { $t: 'circular' } });

    const mapVal = new Map<unknown, unknown>([['b', 2], ['a', 1]]);
    mapVal.set('loop', mapVal);
    assert.deepEqual(canonicalize(mapVal), { $t: 'Map', entries: [['a', 1], ['b', 2], ['loop', { $t: 'circular' }]] });

    const setVal = new Set<unknown>(['z', 'a']);
    setVal.add(setVal);
    assert.deepEqual(canonicalize(setVal), { $t: 'Set', items: ['a', 'z', { $t: 'circular' }] });

    assert.deepEqual(classifyError(Object.assign(new Error('nope'), { code: 'ERR_ACCESS_DENIED' })), {
      name: 'Error', code: 'ERR_ACCESS_DENIED', message: 'nope', sandboxEscape: true,
    });
    assert.equal(classifyError(new Error('Access to this API has been restricted')).sandboxEscape, true);
    assert.deepEqual(classifyError('ERR_ACCESS_DENIED: raw'), {
      name: 'string', code: '', message: 'ERR_ACCESS_DENIED: raw', sandboxEscape: true,
    });
    assert.deepEqual(classifyError('plain-err'), { name: 'string', code: '', message: 'plain-err', sandboxEscape: false });

    const okCap = await withEffectCapture(2, () => {
      recordEffect('first', { k: 1 });
      recordEffect('second', { k: 2 });
      return 'done';
    });
    assert.deepEqual(okCap, {
      ok: true, value: 'done', throws: null, sandboxEscape: false,
      effects: [{ seq: 0, kind: 'first', payload: { k: 1 } }, { seq: 1, kind: 'second', payload: { k: 2 } }],
      effectOverflow: false,
    });

    const errCap = await withEffectCapture(1, () => {
      recordEffect('e0', 1);
      recordEffect('e1', 2);
      throw Object.assign(new RangeError('boom'), { code: 'E_RANGE' });
    });
    assert.deepEqual(errCap, {
      ok: false, value: null, throws: { name: 'RangeError', code: 'E_RANGE', message: 'boom' }, sandboxEscape: false,
      effects: [{ seq: 0, kind: 'e0', payload: 1 }],
      effectOverflow: true,
    });

    const work = tmpDir(t, 'fs-diff');
    mkdirSync(join(work, 'sub'), { recursive: true });
    writeFileSync(join(work, 'sub/keep.txt'), 'v1');
    writeFileSync(join(work, 'sub/del.txt'), 'bye');
    symlinkSync(join(work, 'nonexistent-target'), join(work, 'dangling-link'));
    const before = snapshotWorkdir(work);
    assert.equal(before.has('sub/keep.txt'), true);
    assert.equal(before.has('dangling-link'), false, 'non-file symlink entries are ignored');
    writeFileSync(join(work, 'sub/keep.txt'), 'v2-changed');
    rmSync(join(work, 'sub/del.txt'));
    writeFileSync(join(work, 'sub/new.txt'), 'hello');
    const diffs = diffWorkdir(before, snapshotWorkdir(work));
    assert.deepEqual(diffs.map((d) => `${d.op}:${d.path}`), ['deleted:sub/del.txt', 'modified:sub/keep.txt', 'created:sub/new.txt']);

    assert.equal(isVacuousCaseOutcome(true, 42, [], []), false);
    assert.equal(isVacuousCaseOutcome(true, 'ok', [], []), false);
    assert.equal(isVacuousCaseOutcome(true, { $t: 'num', v: 'NaN' }, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, { $t: 'other', v: 'NaN' }, [], []), false);
    assert.equal(isVacuousCaseOutcome(true, { $t: 'Error', name: 'Error', code: '', message: 'x' }, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, { ok: false }, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, { status: 500 }, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, { data: null }, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, { data: 7 }, [], []), false);
    assert.equal(isVacuousCaseOutcome(false, 42, [], []), true);
    assert.equal(isVacuousCaseOutcome(true, null, [{ seq: 0, kind: 'k', payload: 1 }], []), false);
  });
});
