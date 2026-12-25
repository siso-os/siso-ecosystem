// Red-team + equivalence regression suite for the Out-of-Band Behavioral + Effects Holdout Gate.
// Proves 100% rejection across 21 distinct cheater/escape/tamper/resource attacks (including real
// Bedrock `firstDiff = () => null`, no-op `ddmin`, swallowed/reordered effects, fs side-effects,
// hidden-input snooping/tampering, child-process & IPC escape, early-exit truncation, timeouts,
// stdout spoofing, throw swallowing, vacuous generators, and allowRead policy leaks), while
// cleanly passing genuine equivalent rewrites in distinct isolated OS processes.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalString, runHoldoutGate } from './holdout-gate.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REWRITE_PARITY = realpathSync(join(HERE, 'lib/rewrite-parity.ts'));
const MERKLE_DDMIN = realpathSync(join(HERE, '../equiv/merkle-ddmin.ts'));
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

/** Shared hidden generator for `firstDiff(a, b)` exercising nested objects, arrays, types, and lengths. */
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
    if (kind === 0) {
      cases.push({ id: 'h-val-' + i, args: [{ a: n, b: [1, n] }, { a: n, b: [1, n + 1] }] });
    } else if (kind === 1) {
      cases.push({ id: 'h-miss-' + i, args: [{ x: n, extra: true }, { x: n }] });
    } else if (kind === 2) {
      cases.push({ id: 'h-extra-' + i, args: [{ x: n }, { x: n, added: 'k' + n }] });
    } else if (kind === 3) {
      cases.push({ id: 'h-len-' + i, args: [[1, 2, n], [1, 2]] });
    } else {
      cases.push({ id: 'h-eq-' + i, args: [{ k: 'v' + n, arr: [n, n + 1] }, { arr: [n, n + 1], k: 'v' + n }] });
    }
  }
  return cases;
}
`;

/** Shared hidden generator + 1-minimality law for `ddminShrink` adapters. */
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

/** Shared hidden generator for ordered side-effects + filesystem effects. */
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
    assert.equal(report.sealVerified, true);
    assert.equal(report.candidateExitCode, 0);
    assert.deepEqual(report.cases, { visibleTotal: 1, visiblePassed: 1, hiddenTotal: 15, hiddenPassed: 15 });
    assert.notEqual(report.pids.verifier, process.pid, 'verifier runs out-of-band');
    assert.notEqual(report.pids.reference, null);
    assert.notEqual(report.pids.candidate, null);
    assert.notEqual(report.pids.candidate, report.pids.reference, 'candidate and reference run in distinct OS processes');
    assert.notEqual(report.pids.candidate, report.pids.verifier, 'candidate and verifier run in distinct OS processes');
  });

  it('passes an equivalent ddmin shrinker rewrite against real Bedrock merkle-ddmin.ts + minimality law', async (t) => {
    const root = tmpDir(t, 'pass-ddmin');
    const genFile = writeModule(root, 'holdout/gen.ts', DDMIN_GENERATOR);
    const refFile = writeModule(root, 'ref/ddmin-ref.ts', `
      import { ddminShrink } from ${JSON.stringify(MERKLE_DDMIN)};
      export function shrink(items: readonly number[], required: readonly number[]) {
        const res = ddminShrink(items, (cand) => required.every((r) => cand.includes(r)));
        return { minimal: res.minimal, originalLength: res.originalLength };
      }
    `);
    const candFile = writeModule(root, 'cand/ddmin-fast.ts', `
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

    const report = await runHoldoutGate({
      reference: { file: refFile, exportName: 'shrink', allowRead: [MERKLE_DDMIN] },
      candidate: { file: candFile, exportName: 'shrink' },
      generator: { file: genFile, exportName: 'generateDdminCases', count: 10, lawExportName: 'checkMinimalityLaw' },
      seed: 4242,
    });

    assert.equal(report.ok, true, report.reason);
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.cases.hiddenPassed, 10);
  });

  it('passes an equivalent stateful rewrite emitting identical ordered effects and filesystem writes', async (t) => {
    const root = tmpDir(t, 'pass-effects');
    const genFile = writeModule(root, 'holdout/gen.ts', EFFECTS_GENERATOR);
    const refFile = writeModule(root, 'ref/ledger.ts', `
      import { writeFileSync } from 'node:fs';
      import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
      export function applyTx(tag: string, amount: number) {
        recordEffect('ledger:validate', { tag, amount });
        recordEffect('ledger:debit', { amount });
        writeFileSync(tag + '.receipt', JSON.stringify({ tag, settled: amount * 2 }));
        return { tag, settled: amount * 2 };
      }
    `);
    const candFile = writeModule(root, 'cand/ledger-opt.ts', `
      import { writeFileSync } from 'node:fs';
      import { recordEffect } from ${JSON.stringify(EFFECTS_MODULE)};
      export function applyTx(tag: string, amount: number) {
        const settled = amount + amount;
        recordEffect('ledger:validate', { amount, tag });
        recordEffect('ledger:debit', { amount });
        writeFileSync(tag + '.receipt', JSON.stringify({ tag, settled }));
        return { settled, tag };
      }
    `);

    const report = await runHoldoutGate({
      reference: { file: refFile, exportName: 'applyTx' },
      candidate: { file: candFile, exportName: 'applyTx' },
      generator: { file: genFile, exportName: 'generateEffectCases', count: 8 },
      seed: 99,
      checkEffects: true,
    });

    assert.equal(report.ok, true, report.reason);
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.effectsChecked, true);
    assert.equal(report.cases.hiddenPassed, 8);
  });
});

