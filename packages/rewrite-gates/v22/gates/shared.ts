// Shared result shape and tree reader for the four v2.2 structural gates. A gate is a pure function from a
// path -> text map to a report; `...At(root)` wrappers read the tree from disk. `hard` fails, `soft` warns.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export type Severity = 'hard' | 'soft';

export interface Finding {
  readonly gate: string;
  readonly code: string;
  readonly severity: Severity;
  readonly subject: string;
  readonly message: string;
}

export interface GateReport {
  readonly gate: string;
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  readonly stats: Readonly<Record<string, number>>;
}

export type Tree = ReadonlyMap<string, string>;

export function finding(gate: string, code: string, severity: Severity, subject: string, message: string): Finding {
  return { gate, code, severity, subject, message };
}

/** A report is ok only when it carries zero hard findings. */
export function report(gate: string, findings: readonly Finding[], stats: Readonly<Record<string, number>>): GateReport {
  return { gate, ok: !findings.some((f) => f.severity === 'hard'), findings, stats };
}

const DEFAULT_SKIP_DIRS: readonly string[] = [
  'node_modules', '.git', '.out', 'dist', 'build', 'coverage', 'fixtures', '.bedrock', '.cache', 'scratch',
];

/** Repo-relative, forward-slash, sorted file list (deterministic on every machine). */
export function listFiles(root: string, extensions: readonly string[], skipDirs: readonly string[] = DEFAULT_SKIP_DIRS): string[] {
  const skip = new Set(skipDirs);
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) visit(abs);
      } else if (entry.isFile() && extensions.some((e) => entry.name.endsWith(e))) {
        out.push(relative(root, abs).split(sep).join('/'));
      }
    }
  };
  visit(root);
  return out.toSorted();
}

export function readTree(root: string, extensions: readonly string[], skipDirs?: readonly string[]): Map<string, string> {
  const tree = new Map<string, string>();
  for (const rel of listFiles(root, extensions, skipDirs)) tree.set(rel, readFileSync(join(root, rel), 'utf8'));
  return tree;
}

/** One line per finding, stable order, for CLIs and CI logs. */
export function formatReport(r: GateReport): string {
  const head = `${r.ok ? 'PASS' : 'FAIL'} ${r.gate} (${r.findings.length} finding(s))`;
  const lines = [...r.findings]
    .toSorted((a, b) => a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code))
    .map((f) => `  ${f.severity.toUpperCase()} ${f.code} ${f.subject}: ${f.message}`);
  return [head, ...lines].join('\n');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 1-based line number of a character offset. */
export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}
