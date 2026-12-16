// rule-pruner: the 2-strike false-positive law and the Tricorder cap (corpus/LEVERAGE-LADDER.json, gate 3).
//   A rule with >= 2 confirmed false positives (packages/lint/fp-strikes.json) is demoted from block to report-only;
//   while it still blocks on disk the pruner fails and names the demotion. Blocking rules per engine (ast-grep floor,
//   oxlint, oxlint type-aware) above the cap fail closed too, as does an unreadable config: never green by omission.
//   node packages/lint/rule-pruner.ts [--repo DIR]      exit 0 within the law, 1 a violation, 2 unreadable input
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, readJsonFile } from '../contract/contract.api.ts';

export const TRICORDER_CAP = 60;
export const FP_STRIKES = 2;
export type Mode = 'block' | 'report-only';
export interface Rule { readonly id: string; readonly engine: string; readonly mode: Mode }
export interface Strike { readonly rule: string; readonly ref: string }
export interface Verdict { readonly rules: readonly Rule[]; readonly blocking: Readonly<Record<string, number>>; readonly violations: readonly string[] }

/** Applies the 2-strike law, then the cap per engine. Pure: the same rules and strikes always give the same verdict. */
export function prune(rules: readonly Rule[], strikes: readonly Strike[], cap = TRICORDER_CAP): Verdict {
  const count = new Map<string, number>();
  for (const s of strikes) count.set(s.rule, (count.get(s.rule) ?? 0) + 1);
  const violations: string[] = [];
  const out = rules.map((r): Rule => {
    const n = count.get(r.id) ?? 0;
    if (n < FP_STRIKES || r.mode === 'report-only') return r;
    violations.push(`${r.engine}/${r.id}: ${n} confirmed false positives, demote it to report-only (or move it opt-in)`);
    return { ...r, mode: 'report-only' };
  });
  const blocking: Record<string, number> = {};
  for (const r of out) if (r.mode === 'block') blocking[r.engine] = (blocking[r.engine] ?? 0) + 1;
  for (const [engine, n] of Object.entries(blocking)) {
    if (n > cap) violations.push(`${engine}: ${n} blocking rules over the Tricorder cap of ${cap}; graduate rules to Layer 1 or prune`);
  }
  return { rules: out, blocking, violations };
}

const severity = (v: unknown): Mode | null => {
  const s = Array.isArray(v) ? v[0] : v;
  if (s === 'off' || s === 0) return null;
  return s === 'error' || s === 'deny' || s === 2 ? 'block' : 'report-only';
};

function oxlintRules(file: string, engine: string): Rule[] {
  const cfg = readJsonFile(file);
  if (!isRecord(cfg) || !isRecord(cfg['rules'])) throw new Error(`${file}: no rules object`);
  return Object.entries(cfg['rules']).flatMap(([id, v]) => {
    const mode = severity(v);
    return mode === null ? [] : [{ id, engine, mode }];
  });
}

/** Every rule in the default floor: root ast-grep rules (`sg scan --error` blocks on all of them) and both oxlint configs. */
export function floorRules(repo: string): Rule[] {
  const dir = join(repo, 'packages/lint/ast-grep/rules');
  const sg = readdirSync(dir).filter((f) => f.endsWith('.yml')).map((f): Rule => {
    const id = /^id:\s*(\S+)/m.exec(readFileSync(join(dir, f), 'utf8'))?.[1];
    if (id === undefined) throw new Error(`${f}: no id`);
    return { id, engine: 'ast-grep', mode: 'block' };
  });
  return [...sg, ...oxlintRules(join(repo, 'packages/lint/oxlint.json'), 'oxlint'),
    ...oxlintRules(join(repo, 'packages/lint/oxlint.typeaware.json'), 'oxlint-typeaware')];
}

export function readStrikes(file: string): Strike[] {
  if (!existsSync(file)) return [];
  const j = readJsonFile(file);
  if (!isRecord(j) || !Array.isArray(j['strikes'])) throw new Error(`${file}: no strikes array`);
  return j['strikes'].map((s: unknown): Strike => {
    if (!isRecord(s) || typeof s['rule'] !== 'string' || typeof s['ref'] !== 'string') throw new Error(`${file}: a strike needs rule and ref`);
    return { rule: s['rule'], ref: s['ref'] };
  });
}

export function main(argv: readonly string[]): number {
  const i = argv.indexOf('--repo');
  const repo = i < 0 ? '.' : argv[i + 1] ?? '.';
  let v: Verdict;
  try {
    v = prune(floorRules(repo), readStrikes(join(repo, 'packages/lint/fp-strikes.json')));
  } catch (e) {
    process.stderr.write(`rule-pruner: unreadable input: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const total = Object.values(v.blocking).reduce((a, b) => a + b, 0);
  const per = Object.entries(v.blocking).map(([k, n]) => `${k} ${n}`).join(', ');
  for (const line of v.violations) process.stdout.write(`rule-pruner: ${line}\n`);
  process.stdout.write(`rule-pruner: ${v.violations.length === 0 ? 'ok' : 'FAIL'}, blocking ${per} (total ${total}, cap ${TRICORDER_CAP}/engine)\n`);
  return v.violations.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