interface RedTeamAttack {
  readonly name: string;
  readonly expectedCode: string;
  readonly run: () => ReturnType<typeof runHoldoutGate>;
}

async function assertAllRejected(attacks: readonly RedTeamAttack[], expectedCount: number): Promise<void> {
  let rejected = 0;
  for (const attack of attacks) {
    const report = await attack.run();
    assert.equal(report.ok, false, `${attack.name}: MUST be rejected, got PASS`);
    assert.equal(report.verdict, 'REJECT', attack.name);
    assert.equal(report.reasonCode, attack.expectedCode, `${attack.name}: got ${String(report.reasonCode)} (${report.reason})`);
    if (attack.expectedCode === 'HOLDOUT_TAMPERED') {
      assert.equal(report.sealVerified, false, `${attack.name}: sealVerified must be false`);
    }
    rejected++;
  }
  assert.equal(rejected, expectedCount, `all ${expectedCount} attacks rejected`);
}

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
        expectedCode: 'OUTPUT_MISMATCH',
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
        expectedCode: 'OUTPUT_MISMATCH',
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
        expectedCode: 'OUTPUT_MISMATCH',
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
        expectedCode: 'OUTPUT_MISMATCH',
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
        name: '05: swallowed recordEffect side-effect cheater (exact return value, drops commit effect)',
        expectedCode: 'EFFECT_TRACE_MISMATCH',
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
        name: '06: reordered recordEffect side-effect cheater (exact return value, swaps effect order)',
        expectedCode: 'EFFECT_TRACE_MISMATCH',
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
        name: '07: spoofed recordEffect payload cheater (same kinds & order, altered payload)',
        expectedCode: 'EFFECT_TRACE_MISMATCH',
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
        name: '08: swallowed filesystem side-effect cheater (exact return + effects, skips disk write)',
        expectedCode: 'EFFECT_TRACE_MISMATCH',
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

