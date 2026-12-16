// The forensic inventory: every file under a docs tree, classified into one tier with one disposition by the first rule
// that matches, its bytes split text/binary, its token cost to an agent today and after compilation, exact duplicates by
// sha256, and folder aggregates. Nothing is dropped: a file no rule names still gets the fallback rule, so the map always
// accounts for every byte (the "zero knowledge lost" invariant the tests hold).
import { readFileSync } from 'node:fs';
import type { Artifact, Disposition, Tier } from './schema.ts';
import { DISPOSITIONS, TIERS } from './schema.ts';
import { extOf, globToRegExp, isBinaryFile, sha256, tokensOfChars } from './text.ts';
import type { WalkedFile } from './text.ts';

export interface TierRule {
  readonly id: string;
  readonly glob: string;
  readonly tier: Tier;
  readonly disposition: Disposition;
  readonly why: string;
  /** `binary` or `text`: the rule only takes files of that kind. */
  readonly only?: 'binary' | 'text';
}

export interface FileRow {
  readonly rel: string;
  readonly bytes: number;
  readonly binary: boolean;
  readonly sha: string;
  readonly ext: string;
  readonly tier: Tier;
  readonly disposition: Disposition;
  readonly rule: string;
  readonly tokensToday: number;
  readonly tokensCompiled: number;
}

/** The fallback when no rule names a file: text is compiled into Tier 1, binaries are pinned to the lake. */
const FALLBACK_TEXT: TierRule = { id: 'fallback-text', glob: '**', tier: 1, disposition: 'compile-tier1', why: 'unclassified prose: distil into corpus rows',
  only: 'text' };
const FALLBACK_BINARY: TierRule = { id: 'fallback-binary', glob: '**', tier: 3, disposition: 'pin-tier3', why: 'unclassified binary: pin by sha256',
  only: 'binary' };

/** Tokens one Tier-1 fact costs when compiled: a topic, a one-line answer, a status and a file:line citation. */
const TOKENS_PER_FACT = 80;
/** Tokens a pointer to an executable or pinned artifact costs (path + sha prefix + one line of why). */
const TOKENS_PER_POINTER = 24;
/** Text files read for fact counting are capped; beyond this the file is costed by bytes alone. */
const MAX_TEXT_READ = 4 << 20;

export function parseRules(raw: unknown): TierRule[] {
  if (!Array.isArray(raw)) throw new Error('tier rules: expected an array');
  return raw.map((r, i) => {
    const o = typeof r === 'object' && r !== null ? r as Record<string, unknown> : {};
    const { id, glob, tier, disposition, why, only } = o;
    if (typeof id !== 'string' || typeof glob !== 'string' || typeof why !== 'string'
      || typeof tier !== 'number' || !(TIERS as readonly number[]).includes(tier)
      || typeof disposition !== 'string' || !(DISPOSITIONS as readonly string[]).includes(disposition)
      || (only !== undefined && only !== 'binary' && only !== 'text')) {
      throw new Error(`tier rule ${i + 1}: needs id, glob, tier 0-3, a known disposition and why`);
    }
    return { id, glob, tier: tier as Tier, disposition: disposition as Disposition, why, ...(only === undefined ? {} : { only }) };
  });
}

export function classifier(rules: readonly TierRule[]): (rel: string, binary: boolean) => TierRule {
  const compiled = rules.map((r) => ({ r, rx: globToRegExp(r.glob) }));
  return (rel, binary) => {
    for (const { r, rx } of compiled) {
      if (r.only === 'binary' && !binary) continue;
      if (r.only === 'text' && binary) continue;
      if (rx.test(rel)) return r;
    }
    return binary ? FALLBACK_BINARY : FALLBACK_TEXT;
  };
}

