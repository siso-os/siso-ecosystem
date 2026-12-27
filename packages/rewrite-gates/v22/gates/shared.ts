// Shared result shape and tree reader for the four v2.2 structural gates. A gate is a pure function from a
// path -> text map to a report; `...At(root)` wrappers read the tree from disk. `hard` fails, `soft` warns.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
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

export const DEFAULT_SKIP_DIRS: readonly string[] = [
  'node_modules', '.git', '.out', 'dist', 'build', 'coverage', 'fixtures', '.bedrock', '.cache', 'scratch',
];

export interface RepoEntry {
  readonly path: string;
  /** Verified Git blob SHA for a clean tracked regular file; undefined for dirty, staged, untracked, or non-git entries. */
  readonly blobSha: string | undefined;
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_SHA = /^[0-9a-f]{40,64}$/;

function hasSkippedDir(rel: string, skip: ReadonlySet<string>): boolean {
  if (skip.size === 0) return false;
  let start = 0;
  let slash = rel.indexOf('/');
  while (slash >= 0) {
    if (skip.has(rel.slice(start, slash))) return true;
    start = slash + 1;
    slash = rel.indexOf('/', start);
  }
  return false;
}

function baseName(rel: string): string {
  const slash = rel.lastIndexOf('/');
  return slash < 0 ? rel : rel.slice(slash + 1);
}

function matchesExtensions(rel: string, extensions: readonly string[]): boolean {
  const name = baseName(rel);
  return extensions.some((e) => name.endsWith(e));
}

function isRegularFile(abs: string): boolean {
  try {
    return lstatSync(abs).isFile();
  } catch {
    return false;
  }
}

function gitRun(root: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

function splitNul(raw: string): string[] {
  if (raw.length === 0) return [];
  const parts = raw.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function scanGitRepoEntries(root: string, skip: ReadonlySet<string>, extensions?: readonly string[], filter?: (rel: string) => boolean): RepoEntry[] | undefined {
  if (!existsSync(join(root, '.git'))) return undefined;
  const prefix = gitRun(root, ['rev-parse', '--show-prefix']);
  if (prefix === undefined || prefix.trim() !== '') return undefined;
  const indexRaw = gitRun(root, ['ls-files', '-s', '-z']);
  const unstagedRaw = gitRun(root, ['diff', '--name-only', '-z']);
  const stagedRaw = gitRun(root, ['diff', '--cached', '--name-only', '-z']);
  const untrackedRaw = gitRun(root, ['ls-files', '-o', '--exclude-standard', '-z']);
  if (indexRaw === undefined || unstagedRaw === undefined || stagedRaw === undefined || untrackedRaw === undefined) {
    return undefined;
  }

  const dirty = new Set<string>();
  for (const p of splitNul(unstagedRaw)) dirty.add(p);
  for (const p of splitNul(stagedRaw)) dirty.add(p);

  const wanted = (rel: string): boolean => {
    if (extensions !== undefined && !matchesExtensions(rel, extensions)) return false;
    if (hasSkippedDir(rel, skip)) return false;
    if (filter !== undefined && !filter(rel)) return false;
    return true;
  };

  const out: RepoEntry[] = [];
  const seen = new Set<string>();
  let pos = 0;
  while (pos < indexRaw.length) {
    let end = indexRaw.indexOf('\0', pos);
    if (end < 0) end = indexRaw.length;
    if (end > pos) {
      const tab = indexRaw.indexOf('\t', pos);
      if (tab >= 0 && tab < end) {
        const rel = indexRaw.slice(tab + 1, end);
        if (!seen.has(rel) && wanted(rel)) {
          seen.add(rel);
          const sp1 = indexRaw.indexOf(' ', pos);
          const sp2 = sp1 >= 0 && sp1 < tab ? indexRaw.indexOf(' ', sp1 + 1) : -1;
          const mode = sp1 >= 0 && sp1 < tab ? indexRaw.slice(pos, sp1) : '';
          const sha = sp2 >= 0 && sp2 < tab ? indexRaw.slice(sp1 + 1, sp2) : '';
          const stage = sp2 >= 0 && sp2 < tab ? indexRaw.slice(sp2 + 1, tab) : '';
          const isDirty = dirty.has(rel) || stage !== '0';
          if (isDirty) {
            if (isRegularFile(join(root, rel))) out.push({ path: rel, blobSha: undefined });
          } else if (mode === '100644' || mode === '100755') {
            out.push({ path: rel, blobSha: GIT_SHA.test(sha) ? sha : undefined });
          }
        }
      }
    }
    pos = end + 1;
  }

  for (const rel of splitNul(untrackedRaw)) {
    if (seen.has(rel) || !wanted(rel)) continue;
    seen.add(rel);
    if (isRegularFile(join(root, rel))) out.push({ path: rel, blobSha: undefined });
  }

  return out.toSorted((a, b) => compareCodeUnits(a.path, b.path));
}

function scanFsEntries(root: string, skip: ReadonlySet<string>, extensions?: readonly string[], filter?: (rel: string) => boolean): RepoEntry[] {
  const out: RepoEntry[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) visit(abs);
      } else if (entry.isFile() && (extensions === undefined || extensions.some((e) => entry.name.endsWith(e)))) {
        const rel = relative(root, abs).split(sep).join('/');
        if (filter === undefined || filter(rel)) out.push({ path: rel, blobSha: undefined });
      }
    }
  };
  visit(root);
  return out.toSorted((a, b) => compareCodeUnits(a.path, b.path));
}

/** Single-pass repo-relative sorted file entries with optional clean Git blob SHAs (falls back to readdirSync on non-git dirs). */
export function scanRepoEntries(
  root: string,
  extensions?: readonly string[],
  skipDirs?: readonly string[],
  filter?: (rel: string) => boolean,
): RepoEntry[] {
  const skip = new Set(skipDirs ?? DEFAULT_SKIP_DIRS);
  if (skipDirs === undefined) {
    const gitEntries = scanGitRepoEntries(root, skip, extensions, filter);
    if (gitEntries !== undefined) return gitEntries;
  }
  return scanFsEntries(root, skip, extensions, filter);
}

/** Repo-relative, forward-slash, sorted file list (deterministic on every machine). */
export function listFiles(
  root: string,
  extensions: readonly string[],
  skipDirs?: readonly string[],
  filter?: (rel: string) => boolean,
): string[] {
  return scanRepoEntries(root, extensions, skipDirs, filter).map((e) => e.path);
}

export function readTree(
  root: string,
  extensions: readonly string[],
  skipDirs?: readonly string[],
  filter?: (rel: string) => boolean,
): Map<string, string> {
  const tree = new Map<string, string>();
  for (const rel of listFiles(root, extensions, skipDirs, filter)) tree.set(rel, readFileSync(join(root, rel), 'utf8'));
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
