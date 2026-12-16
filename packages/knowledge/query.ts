#!/usr/bin/env node
// The agent's front door to compiled knowledge: one topic in, the canonical answer out, inside a token budget, with
// file:line citations, in well under 20 ms. Ranking is BM25 (k1 1.2, b 0.75) over a row's topic and aliases (weight 3),
// summary (1) and home path (1), plus an exact topic/alias boost; a stale or superseded hit pulls its live successor in
// ahead of itself; retired claims whose words match are printed as "never say" lines.
//
//   node ops/knowledge-compiler/query.ts <topic words>            answer, <= 300 tokens
//   node ops/knowledge-compiler/query.ts <words> --budget 500     a wider budget
//   node ops/knowledge-compiler/query.ts <words> --json           structured result
//   node ops/knowledge-compiler/query.ts <words> --measure        + the tokens the same answer costs without the compiler
//   --index <file>  a compiled index other than generated/compiled-index.json; --profile <json> for --measure
// Exit: 0 an answer, 1 no row matched (research is allowed; add the row after), 2 bad usage.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompiledClaim, CompiledEntry, CompiledIndex, Profile } from './compiler.ts';
import { DEFAULT_PROFILE, HERE, loadProfile, resolveCitation } from './compiler.ts';
import { citationOf } from './schema.ts';
import { compact, isBinaryFile, norm, terms, tokensOf, tokensOfChars, walk } from './text.ts';

const DEFAULT_INDEX = join(HERE, 'generated', 'compiled-index.json');
const K1 = 1.2, B = 0.75;

export function loadIndex(file = DEFAULT_INDEX): CompiledIndex {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Reflect.get(raw, 'schema') !== 'knowledge-compiler.index/1') {
    throw new Error(`${file} is not a knowledge-compiler.index/1 file; run compiler.ts compile`);
  }
  return raw as CompiledIndex;
}

interface Doc {
  readonly entry: CompiledEntry;
  readonly tf: ReadonlyMap<string, number>;
  readonly len: number;
  readonly names: readonly string[];
  readonly compactNames: readonly string[];
}

export interface Searcher {
  readonly index: CompiledIndex;
  search(query: string, limit?: number): Hit[];
  claims(query: string): CompiledClaim[];
}

export interface Hit {
  readonly entry: CompiledEntry;
  readonly score: number;
  /** Why it is here: matched directly, or pulled in as a stale hit's successor. */
  readonly via: 'match' | 'successor';
}

const bag = (parts: readonly [string, number][], normalize: typeof norm): Map<string, number> => {
  const tf = new Map<string, number>();
  for (const [text, w] of parts) for (const t of terms(text, normalize)) tf.set(t, (tf.get(t) ?? 0) + w);
  return tf;
};

/** Built once per index; each search is a scan of a few hundred small maps. */
export function searcher(index: CompiledIndex, normalize = norm): Searcher {
  const docs: Doc[] = index.entries.map((e) => {
    const tf = bag([[e.topic, 3], [e.aliases.join(' '), 3], [e.summary, 1], [e.home.replace(/[/:._-]/g, ' '), 1]], normalize);
    let len = 0;
    for (const n of tf.values()) len += n;
    const names = [e.topic, ...e.aliases];
    return { entry: e, tf, len, names: names.map(normalize), compactNames: names.map((name) => compact(name, normalize)) };
  });
  const avg = docs.reduce((n, d) => n + d.len, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string): number => {
    const n = df.get(t) ?? 0;
    return Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
  };
  const byTopic = new Map(index.entries.map((e) => [e.topic, e]));
  const claimDocs = index.claims.map((c) => ({ c, words: new Set(terms(`${c.id.replace(/-/g, ' ')} ${c.truth}`, normalize)) }));

  return {
    index,
    search(query, limit = 5) {
      const words = terms(query, normalize);
      if (words.length === 0) return [];
      const nq = normalize(query), cq = compact(query, normalize);
      const scored: Hit[] = [];
      for (const d of docs) {
        let s = 0;
        for (const t of words) {
          const f = d.tf.get(t) ?? 0;
          if (f > 0) s += idf(t) * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.len / avg));
          else if (t.length >= 4 && d.compactNames.some((c) => c.includes(t))) s += 0.5 * idf(t);
        }
        if (d.names.includes(nq) || d.compactNames.includes(cq)) s += 25;
        else if (nq.length >= 4 && d.names.some((n) => ` ${n} `.includes(` ${nq} `))) s += 8;
        if (s <= 0) continue;
        scored.push({ entry: d.entry, score: s * (d.entry.status === 'current' ? 1 : 0.6), via: 'match' });
      }
      const ranked = scored.toSorted((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : 1));
      const top = ranked[0]?.score ?? 0;
      const kept = ranked.filter((h) => h.score >= top / 4);
      const out: Hit[] = [];
      const seen = new Set<string>();
      for (const h of kept) {
        let next = h.entry.supersededBy === null ? undefined : byTopic.get(h.entry.supersededBy);
        for (let hop = 0; next !== undefined && hop < 5 && next.status !== 'current';
          hop++) next = next.supersededBy === null ? undefined : byTopic.get(next.supersededBy);
        if (next !== undefined && !seen.has(next.id)) { seen.add(next.id); out.push({ entry: next, score: h.score, via: 'successor' }); }
        if (!seen.has(h.entry.id)) { seen.add(h.entry.id); out.push(h); }
        if (out.length >= limit) break;
      }
      return out.slice(0, limit);
    },
    claims(query) {
      const words = terms(query, normalize);
      if (words.length === 0) return [];
      return claimDocs.filter(({ words: w }) => words.filter((t) => w.has(t)).length >= Math.min(2, words.length)).map(({ c }) => c);
    },
  };
}

