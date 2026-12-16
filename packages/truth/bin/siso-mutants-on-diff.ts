#!/usr/bin/env node
// siso-mutants-on-diff: plan one mutant per changed, non-arid line of `git diff -U0 <base>` and write mutants.json rows
// that siso-ach-mutate runs unchanged. Prints the suppression table to stderr.
//   siso-mutants-on-diff.ts --repo DIR --base REF --invariant ID --test "CMD" [--out FILE] [--per-file N] [--per-diff N]
// Exit 0 = planned (possibly zero mutants), 2 = usage or git error.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { changedLines, planMutants, toMutantRows } from '../lib/mutants-on-diff.ts';

const fail = (m: string): never => { console.error(`siso-mutants-on-diff: ${m}`); process.exit(2); };
let v: Record<string, string | undefined> = {};
try {
  v = parseArgs({ options: { repo: { type: 'string', default: '.' }, base: { type: 'string' }, invariant: { type: 'string' }, test: { type: 'string' }, out: { type: 'string' }, 'per-file': { type: 'string' }, 'per-diff': { type: 'string' } } }).values;
} catch (e) { fail(String(e)); }
const repo = resolve(v['repo'] ?? '.');
const base = v['base'] ?? fail('--base REF is required');
const invariant = v['invariant'] ?? fail('--invariant ID is required');
const test = v['test'] ?? fail('--test CMD is required');
const diff = spawnSync('git', ['-C', repo, 'diff', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', base, '--', '*.ts', '*.tsx'], { encoding: 'utf8', maxBuffer: 64 << 20 });
if (diff.status !== 0) fail(`git diff failed: ${diff.stderr.trim()}`);
const num = (k: string): number | undefined => (v[k] === undefined ? undefined : Number(v[k]));
const perFile = num('per-file');
const perDiff = num('per-diff');
const plan = planMutants(changedLines(diff.stdout), (f) => readFileSync(join(repo, f), 'utf8'), { ...(perFile ? { perFile } : {}), ...(perDiff ? { perDiff } : {}) });
const body = `${JSON.stringify({ mutants: toMutantRows(plan, invariant, test) }, null, 2)}\n`;
if (v['out']) writeFileSync(resolve(v['out']), body); else process.stdout.write(body);
console.error(`mutants-on-diff: ${plan.mutants.length} planned; suppressed ${JSON.stringify(plan.suppressed)}; capped ${plan.capped}, no operator ${plan.noOperator}, ambiguous ${plan.ambiguous}`);
