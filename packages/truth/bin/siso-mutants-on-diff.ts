#!/usr/bin/env node
// siso-mutants-on-diff: plan one mutant per changed, non-arid line of `git diff -U0 <base>` and write mutants.json rows
// that siso-ach-mutate runs unchanged. Prints the suppression table to stderr.
//   siso-mutants-on-diff.ts --repo DIR --base REF --invariant ID --test "CMD" [--out FILE] [--per-file N] [--per-diff N] [--allow-cap]
// Exit 0 = all non-arid changed lines planned (no silent cap), 1 = capped mutants dropped without --allow-cap, 2 = usage or git error.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { changedLines, planMutants, toMutantRows } from '../lib/mutants-on-diff.ts';

const fail = (m: string): never => { console.error(`siso-mutants-on-diff: ${m}`); process.exit(2); };
let v: Record<string, string | boolean | undefined> = {};
try {
  v = parseArgs({ options: { repo: { type: 'string', default: '.' }, base: { type: 'string' }, invariant: { type: 'string' }, test: { type: 'string' }, out: { type: 'string' }, 'per-file': { type: 'string' }, 'per-diff': { type: 'string' }, 'allow-cap': { type: 'boolean', default: false } } }).values;
} catch (e) { fail(String(e)); }
const strOpt = (k: string): string | undefined => (typeof v[k] === 'string' ? v[k] : undefined);
const repo = resolve(strOpt('repo') ?? '.');
const base = strOpt('base') ?? fail('--base REF is required');
const invariant = strOpt('invariant') ?? fail('--invariant ID is required');
const test = strOpt('test') ?? fail('--test CMD is required');
const diff = spawnSync('git', ['-C', repo, 'diff', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', base, '--', '*.ts', '*.tsx'], { encoding: 'utf8', maxBuffer: 64 << 20 });
if (diff.status !== 0) fail(`git diff failed: ${diff.stderr.trim()}`);
const num = (k: string): number | undefined => { const raw = strOpt(k); return raw === undefined ? undefined : Number(raw); };
const perFile = num('per-file');
const perDiff = num('per-diff');
const allowCap = v['allow-cap'] === true;
const plan = planMutants(changedLines(diff.stdout), (f) => readFileSync(join(repo, f), 'utf8'), { ...(perFile ? { perFile } : {}), ...(perDiff ? { perDiff } : {}) });
const body = `${JSON.stringify({ mutants: toMutantRows(plan, invariant, test) }, null, 2)}\n`;
const outPath = strOpt('out');
if (outPath) writeFileSync(resolve(outPath), body); else process.stdout.write(body);
console.error(`mutants-on-diff: ${plan.mutants.length} planned; suppressed ${JSON.stringify(plan.suppressed)}; capped ${plan.capped}, no operator ${plan.noOperator}, ambiguous ${plan.ambiguous}`);
if (plan.capped > 0 && !allowCap) {
  console.error(`mutants-on-diff: FAIL — ${plan.capped} mutant(s) capped; raise --per-file/--per-diff or pass --allow-cap`);
  process.exitCode = 1;
}