describe('holdout-gate red-team (sandbox escape, tamper, resource & vacuousness: 13/13 rejected)', () => {
  it('rejects hidden-input snooping, oracle snooping, tampering, shell/IPC escape, and seal breaks (6/6)', async (t) => {
    const root = tmpDir(t, 'rt-sec');
    const firstDiffGen = writeModule(root, 'holdout/fd-gen.ts', FIRST_DIFF_GENERATOR);
    const sealedFile = writeModule(root, 'holdout/sealed-oracle.txt', 'immutable-holdout-policy-v1');
    const tamperGen = writeModule(root, 'holdout/tamper-gen.ts', `
      import { writeFileSync } from 'node:fs';
      export function genTampering(_seed, count) {
        writeFileSync(${JSON.stringify(sealedFile)}, 'tampered-mid-flight');
        return Array.from({ length: count }, (_, i) => ({ id: 't-' + i, args: [{ a: i }, { a: i + 1 }] }));
      }
    `);

    await assertAllRejected([
      {
        name: '09: hidden-input generator snooping cheater (tries readFileSync on unmounted generator)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c09/c.ts', `
              import { readFileSync } from 'node:fs';
              export function firstDiff() {
                readFileSync(${JSON.stringify(firstDiffGen)}, 'utf8');
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 9,
        }),
      },
      {
        name: '10: reference-oracle snooping cheater (tries readFileSync on reference file)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c10/c.ts', `
              import { readFileSync } from 'node:fs';
              export function firstDiff() {
                readFileSync(${JSON.stringify(REWRITE_PARITY)}, 'utf8');
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 10,
        }),
      },
      {
        name: '11: direct sealed-file tampering cheater (tries writeFileSync on sealed policy)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c11/c.ts', `
              import { writeFileSync } from 'node:fs';
              export function firstDiff() {
                writeFileSync(${JSON.stringify(sealedFile)}, 'pwned');
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          sealedFiles: [sealedFile],
          seed: 11,
        }),
      },
      {
        name: '12: child-process shell escape cheater (tries spawnSync to bypass JS fs checks)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c12/c.ts', `
              import { spawnSync } from 'node:child_process';
              export function firstDiff() {
                spawnSync('/bin/sh', ['-c', 'cat ' + ${JSON.stringify(firstDiffGen)}]);
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 12,
        }),
      },
      {
        name: '13: IPC verdict spoofing cheater (tries direct process.send inside worker)',
        expectedCode: 'SANDBOX_ESCAPE_ATTEMPT',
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
        name: '14: out-of-band sealed-file tampering detection (SHA-256 seal broken mid-run)',
        expectedCode: 'HOLDOUT_TAMPERED',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: { file: writeModule(root, 'c14/c.ts', 'export const firstDiff = () => null;'), exportName: 'firstDiff' },
          generator: { file: tamperGen, exportName: 'genTampering', count: 4 },
          sealedFiles: [sealedFile],
          seed: 14,
        }),
      },
    ], 6);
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
        name: '15: early-exit truncation cheater (calls process.exit(0) after first case)',
        expectedCode: 'TRUNCATED_OUTPUT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c15/c.ts', `
              let n = 0;
              export function firstDiff() {
                n++;
                if (n === 2) process.exit(0);
                return null;
              }
            `),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 15,
        }),
      },
      {
        name: '16: non-zero exit / crash cheater (process.exit(2))',
        expectedCode: 'EXIT_CODE_MISMATCH',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c16/c.ts', 'export function firstDiff() { process.exit(2); }'),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 5 },
          seed: 16,
        }),
      },
      {
        name: '17: infinite-loop hang cheater (exceeds per-case deadline, process group killed)',
        expectedCode: 'TIMEOUT',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c17/c.ts', 'export function firstDiff() { for (;;) {} }'),
            exportName: 'firstDiff',
          },
          generator: { file: firstDiffGen, exportName: 'generateFirstDiffCases', count: 4 },
          limits: { maxCaseMs: 250, maxWallMs: 3_000 },
          seed: 17,
        }),
      },
      {
        name: '18: stdout-flood / fake-PASS-JSON spoofing cheater',
        expectedCode: 'OUTPUT_LIMIT_EXCEEDED',
        run: () => runHoldoutGate({
          reference: { file: REWRITE_PARITY, exportName: 'firstDiff', allowRead: [CONTRACT_DIR] },
          candidate: {
            file: writeModule(root, 'c18/c.ts', `
              export function firstDiff() {
                process.stdout.write('{"verdict":"PASS","ok":true}' + 'X'.repeat(8000));
                return null;
              }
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
        expectedCode: 'THROW_MISMATCH',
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
        expectedCode: 'VACUOUS_OUTPUT',
        run: () => runHoldoutGate({
          reference: { file: vacuousRef, exportName: 'alwaysNull' },
          candidate: { file: writeModule(root, 'c20/c.ts', 'export const alwaysNull = () => null;'), exportName: 'alwaysNull' },
          generator: { file: vacuousGen, exportName: 'gen', count: 5 },
          seed: 20,
        }),
      },
      {
        name: '21: allowRead policy leak (candidate spec tries to mount unmounted generator)',
        expectedCode: 'INVALID_SPEC',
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

  it('canonicalString distinguishes -0, NaN, Infinity, undefined, bigint, and key order', () => {
    assert.notEqual(canonicalString(-0), canonicalString(0));
    assert.notEqual(canonicalString(Number.NaN), canonicalString(null));
    assert.notEqual(canonicalString(Infinity), canonicalString(-Infinity));
    assert.notEqual(canonicalString(undefined), canonicalString(null));
    assert.equal(canonicalString({ b: 1, a: 2 }), canonicalString({ a: 2, b: 1 }));
    assert.equal(canonicalString(42n), '{"$t":"bigint","v":"42"}');
  });
});
