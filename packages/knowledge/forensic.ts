#!/usr/bin/env node
// The forensic map: every file of a repo's docs tree, its root knowledge files and its house-notes folders, classified
// into the four tiers with a disposition, bytes and token cost today vs compiled; exact duplicates; the largest binaries;
// the research lake's pinned counts; and which god-source files a successor repo has not ingested (verbatim copy, path
// citation, same name, or missing). Every path is passed through the redactor, so no person is named in the output.
//
//   node forensic.ts [--profile <json>] [--out <file>] [--today YYYY-MM-DD]
// Writes WL01-V2-DOCS-FORENSIC-MAP.json beside this file unless --out says otherwise. Exit 0, or 2 on bad input.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROFILE, HERE, expand, loadProfile } from './compiler.ts';
import type { Disposition, Tier } from './schema.ts';
import { DISPOSITIONS, TIERS, TIER_NAMES, isRecord } from './schema.ts';
import { aggregate, dispositionTotals, duplicates, groupKey, inventory, parseRules, tierTotals } from './inventory.ts';
import type { FileRow } from './inventory.ts';
import { globToRegExp, isBinaryFile, redactor, sha256, tokensOfChars, walk } from './text.ts';
import type { WalkedFile } from './text.ts';

const DEFAULT_FORENSIC = join(HERE, 'forensic.profile.json');

export interface GodFile { readonly path: string; readonly tier: Tier; readonly disposition: Disposition; readonly why: string }

export interface ForensicProfile {
  readonly v2Root: string;
  readonly docsRoot: string;
  readonly notesRoot: string;
  readonly v3Root: string;
  readonly v3Skip: readonly string[];
  readonly lakeIndex: string;
  readonly groupDepths: Readonly<Record<string, number>>;
  readonly docsRules: unknown;
  readonly notesRules: unknown;
  readonly godFiles: readonly GodFile[];
  readonly godSource: readonly string[];
}

export function loadForensicProfile(file: string, home = homedir()): ForensicProfile {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(raw)) throw new Error('forensic profile: expected an object');
  const base = dirname(file);
  const s = (k: string): string => { const v = raw[k]; if (typeof v !== 'string') throw new Error(`forensic profile: ${k} is a string`); return v; };
  const list = (k: string): string[] => { const v = raw[k];
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`forensic profile: ${k} is a list of strings`); return v; };
  const depths: Record<string, number> = {};
  const gd = raw['groupDepths'];
  if (isRecord(gd)) for (const [k, v] of Object.entries(gd)) if (typeof v === 'number') depths[k] = v;
  const gf = raw['godFiles'];
  if (!Array.isArray(gf)) throw new Error('forensic profile: godFiles is a list');
  const godFiles = gf.map((g: unknown): GodFile => {
    if (!isRecord(g) || typeof g['path'] !== 'string' || typeof g['why'] !== 'string' || typeof g['tier'] !== 'number'
      || !(TIERS as readonly number[]).includes(g['tier']) || typeof g['disposition'] !== 'string'
        || !(DISPOSITIONS as readonly string[]).includes(g['disposition'])) {
      throw new Error('forensic profile: a godFiles row needs path, tier, disposition, why');
    }
    return { path: g['path'], tier: g['tier'] as Tier, disposition: g['disposition'] as Disposition, why: g['why'] };
  });
  return {
    v2Root: expand(s('v2Root'), base, home), docsRoot: s('docsRoot'), notesRoot: expand(s('notesRoot'), base, home),
    v3Root: expand(s('v3Root'), base, home), v3Skip: list('v3Skip'), lakeIndex: s('lakeIndex'), groupDepths: depths,
    docsRules: raw['docsRules'], notesRules: raw['notesRules'], godFiles, godSource: list('godSource'),
  };
}

// ---------------------------------------------------------------- ingestion into the successor repo

export type IngestStatus = 'verbatim' | 'cited' | 'name-only' | 'missing';

export interface SuccessorIndex {
  readonly shas: ReadonlySet<string>;
  readonly sizes: ReadonlySet<number>;
  /** Every path-like token (and each of its `/`-suffixes) found in the successor's text files. */
  readonly pathTokens: ReadonlySet<string>;
  readonly basenames: ReadonlySet<string>;
  readonly files: number;
}

