// scan(): walk once, then every fact of every file from one run of the engine (pass.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kindOf } from './facts.ts';
import type { Fact, FileFacts, FileKind, ScanSpec } from './facts.ts';
import { globMatcher } from './glob.ts';
import { lineAt, lineStarts } from './lex.ts';
import { pass, type Ask, type Said } from './pass.ts';
import { createResolver } from './resolve.ts';
import type { Resolver } from './resolve.ts';
import { listedBut, walk } from './walk.ts';
/** Gets the engine's answers. A caller with questions of its own about the same files puts them into the same run. */
export type Reader = (asks: readonly Ask[], spec: ScanSpec) => Promise<ReadonlyMap<string, Said>>;
export interface ScanOptions {
  readonly spec: ScanSpec;
  readonly exclude?: readonly string[];
  readonly read?: Reader;
  /** Every file that is not ignored, in order, when somebody has listed them already; null when not. */
  readonly listed?: Promise<readonly string[] | null>;
}
export interface ScanTimings {
  readonly walkMs: number;
  readonly extractMs: number;
  readonly totalMs: number;
}
export interface ScanResult {
  readonly root: string;
  /** Every walked path, any extension. */
  readonly listed: readonly string[];
  /** Facts for every readable file of a known kind, sorted by path. */
  readonly files: readonly FileFacts[];
  readonly byPath: ReadonlyMap<string, FileFacts>;
  readonly resolve: Resolver;
  readonly packages: ReadonlyMap<string, string>;
  /** Files that are a workspace package's entry (main / exports): a door by definition. */
  readonly entries: ReadonlySet<string>;
  readonly errors: readonly string[];
  readonly timings: ScanTimings;
}
const NONE: readonly never[] = Object.freeze([]);

/** The engine names the claims a text may repeat; the claim's own pattern says whether it does, and on which lines. */
function claimHits(text: string, spec: ScanSpec, may: readonly number[]): Fact[] {
  const starts = lineStarts(text), out: Fact[] = [];
  for (const c of may.map((i) => spec.claims[i])) {
    if (!c) throw new Error('the engine named a claim that is not in the list');
    const lines = new Set([...text.matchAll(new RegExp(c.wrong, 'gi'))].map((m) => lineAt(starts, m.index)));
    for (const line of lines) out.push({ rule: c.id, line, detail: `says retired claim ${c.id} again` });
  }
  return out;
}

export async function scan(root: string, options: ScanOptions): Promise<ScanResult> {
  const t0 = performance.now(), { spec } = options;
  const exclude = options.exclude ?? [], given = await options.listed, listed = given ? listedBut(given, exclude) : walk(root, { exclude });
  const t1 = performance.now();
  const testRe = new RegExp(spec.testPattern), isPure = globMatcher(spec.pureGlobs), skipped = globMatcher(spec.claimSkip, true);
  const asks: (Ask & { readonly kind: FileKind })[] = [];
  for (const path of listed) {
    const kind = kindOf(path), claims = spec.claims.length > 0 && !skipped(path);
    if (kind) asks.push({ path, kind, has: `1${testRe.test(path) ? 't' : ''}${isPure(path) ? 'p' : ''}${claims ? 'c' : ''}` });
  }
  const read: Reader = options.read ?? ((list, words) => pass({ root, asks: list, spec: words }));
  const answers = read(asks, spec); // the package and tsconfig files are read while the engine runs
  const { resolve, packages, entries } = createResolver(root, listed);
  const said = await answers, files: FileFacts[] = [], errors: string[] = [];
  for (const { path, kind, has } of asks) {
    const f = said.get(path);
    if (!f || f.error) errors.push(`${path}: it could not be read`);
    if (f?.kind === undefined) continue; // a text over maxTextBytes is listed and not read
    const keep = spec.keepTextKinds.includes(kind), text = keep || f.claims ? readFileSync(join(root, path), 'utf8') : '';
    files.push({ path, kind: f.kind, bytes: f.bytes ?? 0, loc: f.loc ?? 0, codeLoc: f.codeLoc ?? 0, isTest: has.includes('t'),
      imports: f.imports ?? NONE, exports: f.exports ?? NONE, suppressions: f.suppressions ?? NONE, flakyCalls: f.flakyCalls ?? NONE,
      moneySuspects: f.moneySuspects ?? NONE, roleChecks: f.roleChecks ?? NONE, secretsSuspects: f.secretsSuspects ?? NONE,
      ambient: f.ambient ?? NONE, claimHits: f.claims ? claimHits(text, spec, f.claims) : NONE, links: f.links ?? NONE, ...(keep ? { text } : {}) });
  }
  const sorted = files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const t2 = performance.now();
  return {
    root, listed, files: sorted, byPath: new Map(sorted.map((f) => [f.path, f])), resolve, packages, entries, errors,
    timings: { walkMs: Math.round(t1 - t0), extractMs: Math.round(t2 - t1), totalMs: Math.round(t2 - t0) },
  };
}