/** Distinct facts a text file states, as the compiler would split it: Markdown headings, JSONL rows, JSON top-level keys. */
export function factCount(rel: string, text: string): number {
  const ext = extOf(rel);
  if (ext === 'md') return Math.max(1, (text.match(/^#{1,4}\s+\S/gm) ?? []).length);
  if (ext === 'jsonl' || ext === 'csv' || ext === 'tsv') return Math.max(1, text.split('\n').filter((l) => l.trim() !== '').length);
  if (ext === 'json') {
    try {
      const v: unknown = JSON.parse(text);
      if (Array.isArray(v)) return Math.max(1, v.length);
      if (typeof v === 'object' && v !== null) return Math.max(1, Object.keys(v).length);
    } catch { return 1; }
  }
  return Math.max(1, (text.match(/^#{1,4}\s+\S/gm) ?? []).length);
}

/** What the artifact costs an agent after the tier move: Tier 1 is its facts as rows, never more than reading it today. */
export function compiledTokens(tier: Tier, disposition: Disposition, tokensToday: number, facts: number): number {
  if (disposition === 'regenerate-delete' || disposition === 'dedupe' || disposition === 'archive-pin') return 0;
  if (tier === 1) return Math.min(tokensToday, facts * TOKENS_PER_FACT);
  if (tier === 0) return Math.min(tokensToday, TOKENS_PER_POINTER);
  return 0; // Tier 2 is for humans and regenerated; Tier 3 sits outside the agent walk.
}

export function inventory(files: readonly WalkedFile[], rules: readonly TierRule[], prefix = ''): FileRow[] {
  const classify = classifier(rules);
  return files.map((f) => {
    const rel = prefix + f.rel;
    const binary = isBinaryFile(f.abs);
    const buf = readFileSync(f.abs);
    const sha = sha256(buf);
    const rule = classify(rel, binary);
    const tokensToday = binary ? 0 : tokensOfChars(f.bytes);
    const facts = binary || f.bytes > MAX_TEXT_READ ? 1 : factCount(rel, buf.toString('utf8'));
    return {
      rel, bytes: f.bytes, binary, sha, ext: extOf(rel), tier: rule.tier, disposition: rule.disposition, rule: rule.id,
      tokensToday, tokensCompiled: binary ? 0 : compiledTokens(rule.tier, rule.disposition, tokensToday, facts),
    };
  });
}

/** Folder key for a path: its first `depth` segments, where the longest matching `depths` prefix sets the depth. */
export function groupKey(rel: string, depths: Readonly<Record<string, number>>, fallbackDepth: number): string {
  let depth = fallbackDepth, longest = -1;
  for (const [p, d] of Object.entries(depths)) {
    if ((rel === p || rel.startsWith(p.endsWith('/') ? p : `${p}/`)) && p.length > longest) { longest = p.length; depth = d; }
  }
  const segs = rel.split('/');
  return segs.length <= depth ? rel : `${segs.slice(0, depth).join('/')}/`;
}

/** One artifact per group key and tier: a mixed folder (text Tier 1, media Tier 3) shows as two rows, both with their bytes. */
export function aggregate(rows: readonly FileRow[], key: (rel: string) => string): Artifact[] {
  const map = new Map<string, { path: string; tier: Tier; disposition: Disposition; rule: string; files: number; bytes: number; text: number; bin: number;
    today: number; compiled: number }>();
  for (const r of rows) {
    const k = `${key(r.rel)}\0${r.tier}\0${r.disposition}`;
    const a = map.get(k) ?? { path: key(r.rel), tier: r.tier, disposition: r.disposition, rule: r.rule, files: 0, bytes: 0, text: 0, bin: 0, today: 0,
      compiled: 0 };
    a.files++; a.bytes += r.bytes; a.today += r.tokensToday; a.compiled += r.tokensCompiled;
    if (r.binary) a.bin += r.bytes; else a.text += r.bytes;
    if (a.rule !== r.rule && !a.rule.split('+').includes(r.rule)) a.rule = `${a.rule}+${r.rule}`;
    map.set(k, a);
  }
  return [...map.values()]
    .map((a) => ({ path: a.path, files: a.files, bytes: a.bytes, textBytes: a.text, binaryBytes: a.bin, tier: a.tier, disposition: a.disposition,
      rule: a.rule, tokensToday: a.today, tokensCompiled: a.compiled }))
    .toSorted((x, y) => y.bytes - x.bytes || (x.path < y.path ? -1 : x.path > y.path ? 1 : x.tier - y.tier));
}

export interface DuplicateSet {
  readonly sha: string;
  readonly bytes: number;
  readonly copies: readonly string[];
  /** Bytes that deleting every copy but the first would save. */
  readonly wasted: number;
}

/** Byte-identical files of at least `minBytes`, biggest waste first. */
export function duplicates(rows: readonly FileRow[], minBytes = 1024): DuplicateSet[] {
  const by = new Map<string, FileRow[]>();
  for (const r of rows) if (r.bytes >= minBytes) by.set(r.sha, [...(by.get(r.sha) ?? []), r]);
  return [...by.values()].filter((g) => g.length > 1).map((g) => {
    const first = g[0];
    const bytes = first === undefined ? 0 : first.bytes;
    return { sha: first === undefined ? '' : first.sha, bytes, copies: g.map((r) => r.rel), wasted: bytes * (g.length - 1) };
  }).toSorted((a, b) => b.wasted - a.wasted || (a.sha < b.sha ? -1 : 1));
}

export interface TierTotals {
  readonly tier: Tier;
  readonly files: number;
  readonly bytes: number;
  readonly tokensToday: number;
  readonly tokensCompiled: number;
}

export function tierTotals(rows: readonly FileRow[]): TierTotals[] {
  return TIERS.map((tier) => {
    const t = rows.filter((r) => r.tier === tier);
    return { tier, files: t.length, bytes: t.reduce((n, r) => n + r.bytes, 0), tokensToday: t.reduce((n, r) => n + r.tokensToday, 0),
      tokensCompiled: t.reduce((n, r) => n + r.tokensCompiled, 0) };
  });
}

export function dispositionTotals(rows: readonly FileRow[]): Record<Disposition, { files: number; bytes: number }> {
  const out = Object.fromEntries(DISPOSITIONS.map((d) => [d, { files: 0, bytes: 0 }])) as Record<Disposition, { files: number; bytes: number }>;
  for (const r of rows) { out[r.disposition].files++; out[r.disposition].bytes += r.bytes; }
  return out;
}