const PATH_TOKEN = /[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+/g;

/** One pass over the successor: content hashes (only for sizes a god-source file has), path tokens and basenames. */
export function successorIndex(files: readonly WalkedFile[], wantSizes: ReadonlySet<number>): SuccessorIndex {
  const shas = new Set<string>(), sizes = new Set<number>(), pathTokens = new Set<string>(), basenames = new Set<string>();
  for (const f of files) {
    sizes.add(f.bytes);
    basenames.add(basename(f.rel));
    if (wantSizes.has(f.bytes)) shas.add(sha256(readFileSync(f.abs)));
    if (f.bytes > 1 << 20 || isBinaryFile(f.abs)) continue;
    for (const m of readFileSync(f.abs, 'utf8').matchAll(PATH_TOKEN)) {
      const segs = m[0].split('/');
      for (let i = 0; i < segs.length - 1 && i < 8; i++) pathTokens.add(segs.slice(i).join('/'));
    }
  }
  return { shas, sizes, pathTokens, basenames, files: files.length };
}

export function ingestStatus(rel: string, sha: string, ix: SuccessorIndex): IngestStatus {
  if (ix.shas.has(sha)) return 'verbatim';
  if (ix.pathTokens.has(rel)) return 'cited';
  if (ix.basenames.has(basename(rel))) return 'name-only';
  return 'missing';
}

// ---------------------------------------------------------------- the map

export interface LakeEntry { readonly id: string; readonly what: string; readonly count: number | null; readonly unit: string; readonly home: string;
  readonly updated: string }

const strOf = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export function lakeEntries(raw: unknown, r: (s: string) => string): { pinnedAt: string | null; entries: LakeEntry[] } {
  if (!isRecord(raw) || !Array.isArray(raw['entries'])) return { pinnedAt: null, entries: [] };
  const atlas = raw['atlas'];
  const pinnedAt = isRecord(atlas) && typeof atlas['commit'] === 'string' ? atlas['commit'] : null;
  const entries = raw['entries'].filter(isRecord).map((e) => ({
    id: strOf(e['id']), what: r(strOf(e['what'])), count: typeof e['count'] === 'number' ? e['count'] : null,
    unit: strOf(e['unit']), home: r(strOf(e['home'])), updated: strOf(e['updated']),
  }));
  return { pinnedAt, entries };
}

const tierName = (t: Tier): string => `T${t}-${TIER_NAMES[t]}`;

export function buildMap(fp: ForensicProfile, today: string, r: (s: string) => string): Record<string, unknown> {
  const t0 = performance.now();
  // 1. docs tree
  const docsFiles = walk(join(fp.v2Root, fp.docsRoot));
  const docsRows = inventory(docsFiles, parseRules(fp.docsRules), `${fp.docsRoot}/`);
  const docsKey = (rel: string): string => groupKey(rel, fp.groupDepths, 2);
  const docsAgg = aggregate(docsRows, docsKey);
  const dups = duplicates(docsRows);
  // 2. root knowledge files
  const god = fp.godFiles.filter((g) => existsSync(join(fp.v2Root, g.path))).map((g) => {
    const bytes = statSync(join(fp.v2Root, g.path)).size;
    const today2 = tokensOfChars(bytes);
    return { path: g.path, bytes, tier: tierName(g.tier), disposition: g.disposition, why: g.why, tokensToday: today2,
      tokensCompiled: g.tier === 2 ? 0 : g.tier === 0 ? Math.min(today2, 24) : Math.min(today2, Math.ceil(today2 / 8)) };
  });
  // 3. house notes, one artifact per top-level entry
  const notesFiles = walk(fp.notesRoot);
  const notesRows = inventory(notesFiles, parseRules(fp.notesRules));
  const notesAgg = aggregate(notesRows, (rel) => groupKey(rel, {}, 1));
  // 4. lake
  const lakePath = join(fp.v2Root, fp.lakeIndex);
  const lakeRaw: unknown = existsSync(lakePath) ? JSON.parse(readFileSync(lakePath, 'utf8')) : null;
  const lake = lakeEntries(lakeRaw, r);
  // 5. god source -> successor
  const godRx = fp.godSource.map(globToRegExp);
  const godRows: FileRow[] = [];
  for (const top of new Set(fp.godSource.map((g) => g.split('/')[0] ?? ''))) {
    const abs = join(fp.v2Root, top);
    if (!existsSync(abs)) continue;
    const files = statSync(abs).isFile() ? [{ rel: '', abs, bytes: statSync(abs).size }] : walk(abs);
    for (const f of files) {
      const rel = f.rel === '' ? top : `${top}/${f.rel}`;
      if (godRx.some((g) => g.test(rel))) godRows.push(...inventory([{ rel, abs: f.abs, bytes: f.bytes }], []));
    }
  }
  const skipRx = fp.v3Skip.map(globToRegExp);
  const v3Files = walk(fp.v3Root).filter((f) => !skipRx.some((g) => g.test(f.rel)));
  const ix = successorIndex(v3Files, new Set(godRows.map((g) => g.bytes)));
  const ingest = godRows.map((g) => ({ path: r(g.rel), bytes: g.bytes, tokens: g.tokensToday, status: ingestStatus(g.rel, g.sha, ix) }));
  const byStatus = (s: IngestStatus): typeof ingest => ingest.filter((i) => i.status === s);

  const sum = (rows: readonly FileRow[], f: (x: FileRow) => number): number => rows.reduce((n, x) => n + f(x), 0);
  const tiers = (rows: readonly FileRow[]): unknown[] => tierTotals(rows).map((t) => Object.assign({}, t, { tier: tierName(t.tier) }));
  const docsToday = sum(docsRows, (x) => x.tokensToday), docsCompiled = sum(docsRows, (x) => x.tokensCompiled);
  const notesToday = sum(notesRows, (x) => x.tokensToday), notesCompiled = sum(notesRows, (x) => x.tokensCompiled);
  const largest = docsRows.filter((x) => x.binary).toSorted((a, b) => b.bytes - a.bytes).slice(0, 25).map((x) => ({ path: r(x.rel), bytes: x.bytes,
    sha256: x.sha }));
  const largestText = docsRows.filter((x) => !x.binary).toSorted((a, b) => b.bytes - a.bytes).slice(0, 25).map((x) => ({ path: r(x.rel), bytes: x.bytes,
    tokens: x.tokensToday, tier: tierName(x.tier), disposition: x.disposition }));

  return {
    schema: 'knowledge-compiler.forensic-map/1',
    generatedFor: today,
    generator: 'forensic.ts with forensic.profile.json (read-only inputs; every path redacted against the profile\'s hash lists)',
    tokenModel: 'tokens = ceil(chars / 4) for text; binaries cost 0 tokens to read but full bytes to clone, walk and diff. '
      + 'Compiled: Tier 0 = a 24-token pointer, Tier 1 = 80 tokens per distinct fact (Markdown heading, JSONL row or JSON key), '
      + 'never more than today; Tier 2/3, dedupe, archive and regenerate = 0 tokens in the agent walk.',
    invariant: 'every file is in exactly one artifact row: the sums of files and bytes over docs.artifacts equal docs.totals (the test holds it)',
    totals: {
      docs: { files: docsRows.length, bytes: sum(docsRows, (x) => x.bytes), textBytes: sum(docsRows, (x) => (x.binary ? 0 : x.bytes)),
        binaryBytes: sum(docsRows, (x) => (x.binary ? x.bytes : 0)), tokensToday: docsToday, tokensCompiled: docsCompiled,
          reduction: docsCompiled > 0 ? Math.round(docsToday / docsCompiled * 10) / 10 : null },
      notes: { files: notesRows.length, bytes: sum(notesRows, (x) => x.bytes), tokensToday: notesToday, tokensCompiled: notesCompiled,
        reduction: notesCompiled > 0 ? Math.round(notesToday / notesCompiled * 10) / 10 : null },
      duplicateBytes: dups.reduce((n, d) => n + d.wasted, 0),
      duplicateSets: dups.length,
    },
    docs: {
      tiers: tiers(docsRows),
      dispositions: dispositionTotals(docsRows),
      artifacts: docsAgg.map((a) => Object.assign({}, a, { path: r(a.path), tier: tierName(a.tier) })),
      largestBinaries: largest,
      largestText,
      duplicates: dups.slice(0, 40).map((d) => ({ sha256: d.sha, bytes: d.bytes, wasted: d.wasted, copies: d.copies.map(r) })),
    },
    rootKnowledgeFiles: god,
    notes: {
      tiers: tiers(notesRows),
      dispositions: dispositionTotals(notesRows),
      artifacts: notesAgg.map((a) => Object.assign({}, a, { path: r(a.path), tier: tierName(a.tier) })),
    },
    lake: { index: fp.lakeIndex, pinnedAt: lake.pinnedAt, entries: lake.entries,
      disposition: 'pin-tier3: the lake stays outside the repo and the agent walk; Tier-1 rows cite it by repo:path at a pinned commit' },
    successorIngestion: {
      successor: 'the successor working tree (tracked and untracked files, minus the skip globs)',
      successorFiles: ix.files,
      method: 'verbatim = same sha256 anywhere in the successor; cited = the v2 path (or a suffix) appears in a successor text file; '
        + 'name-only = a file of the same name exists; missing = none of these',
      counts: { verbatim: byStatus('verbatim').length, cited: byStatus('cited').length, 'name-only': byStatus('name-only').length,
        missing: byStatus('missing').length },
      tokens: { missing: byStatus('missing').reduce((n, i) => n + i.tokens, 0), nameOnly: byStatus('name-only').reduce((n, i) => n + i.tokens, 0) },
      missing: byStatus('missing'),
      nameOnly: byStatus('name-only'),
      cited: byStatus('cited').map((i) => i.path),
      verbatim: byStatus('verbatim').map((i) => i.path),
    },
    ms: Math.round(performance.now() - t0),
  };
}

function main(argv: readonly string[]): number {
  const get = (n: string): string | null => { const i = argv.indexOf(n); const v = i >= 0 ? argv[i + 1] : undefined; return v ?? null; };
  const fp = loadForensicProfile(get('--profile') ?? DEFAULT_FORENSIC);
  const kpPath = get('--knowledge-profile') ?? (existsSync(DEFAULT_PROFILE) ? DEFAULT_PROFILE : null);
  const redaction = kpPath ? loadProfile(kpPath).redaction : { hashListFiles: [], salt: '' };
  const today = get('--today') ?? new Date().toISOString().slice(0, 10);
  const map = buildMap(fp, today, redactor(redaction));
  const out = get('--out') ?? join(HERE, 'WL01-V2-DOCS-FORENSIC-MAP.json');
  writeFileSync(out, `${JSON.stringify(map, null, 2)}\n`);
  process.stdout.write(`forensic map -> ${out} (${map['ms'] as number} ms)\n`);
  return 0;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`forensic: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
