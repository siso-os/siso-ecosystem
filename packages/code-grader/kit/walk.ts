// One pass over the repo: every text file read once, TypeScript lexed at most once, each file classed prod/test/fixture/other.
// Build output, dependencies, VCS and tool caches are skipped; a repo can add prefixes in grade.config.json `exclude`.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_FRONT_DOORS } from './front-door.ts';
import { lex } from './lex.ts';
import { isRecord } from './types.ts';
import type { FileKind, GradeConfig, SourceFile } from './types.ts';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.out', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', '.vite', 'scratch', 'tmp',
  '.bedrock', '.siso', '.siso-kit', '.agents', '.claude', '.idea', '.vscode', 'target', 'vendor', '.venv', '__pycache__',
]);
const TEXT_EXT = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs', 'jsx', 'json', 'sql', 'md', 'yml', 'yaml', 'service', 'timer', 'toml',
  'sh', 'env', 'sha256', 'lock', 'conf', 'ndjson', 'log', 'txt', 'html', 'css',
]);
const TS_EXT = new Set(['ts', 'tsx', 'mts', 'cts']);
const JS_EXT = new Set(['js', 'jsx', 'mjs', 'cjs']);
const MAX_BYTES = 1_000_000;
const FIXTURE_SEG = /(?:^|\/)(?:fixtures?|__fixtures__|testdata|__mocks__|__snapshots__)\//;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|e2e)\//;

function extOf(name: string): string {
  if (name.startsWith('.env')) return 'env';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function classify(rel: string, ts: boolean): FileKind {
  if (FIXTURE_SEG.test(rel)) return 'fixture';
  if (!ts || rel.endsWith('.d.ts')) return 'other';
  return TEST_FILE.test(rel) ? 'test' : 'prod';
}

function countLoc(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) if (line.trim() !== '') n += 1;
  return n;
}

/** `asCode` also reads JavaScript as code: a graph of what loads what must follow a `.mjs` launcher into its `.ts`. */
export function makeFile(rel: string, text: string, asCode = false): SourceFile {
  const slash = rel.lastIndexOf('/');
  const base = rel.slice(slash + 1);
  const ext = extOf(base);
  const ts = TS_EXT.has(ext) || (asCode && JS_EXT.has(ext));
  // Taken apart when first asked for: who only wants a repo's routes asks this of the few files that can hold one.
  let lexed: ReturnType<typeof lex> | undefined, lines: number | undefined;
  const views = (): ReturnType<typeof lex> => lexed ??= ts ? lex(text) : { code: text, noComments: text, noStrings: text };
  return {
    rel, base, ext, text,
    get code() { return views().code; }, get noComments() { return views().noComments; }, get noStrings() { return views().noStrings; },
    get loc() { return lines ??= countLoc(views().code); },
    bytes: Buffer.byteLength(text),
    kind: classify(rel, ts),
    ts,
    ui: ext === 'tsx',
  };
}

export function walkRepo(root: string, exclude: readonly string[]): SourceFile[] {
  const out: SourceFile[] = [];
  const visit = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (exclude.some((x) => rel === x || rel.startsWith(`${x}/`))) continue;
      if (e.isDirectory()) {
        const hidden = e.name.startsWith('.') && e.name !== '.github';
        if (!SKIP_DIRS.has(e.name) && !hidden) visit(join(dir, e.name), rel);
      } else if (e.isFile() && TEXT_EXT.has(extOf(e.name))) {
        const abs = join(dir, e.name);
        if (statSync(abs).size <= MAX_BYTES) out.push(makeFile(rel, readFileSync(abs, 'utf8')));
      }
    }
  };
  visit(root, '');
  return out;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function readJson(path: string): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed;
  } catch (e: unknown) {
    if (e instanceof Error) return null;
    throw e;
  }
}

/** grade.config.json (optional) plus `liveHosts` / `frontDoors` from a gates.config.json when the repo has one. */
export function readConfig(root: string): GradeConfig {
  const own = readJson(join(root, 'grade.config.json'));
  const gates = readJson(join(root, 'gates.config.json'));
  const cfg = isRecord(own) ? own : {};
  const budget = cfg['sliceBudgetLoc'];
  const doors = strings(cfg['frontDoors']).length > 0 ? strings(cfg['frontDoors']) : isRecord(gates) ? strings(gates['frontDoors']) : [];
  return {
    exclude: strings(cfg['exclude']),
    liveHosts: [...strings(cfg['liveHosts']), ...(isRecord(gates) ? strings(gates['liveHosts']) : [])].toSorted(),
    sliceRoots: strings(cfg['sliceRoots']).length > 0 ? strings(cfg['sliceRoots']) : ['packages', 'pillars', 'apps', 'services', 'libs', 'modules'],
    sliceBudgetLoc: typeof budget === 'number' && budget > 0 ? budget : 12_000,
    frontDoors: doors.length > 0 ? doors : DEFAULT_FRONT_DOORS,
  };
}