const flags = (e: CompiledEntry): string =>
  [e.status, e.settled ? 'settled' : '', `verified ${e.verifiedDate}`, e.expires === null ? 'evergreen' : `expires ${e.expires}`].filter(Boolean).join(', ');

/** The answer as text, cut to `budget` tokens: the best hit always, the rest while they fit. */
export function format(query: string, hits: readonly Hit[], claims: readonly CompiledClaim[], budget = 300): string {
  if (hits.length === 0 && claims.length === 0) return `No compiled answer for "${query}". Research it, then add a corpus row in the same change.\n`;
  const blocks = hits.map((h, i) => [
    `${i + 1}. ${h.entry.topic} [${flags(h.entry)}]${h.via === 'successor' ? ' (current successor)' : ''}`,
    `   ${h.entry.summary}`,
    `   home: ${h.entry.home}${h.entry.also.length > 0 ? `; also: ${h.entry.also.slice(0, 3).join(', ')}${h.entry.also.length > 3 ? ', ...' : ''}` : ''}`,
    ...(h.entry.supersededBy === null ? [] : [`   superseded by: ${h.entry.supersededBy}`]),
  ].join('\n'));
  const claimLines = claims.map((c) => `Never say (${c.id}): truth is ${c.truth}`);
  const out: string[] = [];
  const fits = (extra: string): boolean => tokensOf([...out, extra].join('\n')) <= budget;
  const settledTop = hits[0]?.entry.settled === true && hits[0].entry.status === 'current';
  out.push(settledTop ? 'SETTLED: read the home below; do not research this again.' : 'Compiled answer:');
  for (const [i, b] of blocks.entries()) if (i === 0 || fits(b)) out.push(i === 0 ? b.slice(0, budget * 4) : b);
  for (const c of claimLines) if (fits(c)) out.push(c);
  return `${out.join('\n')}\n`;
}

/** An agent's file read returns at most this many tokens (a coding agent's default page): no baseline counts more per file. */
const READ_CAP_TOKENS = 25_000;
const capped = (bytes: number): number => Math.min(READ_CAP_TOKENS, tokensOfChars(bytes));

export interface Measure {
  /** Tokens to read every locally readable cited file of the returned hits (each capped at READ_CAP_TOKENS). */
  readonly readSourcesTokens: number;
  readonly readSourcesFiles: number;
  /** Tokens of every text file under the repo docs and research homes holding all the query words (each capped): the full grep walk. */
  readonly grepWalkTokens: number;
  readonly grepWalkFiles: number;
  /** Tokens of the 5 grep hits densest in query words (occurrences per token): what an agent typically opens first. */
  readonly topGrepTokens: number;
  readonly answerTokens: number;
}

