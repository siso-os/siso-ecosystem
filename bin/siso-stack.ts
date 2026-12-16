// siso-stack check | list | show <Dxx>   (--file STACK-DECISIONS.json, --radar packages/radar/candidates.json)
// The 14-dimension stack selector, validated. Exit: 0 valid, 1 a rule is broken, 2 unreadable input or bad usage.
// Rules: 14 dimensions D01..D14; every choice has pick, status, grade, useWhen, neverWhen, falsifier, evidence;
// an ADOPT is graded MEASURED or PRIMARY; a REJECT cites its evidence; D13 (local micro-models) carries a RAM cap of 2 GiB or less;
// every radar candidate names a dimension that exists.
import { readJsonFile, textOf } from '../packages/contract/contract.api.ts';
import { resolve } from 'node:path';

export const STATUSES = ['ADOPT', 'CANDIDATE', 'RADAR', 'REJECT'] as const;
export const GRADES = ['MEASURED', 'PRIMARY', 'DERIVED', 'UNVERIFIED'] as const;
export const REQUIRED = ['pick', 'status', 'grade', 'useWhen', 'neverWhen', 'falsifier', 'evidence'] as const;
export const RAM_CAP_GIB = 2;

export interface Choice { pick: string; status: string; grade: string; useWhen: string; neverWhen: string; falsifier: string; evidence: string; ramCapGiB?: number }
export interface Dimension { id: string; name: string; choices: Choice[] }
export interface Stack { schema: string; dimensions: Dimension[] }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateStack(raw: unknown, radarDims: readonly string[] = []): string[] {
  const bad: string[] = [];
  if (!isObj(raw) || !Array.isArray(raw['dimensions'])) return ['"dimensions" must be an array'];
  const dims = raw['dimensions'] as unknown[];
  const want = Array.from({ length: 14 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
  const ids = dims.map((d) => (isObj(d) ? String(d['id']) : '?'));
  if (dims.length !== 14) bad.push(`expected 14 dimensions, found ${dims.length}`);
  for (const id of want) if (!ids.includes(id)) bad.push(`dimension ${id} is missing`);
  for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id)) bad.push(`dimension ${id} appears twice`);
  for (const d of dims) {
    if (!isObj(d)) { bad.push('a dimension is not an object'); continue; }
    const id = String(d['id']);
    if (typeof d['name'] !== 'string' || !d['name']) bad.push(`${id}: name is empty`);
    const choices = d['choices'];
    if (!Array.isArray(choices) || choices.length === 0) { bad.push(`${id}: needs at least one choice`); continue; }
    for (const c of choices as unknown[]) {
      if (!isObj(c)) { bad.push(`${id}: a choice is not an object`); continue; }
      const who = `${id} "${textOf(c['pick'], '?').slice(0, 40)}"`;
      for (const k of REQUIRED) if (typeof c[k] !== 'string' || !(c[k]).trim()) bad.push(`${who}: "${k}" is empty`);
      if (!(STATUSES as readonly string[]).includes(String(c['status']))) bad.push(`${who}: status "${String(c['status'])}" is not one of ${STATUSES.join('|')}`);
      if (!(GRADES as readonly string[]).includes(String(c['grade']))) bad.push(`${who}: grade "${String(c['grade'])}" is not one of ${GRADES.join('|')}`);
      if (c['status'] === 'ADOPT' && c['grade'] !== 'MEASURED' && c['grade'] !== 'PRIMARY') bad.push(`${who}: ADOPT needs a MEASURED or PRIMARY grade, has ${String(c['grade'])}`);
      if ('ramCapGiB' in c && !(typeof c['ramCapGiB'] === 'number' && c['ramCapGiB'] > 0 && c['ramCapGiB'] <= RAM_CAP_GIB)) bad.push(`${who}: ramCapGiB must be a number above 0 and at most ${RAM_CAP_GIB}`);
    }
    if (id === 'D13' && !(choices as Record<string, unknown>[]).some((c) => typeof c['ramCapGiB'] === 'number')) bad.push(`D13: a local micro-model choice must declare ramCapGiB (at most ${RAM_CAP_GIB})`);
  }
  for (const r of radarDims) if (!ids.includes(r)) bad.push(`a radar candidate names dimension ${r}, which the stack does not have`);
  return bad;
}

export function main(argv: readonly string[], out: { write(s: string): unknown } = process.stdout, err: { write(s: string): unknown } = process.stderr): number {
  const args = [...argv];
  let file = 'STACK-DECISIONS.json';
  let radar = 'packages/radar/candidates.json';
  const rest: string[] = [];
  while (args.length) {
    const a = args.shift() ?? '';
    if (a === '--file') file = args.shift() ?? file;
    else if (a === '--radar') radar = args.shift() ?? radar;
    else if (a.startsWith('--')) { err.write(`siso-stack: unknown flag ${a}\n`); return 2; }
    else rest.push(a);
  }
  const [cmd, arg] = rest;
  if (!cmd || !['check', 'list', 'show'].includes(cmd)) { err.write('usage: siso-stack check | list | show <Dxx> [--file f] [--radar f]\n'); return 2; }
  let stack: unknown;
  try { stack = readJsonFile(resolve(file)); } catch (e) { err.write(`siso-stack: cannot read ${file} (${(e as Error).message})\n`); return 2; }
  // No radar file (or an unreadable one) means the cross-check is skipped: an empty dimension list.
  const radarDims = ((): string[] => {
    try { return [...new Set(((readJsonFile(resolve(radar)) as { candidates: { dimension?: string }[] }).candidates).map((c) => c.dimension).filter((d): d is string => typeof d === 'string'))]; } catch { return []; }
  })();
  const problems = validateStack(stack, radarDims);
  if (cmd === 'check') {
    if (problems.length) { for (const p of problems) err.write(`siso-stack: ${p}\n`); err.write(`Fix: edit ${file}; every choice needs the seven fields, ADOPT needs MEASURED or PRIMARY.\nSee: FIRST-PRINCIPLES-OS.md\n`); return 1; }
    const dims = (stack as Stack).dimensions;
    out.write(`siso-stack: ${dims.length} dimensions, ${dims.reduce((n, d) => n + d.choices.length, 0)} choices, valid\n`);
    return 0;
  }
  if (problems.length) { for (const p of problems) err.write(`siso-stack: ${p}\n`); return 1; }
  const dims = (stack as Stack).dimensions;
  if (cmd === 'list') {
    for (const d of dims) {
      const n = (s: string): number => d.choices.filter((c) => c.status === s).length;
      out.write(`${d.id}  ${d.name.padEnd(36)} ADOPT ${n('ADOPT')}  CANDIDATE ${n('CANDIDATE')}  RADAR ${n('RADAR')}  REJECT ${n('REJECT')}\n`);
    }
    return 0;
  }
  const d = dims.find((x) => x.id === arg);
  if (!d) { err.write(`siso-stack: no dimension ${String(arg)}\n`); return 2; }
  out.write(`${d.id} ${d.name}\n`);
  for (const c of d.choices) out.write(`  [${c.status} ${c.grade}] ${c.pick}\n    use: ${c.useWhen}\n    never: ${c.neverWhen}\n    falsifier: ${c.falsifier}\n    evidence: ${c.evidence}\n`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
