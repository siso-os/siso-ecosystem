// Diff-scoped mutation with arid-line suppression (Google: Petrović and Ivanković, ICSE-SEIP 2018; Petrović et al.,
// ICSE 2021). Mutation testing became usable at Google only once it mutated the lines a change touched, skipped "arid"
// lines nobody wants a finding on (logging, imports, type and constant declarations, bare returns, punctuation), made
// one mutant per line, and capped findings per file and per change: rated usefulness rose from 20% to 80% through the
// suppression loop. A reviewer's "not useful" becomes a new arid rule (`learnArid`), so the table only grows from
// evidence. The planned mutants are mutants.json rows, run by siso-ach-mutate unchanged (a survivor is a missing
// assertion on a line the change just wrote). Coverage filtering is the caller's: pass only covered lines if known.
import { sha256 } from './inputs.ts';

export interface AridRule { readonly id: string; readonly re: RegExp; readonly why: string }
export const ARID_RULES: readonly AridRule[] = [
  { id: 'blank-or-comment', re: /^\s*(?:$|\/\/|\/\*|\*)/, why: 'no behaviour' },
  { id: 'import-export', re: /^\s*(?:import\b|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\b)/, why: 'module wiring the typecheck already proves' },
  { id: 'type-declaration', re: /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+\w+/, why: 'erased at run time' },
  { id: 'logging', re: /\b(?:console|logger|log)\.(?:log|debug|info|warn|error|trace)\s*\(/, why: 'a log line is not a contract' },
  { id: 'constant-definition', re: /^\s*(?:export\s+)?const\s+[A-Z][A-Z0-9_]*\s*=\s*(?:-?[\d_.]+|'[^']*'|"[^"]*"|true|false)\s*;?\s*(?:\/\/.*)?$/, why: 'flag and constant values are reviewed, not mutated' },
  { id: 'bare-return', re: /^\s*return\s*;?\s*$/, why: 'nothing to flip' },
  { id: 'punctuation-only', re: /^[\s{}()[\];,]*$/, why: 'no behaviour' },
];

/** One mutant per line: the first operator that applies, in this order (boundaries and logic before arithmetic). */
const OPERATORS: readonly (readonly [string, string, string])[] = [
  ['eq-to-neq', ' === ', ' !== '], ['neq-to-eq', ' !== ', ' === '],
  ['le-to-lt', ' <= ', ' < '], ['ge-to-gt', ' >= ', ' > '], ['lt-to-le', ' < ', ' <= '], ['gt-to-ge', ' > ', ' >= '],
  ['and-to-or', ' && ', ' || '], ['or-to-and', ' || ', ' && '],
  ['plus-to-minus', ' + ', ' - '], ['minus-to-plus', ' - ', ' + '],
  ['true-to-false', 'true', 'false'], ['false-to-true', 'false', 'true'],
];

export interface DiffLine { readonly file: string; readonly line: number; readonly text: string }

/** The added and changed lines of a unified diff (git diff -U0 works best); deleted files and binary hunks are skipped. */
export function changedLines(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let file: string | null = null;
  let line = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ ')) { const p = raw.slice(4).trim(); file = p === '/dev/null' ? null : p.replace(/^b\//, ''); continue; }
    if (raw.startsWith('--- ')) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (file === null) continue;
    if (raw.startsWith('+')) { out.push({ file, line, text: raw.slice(1) }); line++; }
    else if (raw.startsWith(' ')) line++;
  }
  return out;
}

export interface PlannedMutant { readonly id: string; readonly file: string; readonly line: number; readonly operator: string; readonly search: string; readonly replace: string }
export interface Plan {
  readonly mutants: readonly PlannedMutant[];
  /** The suppression table: how many changed lines each arid rule (and the not-useful ledger) kept quiet. */
  readonly suppressed: Readonly<Record<string, number>>;
  readonly capped: number; readonly noOperator: number; readonly ambiguous: number;
}
export interface PlanOptions { readonly perFile?: number; readonly perDiff?: number; readonly rules?: readonly AridRule[]; readonly notUseful?: readonly string[] }

const norm = (s: string): string => s.trim().replace(/\s+/g, ' ');

/** At most one mutant per non-arid changed line, `perFile` per file (default 3) and `perDiff` in all (default 10). */
export function planMutants(lines: readonly DiffLine[], read: (file: string) => string, opts: PlanOptions = {}): Plan {
  const rules = opts.rules ?? ARID_RULES;
  const perFile = opts.perFile ?? 3;
  const perDiff = opts.perDiff ?? 10;
  const rejected = new Set((opts.notUseful ?? []).map(norm));
  const suppressed: Record<string, number> = {};
  const perFileCount = new Map<string, number>();
  const mutants: PlannedMutant[] = [];
  let capped = 0, noOperator = 0, ambiguous = 0;
  const cache = new Map<string, string>();
  for (const l of lines) {
    const rule = rejected.has(norm(l.text)) ? 'not-useful' : rules.find((r) => r.re.test(l.text))?.id;
    if (rule) { suppressed[rule] = (suppressed[rule] ?? 0) + 1; continue; }
    const op = OPERATORS.find(([, from]) => l.text.includes(from));
    if (!op) { noOperator++; continue; }
    if (mutants.length >= perDiff || (perFileCount.get(l.file) ?? 0) >= perFile) { capped++; continue; }
    const src = cache.get(l.file) ?? read(l.file);
    cache.set(l.file, src);
    if (src.split(l.text).length !== 2) { ambiguous++; continue; } // ach-mutate needs a search that occurs exactly once
    const [name, from, to] = op;
    mutants.push({ id: `D-${sha256(`${l.file}:${l.line}:${name}`).slice(0, 8)}`, file: l.file, line: l.line, operator: name, search: l.text, replace: l.text.replace(from, to) });
    perFileCount.set(l.file, (perFileCount.get(l.file) ?? 0) + 1);
  }
  return { mutants, suppressed, capped, noOperator, ambiguous };
}

/** A reviewer's "not useful" on a finding becomes an exact-line arid rule, so the same line class never wakes them again. */
export function learnArid(rules: readonly AridRule[], line: string, why: string): AridRule[] {
  const exact = norm(line).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  return [...rules, { id: `learned-${sha256(norm(line)).slice(0, 8)}`, re: new RegExp(`^\\s*${exact}\\s*$`), why }];
}

/** mutants.json rows for siso-ach-mutate: every planned mutant attacks `invariant` and is judged by `test`. */
export const toMutantRows = (plan: Plan, invariant: string, test: string): Record<string, string>[] =>
  plan.mutants.map((m) => ({ id: m.id, invariant, file: m.file, search: m.search, replace: m.replace, test, tier: 'unit', author: `mutants-on-diff ${m.operator} at line ${m.line}` }));