const citedFiles = (hits: readonly Hit[], p: Profile): string[] => {
  const files = new Set<string>();
  for (const h of hits) {
    for (const ref of [h.entry.home, ...h.entry.also]) {
      const abs = resolveCitation(citationOf(ref.replace(/:\d+$/, '')), p.repoRoot, p.houseHome);
      if (abs === null || !existsSync(abs)) continue;
      if (statSync(abs).isFile()) files.add(abs);
      else for (const f of walk(abs)) if (f.rel.endsWith('.md')) files.add(f.abs);
    }
  }
  return [...files];
};

/** What the same question costs an agent without the compiler (both baselines are measured, never assumed). */
export function measure(query: string, hits: readonly Hit[], answer: string, p: Profile): Measure {
  let readSourcesTokens = 0;
  const cited = citedFiles(hits, p);
  for (const f of cited) if (!isBinaryFile(f)) readSourcesTokens += capped(statSync(f).size);
  const words = terms(query);
  let grepWalkTokens = 0, grepWalkFiles = 0;
  const grepHits: { tokens: number; density: number }[] = [];
  const roots = [join(p.repoRoot, p.docsRoot), ...p.research.map((r) => r.root)];
  for (const root of roots) {
    for (const f of walk(root)) {
      if (!/\.(md|json|jsonl|html|txt|csv|tsv)$/.test(f.rel) || f.bytes > 2 << 20) continue;
      const text = readFileSync(f.abs, 'utf8').toLowerCase();
      if (!words.every((w) => text.includes(w))) continue;
      const tokens = capped(f.bytes);
      grepWalkTokens += tokens; grepWalkFiles++;
      grepHits.push({ tokens, density: words.reduce((n, w) => n + text.split(w).length - 1, 0) / tokensOfChars(f.bytes) });
    }
  }
  const densest = grepHits.toSorted((a, b) => b.density - a.density || a.tokens - b.tokens);
  const topGrepTokens = densest.slice(0, 5).reduce((n, h) => n + h.tokens, 0);
  return { readSourcesTokens, readSourcesFiles: cited.length, grepWalkTokens, grepWalkFiles, topGrepTokens, answerTokens: tokensOf(answer) };
}

function arg(argv: readonly string[], name: string): string | null {
  const i = argv.indexOf(name);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v === undefined ? null : v;
}

export function main(argv: readonly string[]): number {
  const valued = new Set(['--budget', '--index', '--profile']);
  const words = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1] ?? ''));
  if (words.length === 0) {
    process.stderr.write('usage: query.ts <topic words> [--budget N] [--json] [--measure] [--index file] [--profile json]\n');
    return 2;
  }
  const query = words.join(' ');
  const budget = Number(arg(argv, '--budget') ?? 300);
  if (!Number.isInteger(budget) || budget < 60) { process.stderr.write('query: --budget is an integer >= 60\n'); return 2; }
  const t0 = performance.now();
  const s = searcher(loadIndex(arg(argv, '--index') ?? DEFAULT_INDEX));
  const hits = s.search(query);
  const claims = s.claims(query);
  const answer = format(query, hits, claims, budget);
  const ms = Math.round((performance.now() - t0) * 100) / 100;
  const m = argv.includes('--measure') ? measure(query, hits, answer, loadProfile(arg(argv, '--profile') ?? DEFAULT_PROFILE)) : null;
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ query, ms, answerTokens: tokensOf(answer), hits: hits.map((h) => ({ ...h.entry,
      score: Math.round(h.score * 100) / 100, via: h.via })), claims, measure: m }, null, 2)}\n`);
  } else {
    process.stdout.write(answer);
    process.stdout.write(`(${ms} ms, ~${tokensOf(answer)} tokens)\n`);
    if (m !== null) {
      const x = (n: number): string => (m.answerTokens > 0 ? `${(n / m.answerTokens).toFixed(1)}x` : 'n/a');
      process.stdout.write(
        `(without the compiler: reading the ${m.readSourcesFiles} cited files ~${m.readSourcesTokens} tokens = ${x(m.readSourcesTokens)}; `
        + `top-5 grep hits ~${m.topGrepTokens} tokens = ${x(m.topGrepTokens)}; `
        + `full grep walk ${m.grepWalkFiles} files ~${m.grepWalkTokens} tokens = ${x(m.grepWalkTokens)})\n`,
      );
    }
  }
  return hits.length > 0 || claims.length > 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`query: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
