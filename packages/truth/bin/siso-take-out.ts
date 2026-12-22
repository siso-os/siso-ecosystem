#!/usr/bin/env node
// siso-take-out: for each feature on a list, take its code out in a throwaway copy, run the check the list names, and say
// whether that check noticed. The repo itself is never changed.
//   siso-take-out.ts --features FILE | --pairs GLOB [--repo DIR] [--only ID,.. | --shard i/n] [--jobs N] [--timeout SEC] [--out FILE] [--json]
// FILE: { features: [{ id, title, code: [path or glob], fn?, verifier }] }. A feature with no `code` uses its `paths`, so a
// feature-map.json works as it is. `fn` takes out only the functions of that name. No `verifier` means no check.
// --pairs needs no list: every file the glob names that has its own test beside it (a.ts, a.test.ts) is one feature.
// Answers: notices, only-starts (red only because nothing loads any more), blind (green with the feature gone), unjudged
// (the check was red or could not run before anything was taken out), no-check, no-code (nothing there to empty), and spare: the
// check notices, but none of the programs in gates.config.json (`prodEntrypoints`) uses that code, so what people get is unproven.
// Exit 0 = every check tried went red, 1 = at least one is blind, spare or unjudged, 2 = usage, or the runner could not start.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inShard, isRecord, parseJson, parseShard } from '../../contract/contract.api.ts';
import { declaredPrograms, reachOf, weighPrograms } from '../connected.ts';
import type { Weight } from '../connected.ts';
import { matchesAny, walk } from '../lib/inputs.ts';
import { filePairs, planTakeOuts, takeOutRows } from '../take-out.ts';
import type { Listed, Ran } from '../take-out.ts';

const fail = (m: string): never => { console.error(`siso-take-out: ${m}`); process.exit(2); };
const words = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null);

function listed(raw: unknown): Listed[] {
  const list = isRecord(raw) ? raw['features'] : undefined;
  if (!Array.isArray(list)) return fail('the list must be { "features": [ .. ] }');
  const seen = new Set<string>();
  return list.map((f: unknown): Listed => {
    if (!isRecord(f) || typeof f['id'] !== 'string' || f['id'] === '') return fail('every feature needs an id');
    const { id, title, fn, verifier = '' } = f, code = words(f['code'] ?? f['paths']);
    if (seen.has(id)) fail(`${id} is listed twice`);
    seen.add(id);
    if (typeof title !== 'string' || code === null || typeof verifier !== 'string' || (fn !== undefined && typeof fn !== 'string')) {
      return fail(`${id} needs a title, code (or paths) and a verifier, all text`);
    }
    return { id, title, code, verifier: verifier.trim(), ...(fn === undefined ? {} : { fn }) };
  });
}

let v: Record<string, string | boolean | undefined> = {};
try {
  v = parseArgs({ options: {
    repo: { type: 'string', default: '.' }, features: { type: 'string' }, pairs: { type: 'string' }, only: { type: 'string' },
    shard: { type: 'string' }, jobs: { type: 'string' },
    timeout: { type: 'string', default: '150' }, out: { type: 'string' }, json: { type: 'boolean', default: false },
  } }).values;
} catch (e) { fail(e instanceof Error ? e.message : String(e)); }
const text = (k: string): string | undefined => (typeof v[k] === 'string' ? v[k] : undefined);
const repo = resolve(text('repo') ?? '.'), from = text('features'), pairs = text('pairs'), tree = walk(repo);
if ((from === undefined) === (pairs === undefined)) fail('name one of --features FILE and --pairs GLOB');
if (from !== undefined && !existsSync(resolve(from))) fail(`${from} does not exist`);
const all = from === undefined ? filePairs(tree.filter((p) => matchesAny(p, [pairs ?? '']))) : listed(parseJson(readFileSync(resolve(from), 'utf8')));
if (all.length === 0) fail(pairs === undefined ? 'the list is empty' : `no file under ${pairs} has its own test beside it`);
const only = text('only')?.split(',').map((s) => s.trim()).filter(Boolean), asked = text('shard'), shard = asked === undefined ? null : parseShard(asked);
for (const id of only ?? []) if (!all.some((f) => f.id === id)) fail(`no feature ${id} on the list`);
if (asked !== undefined && shard === null) fail(`--shard ${asked}: i/n with 1 <= i <= n <= 64`);
if (only && shard) fail('--only and --shard do not combine');
const features = shard ? inShard(all, shard) : all.filter((f) => only?.includes(f.id) ?? true);

const missing = features.flatMap((f) => f.code.filter((c) => !tree.some((p) => matchesAny(p, [c]))).map((c) => `${f.id}: ${c}`));
if (missing.length > 0) fail(`the list names code that is not there:\n  ${missing.join('\n  ')}`);
const plan = planTakeOuts(features, (code) => tree.filter((p) => matchesAny(p, code)), (p) => readFileSync(join(repo, p), 'utf8'));

function run(): Ran[] {
  if (plan.length === 0) return [];
  let ledger: unknown = null, exit: string | number = 'none';
  const dir = mkdtempSync(join(tmpdir(), 'siso-take-out-')), file = (n: string): string => join(dir, n);
  try {
    writeFileSync(file('invariants.json'), JSON.stringify({ invariants: features.map((f) => ({ id: f.id, statement: f.title || f.id })) }));
    writeFileSync(file('mutants.json'), JSON.stringify({ mutants: plan }));
    const jobs = text('jobs'), runner = fileURLToPath(new URL('./siso-ach-mutate.ts', import.meta.url));
    const args = ['--repo', repo, '--invariants', file('invariants.json'), '--mutants', file('mutants.json'), '--out', file('ledger.json'),
      '--no-cache', '--mode', 'clone', '--timeout', text('timeout') ?? '150', '--with-parent', String(process.pid)];
    const r = spawnSync(process.execPath, [runner, ...args, ...(jobs === undefined ? [] : ['--jobs', jobs])], { stdio: ['ignore', 'ignore', 'inherit'] });
    exit = r.status ?? r.signal ?? exit;
    if (existsSync(file('ledger.json'))) ledger = parseJson(readFileSync(file('ledger.json'), 'utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const rows = isRecord(ledger) ? ledger['mutants'] : null;
  if (!Array.isArray(rows)) return fail(`the runner stopped with no verdicts (exit ${exit})`);
  return rows.filter(isRecord).map((m) => ({ id: String(m['id']), status: String(m['status']), reason: String(m['reason']) }));
}

const programs = declaredPrograms(repo);
let weights: Map<string, Weight> | null = null;
try { if (programs.length > 0) weights = await weighPrograms(repo, programs); } catch (e) {
  fail(`the programs in gates.config.json do not build:\n${e instanceof Error ? e.message : String(e)}`);
}
const rows = takeOutRows(features, plan, run(), (file) => weights === null || reachOf(weights.get(file)) === 'runs'), counts: Record<string, number> = {};
for (const r of rows) counts[r.answer] = (counts[r.answer] ?? 0) + 1;
const report = JSON.stringify({ schema: 'siso.take-out/1', counts, features: rows }, null, 2);
const out = text('out');
if (out !== undefined) { mkdirSync(dirname(resolve(out)), { recursive: true }); writeFileSync(resolve(out), `${report}\n`); }
if (v['json'] === true) console.log(report);
else {
  for (const r of rows) {
    const missed = r.parts.filter((p) => p.answer !== 'notices');
    console.log(`${r.answer.padEnd(11)} ${r.id}  ${r.title}${r.parts.length > 1 ? `  (${r.parts.length - missed.length} of ${r.parts.length} files)` : ''}`);
    if (r.answer !== 'no-check') for (const p of missed) console.log(`            ${p.answer}: ${p.file} (${p.reason})`);
  }
  console.log(`take-out: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'nothing on the list'}`);
}
process.exitCode = ['blind', 'spare', 'unjudged'].some((a) => counts[a] !== undefined) ? 1 : 0;
