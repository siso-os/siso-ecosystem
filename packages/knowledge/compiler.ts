#!/usr/bin/env node
// The knowledge compiler and auditor. It reads a repo's corpus manifest and retired-claims file, walks its docs and its
// research homes, and returns every problem as a finding (dead citation, stale `current` row, retired claim said again,
// a settled topic researched again, an unindexed research doc, binary bloat, byte-identical copies, a hand-written index,
// a generated view that drifted), plus the compiled Tier-1 index, a Tier-2 Markdown view and a <500-token agent briefing.
// Deterministic: `today` is an input, every list is sorted, nothing reads the network.
//
//   node ops/knowledge-compiler/compiler.ts audit   [--profile <json>] [--today YYYY-MM-DD] [--json]
//   node ops/knowledge-compiler/compiler.ts compile [--profile <json>] [--today YYYY-MM-DD] [--out <dir>]
//   node ops/knowledge-compiler/compiler.ts check   [--profile <json>]   exit 1 when the committed views drift
//   node ops/knowledge-compiler/compiler.ts transfer --target <dir> [--skip glob,glob] [--json]
//                                                    run the profile's retired claims over another tree (a successor repo)
// Exit: 0 clean (warnings allowed), 1 at least one error finding, 2 bad usage or unreadable input.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINDING_CODES, finding, parseCorpus, parseRetiredClaims } from './schema.ts';
import type { Citation, Finding, KnowledgeEntry, RetiredClaim } from './schema.ts';
import { bestLine, globToRegExp, isBinaryFile, norm, redactor, sha256, terms, tokensOf, walk } from './text.ts';
import type { Redactor, WalkedFile } from './text.ts';
import { inventory, duplicates } from './inventory.ts';

const DAY = 86_400_000;
export const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- inputs

export interface ResearchHome {
  /** Absolute directory on this machine. */
  readonly root: string;
  /** How corpus citations spell this root (`~/Work/notes/`, `docs/research/`). */
  readonly citePrefix: string;
}

export interface AuditInput {
  readonly repoRoot: string;
  /** What `~/` means in a citation; null = house citations are not resolved (never a finding). */
  readonly houseHome: string | null;
  readonly corpusRaw: unknown;
  readonly claimsRaw: unknown;
  readonly today: string;
  readonly defaultTtlDays: number;
  /** Paths git tracks (a sparse checkout still counts them); null = existence on disk only. */
  readonly tracked: ReadonlySet<string> | null;
  /** Text files searched for retired claims, relative to repoRoot. */
  readonly claimScan: readonly WalkedFile[];
  /** Files in the docs tree checked for bloat, duplicates and hand-written indexes. */
  readonly docs: readonly WalkedFile[];
  readonly docsPrefix: string;
  readonly binaryBudgetBytes: number;
  readonly research: readonly ResearchHome[];
  /** Research doc extensions counted by the re-research and unindexed detectors. */
  readonly researchExt: readonly string[];
  /** Globs (relative to a research home) that are not research: repo mirrors, vendored trees. */
  readonly researchSkip: readonly string[];
  /** Committed Tier-2 views and the render each must equal. */
  readonly views: readonly { readonly path: string; readonly expected: string }[];
}

// ---------------------------------------------------------------- citations

export function resolveCitation(c: Citation, repoRoot: string, houseHome: string | null): string | null {
  if (c.kind === 'repo') return join(repoRoot, c.ref);
  if (c.kind === 'house' && houseHome !== null) return join(houseHome, c.ref.slice(2));
  return null;
}

/** A citation with its best line filled in, when it is a readable text file. */
export function anchor(c: Citation, words: readonly string[], repoRoot: string, houseHome: string | null): Citation {
  const abs = resolveCitation(c, repoRoot, houseHome);
  if (abs === null || !existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 4 << 20 || isBinaryFile(abs)) return c;
  return { ...c, line: bestLine(readFileSync(abs, 'utf8'), words) };
}

const citeText = (c: Citation): string => (c.line === undefined ? c.ref : `${c.ref}:${c.line}`);

// ---------------------------------------------------------------- checks

export function checkEntries(entries: readonly KnowledgeEntry[], input: Pick<AuditInput, 'repoRoot' | 'tracked' | 'today'>): Finding[] {
  const out: Finding[] = [];
  const now = Date.parse(`${input.today}T00:00:00Z`);
  const byTopic = new Map(entries.map((e) => [e.topic, e]));
  const seen = new Map<string, string>();
  for (const e of entries) {
    for (const c of [e.home, ...e.also]) {
      if (/(^|\/)\.credentials(\/|$)/.test(c.ref)) {
        out.push(finding('secret-path', e.id, `cites ${c.ref}, inside a credentials folder`, 'cite the doc that describes the secret, never the secret'));
      } else if (c.kind === 'repo' && !existsSync(join(input.repoRoot, c.ref)) && !(input.tracked?.has(c.ref) ?? false)) {
        out.push(finding('dead-citation', e.id, `cites ${c.ref}, which is not in the repo`,
          'point it at the file that now holds the fact, or mark the row superseded'));
      }
    }
    const verified = Date.parse(`${e.verifiedDate}T00:00:00Z`);
    const age = Math.floor((now - verified) / DAY);
    if (verified > now) out.push(finding('future-date', e.id, `verified ${e.verifiedDate}, after today ${input.today}`,
      'use the date the fact was last checked'));
    else if (e.status === 'current' && !e.evergreen && age > e.ttlDays) {
      out.push(finding('stale-current', e.id, `current but verified ${e.verifiedDate} (${age} days ago, TTL ${e.ttlDays})`,
        're-check the source and move verifiedDate, or mark it stale with a successor'));
    }
    if (e.supersededBy !== null) {
      const next = byTopic.get(e.supersededBy);
      if (next === undefined) out.push(finding('broken-supersession', e.id, `names successor "${e.supersededBy}", which is no row`, 'name the current row'));
      else if (next.status !== 'current') out.push(finding('broken-supersession', e.id,
        `successor "${next.topic}" is ${next.status}, not current`, 'point at the end of the chain', 'warn'));
    } else if (e.status === 'stale') {
      out.push(finding('broken-supersession', e.id, 'stale with no successor', 'name the current row in `see`'));
    }
    for (const name of [e.topic, ...e.aliases]) {
      const k = norm(name);
      const prior = seen.get(k);
      if (prior !== undefined && prior !== e.id) out.push(finding('duplicate-name', e.id,
        `"${name}" is also ${prior}'s topic or alias`, 'one name, one row: merge the rows or drop the alias'));
      else seen.set(k, e.id);
    }
  }
  return out;
}

export function checkClaimsSelf(claims: readonly RetiredClaim[]): Finding[] {
  const out: Finding[] = [];
  for (const c of claims) {
    const rx = new RegExp(c.wrong, 'i');
    for (const s of c.catch) if (!rx.test(s)) out.push(finding('retired-claim-selftest', c.id, `misses its catch sentence "${s.slice(0,
      80)}"`, 'widen the pattern'));
    for (const s of c.pass) if (rx.test(s)) out.push(finding('retired-claim-selftest', c.id, `hits its pass sentence "${s.slice(0,
      80)}"`, 'narrow the pattern'));
  }
  return out;
}

export interface LeakReport {
  readonly findings: readonly Finding[];
  /** claim id -> file -> lines that say it */
  readonly hits: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;
  readonly filesScanned: number;
}

/** Every file saying a retired claim more often than its allowance; allowances the tree no longer needs are warnings. */
export function checkClaimLeaks(claims: readonly RetiredClaim[], files: readonly WalkedFile[], selfPaths: ReadonlySet<string> = new Set()): LeakReport {
  const out: Finding[] = [];
  const hits: Record<string, Record<string, number[]>> = {};
  const compiled = claims.map((c) => ({ c, rx: new RegExp(c.wrong, 'i') }));
  let scanned = 0;
  for (const f of files) {
    if (selfPaths.has(f.rel) || f.bytes > 2 << 20 || isBinaryFile(f.abs)) continue;
    scanned++;
    const lines = readFileSync(f.abs, 'utf8').split('\n');
    for (const { c, rx } of compiled) {
      const at: number[] = [];
      for (const [i, line] of lines.entries()) if (rx.test(line)) at.push(i + 1);
      if (at.length === 0) continue;
      (hits[c.id] ??= {})[f.rel] = at;
      const allowed = c.allowed[f.rel] ?? 0;
      if (at.length > allowed) {
        out.push(finding('retired-claim-leak',
          `${f.rel}:${at[0] ?? 1}`, `says retired claim "${c.id}" ${at.length}x (allowed ${allowed})`, `rewrite it to the truth: ${c.truth.slice(0, 160)}`));
      }
    }
  }
  const scannedSet = new Set(files.map((f) => f.rel));
  for (const c of claims) {
    for (const [file, n] of Object.entries(c.allowed)) {
      const have = hits[c.id]?.[file]?.length ?? 0;
      if (scannedSet.has(file) && have < n) {
        out.push(finding('retired-claim-allowance-stale', `${c.id} @ ${file}`, `allows ${n}, the file now says it ${have}x`,
          `lower allowed to ${have}`, 'warn'));
      }
    }
  }
  return { findings: out, hits, filesScanned: scanned };
}

export interface ResearchDoc {
  /** How a corpus row would cite it: citePrefix + path under the root. */
  readonly cite: string;
  /** The research home's cite prefix and the doc's top folder under it: the unit unindexed docs are counted by. */
  readonly folder: string;
  readonly signature: string;
  /** A hand-kept index or "brain" page: the kind that rots (see isHandwrittenIndex). */
  readonly handwrittenIndex: boolean;
}

/** Research docs under each home, minus `skip` globs (relative to the home: repo mirrors, vendored trees). */
export function researchDocs(homes: readonly ResearchHome[], exts: readonly string[], skip: readonly string[] = []): ResearchDoc[] {
  const out: ResearchDoc[] = [];
  const extRx = new RegExp(`\\.(${exts.map((e) => e.replace(/[^a-z0-9]/gi, '')).join('|')})$`, 'i');
  const skipRx = skip.map(globToRegExp);
  for (const h of homes) {
    for (const f of walk(h.root)) {
      if (!extRx.test(f.rel) || f.bytes > 2 << 20 || skipRx.some((g) => g.test(f.rel))) continue;
      const text = readFileSync(f.abs, 'utf8');
      const head = text.split('\n').find((l) => /^#\s+\S/.test(l)) ?? '';
      const top = f.rel.includes('/') ? `${f.rel.slice(0, f.rel.indexOf('/'))}/` : '(top-level files)';
      out.push({ cite: h.citePrefix + f.rel, folder: h.citePrefix + top, signature: ` ${norm(`${f.rel.replace(/[/_.-]/g, ' ')} ${head}`)} `,
        handwrittenIndex: isHandwrittenIndex(f.rel, text) });
    }
  }
  return out.toSorted((a, b) => (a.cite < b.cite ? -1 : 1));
}

/** Whether a corpus citation covers a doc: the same path, or a folder that holds it. */
export const covers = (citation: string, docCite: string): boolean =>
  docCite === citation || docCite.startsWith(citation.endsWith('/') ? citation : `${citation}/`);

/** Names of a topic as phrases a doc signature must contain; a lone short word is too weak to count. */
const topicPhrases = (e: KnowledgeEntry): string[] => [e.topic, ...e.aliases].map(norm).filter((p) => p.length >= 6);

export interface ResearchReport {
  readonly findings: readonly Finding[];
  readonly docs: number;
  readonly cited: number;
  /** topic id -> uncited docs that research it again */
  readonly reResearch: Readonly<Record<string, readonly string[]>>;
  readonly unindexed: readonly string[];
}

export function checkResearch(entries: readonly KnowledgeEntry[], docs: readonly ResearchDoc[]): ResearchReport {
  const out: Finding[] = [];
  const citations = entries.flatMap((e) => [e.home, ...e.also]).map((c) => c.ref);
  const isCited = (d: ResearchDoc): boolean => citations.some((c) => covers(c, d.cite));
  const cited = docs.filter(isCited);
  const reResearch: Record<string, string[]> = {};
  const matched = new Set<string>();
  for (const e of entries) {
    if (!e.doNotReresearch) continue;
    const phrases = topicPhrases(e);
    const again = docs.filter((d) => !isCited(d) && phrases.some((p) => d.signature.includes(` ${p} `)));
    for (const d of again) matched.add(d.cite);
    if (again.length > 0) {
      reResearch[e.id] = again.map((d) => d.cite);
      out.push(finding('re-research', e.id,
        `settled topic "${e.topic}" has ${again.length} uncited research doc(s), e.g. ${again[0]?.cite ?? ''}`,
        'cite them as `also` on the row (history) or retire them; never research a settled topic again',
        'warn'));
    }
  }
  const uncited = docs.filter((d) => !isCited(d) && !matched.has(d.cite));
  const unindexed = uncited.map((d) => d.cite);
  const byFolder = new Map<string, number>();
  for (const d of uncited) byFolder.set(d.folder, (byFolder.get(d.folder) ?? 0) + 1);
  for (const d of docs.filter((x) => x.handwrittenIndex)) {
    out.push(finding('handwritten-index', d.cite, 'a hand-kept index or brain page no tool generates',
      'move each fact to a corpus row (one home each) and generate the page, or retire it', 'warn'));
  }
  for (const [folder, n] of [...byFolder].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    out.push(finding('unindexed-research', folder,
      `${n} research doc(s) no corpus row cites`, 'distil each into a row (or cite the folder from the row it informs), then archive the prose', 'info'));
  }
  return { findings: out, docs: docs.length, cited: cited.length, reResearch, unindexed };
}

const INDEX_NAME = /(^|[-_/])(index|map|brain|catalog|catalogue|toc|directory)([-_.]|$)/i;
const INDEX_HEADING = /^#\s.*\b(index|map|brain|catalog|catalogue|directory)\b/im;
const GENERATED_MARK = /generated (by|from)|auto-?generated|do not edit|never this page|--write\b/i;

/**
 * An index-shaped Markdown page with no generator mark: the kind that rots. Named or headed like an index (index, map,
 * brain, catalog, toc, directory) and either mostly links (>= 35% of lines) or a long hand-kept fact list (>= 40 lines, half of
 * them bullets or table rows): the hand-kept "brain" pages that rot first.
 */
export function isHandwrittenIndex(rel: string, text: string): boolean {
  if (!rel.endsWith('.md')) return false;
  const top = text.split('\n').slice(0, 12).join('\n');
  if (!INDEX_NAME.test(rel.slice(rel.lastIndexOf('/') + 1)) && !INDEX_HEADING.test(top)) return false;
  if (GENERATED_MARK.test(top)) return false;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 8) return false;
  const linky = lines.filter((l) => /\]\(|`[^`]*\/[^`]*`|https?:\/\//.test(l)).length;
  const listy = lines.filter((l) => /^\s*(?:[-*+]\s|\d+[.)]\s|\|)/.test(l)).length;
  return linky / lines.length >= 0.35 || (lines.length >= 40 && listy / lines.length >= 0.5);
}

const kib = (bytes: number): number => Math.round(bytes / 1024);

export interface DocsReport {
  readonly findings: readonly Finding[];
  readonly bloatBytes: number;
  readonly duplicateBytes: number;
}

export function checkDocs(files: readonly WalkedFile[], prefix: string, limitBytes: number): DocsReport {
  const out: Finding[] = [];
  let bloatBytes = 0;
  for (const f of files) {
    if (f.bytes > limitBytes && isBinaryFile(f.abs)) {
      bloatBytes += f.bytes;
      out.push(finding('binary-bloat', prefix + f.rel,
        `${kib(f.bytes)} KiB binary in the docs tree (limit ${kib(limitBytes)} KiB)`, 'move it to the media lake and commit a sha256 manifest row'));
    } else if (f.rel.endsWith('.md') && f.bytes < 2 << 20 && isHandwrittenIndex(f.rel, readFileSync(f.abs, 'utf8'))) {
      out.push(finding('handwritten-index', prefix + f.rel, 'an index page no tool generates', 'generate it from the corpus (Tier 2) or delete it', 'warn'));
    }
  }
  const dups = duplicates(inventory(files, [], prefix));
  for (const d of dups) {
    out.push(finding('exact-duplicate', d.copies[0] ?? d.sha, `${d.copies.length} byte-identical copies (${kib(d.wasted)} KiB wasted): ${d.copies.slice(1,
      4).join(', ')}${d.copies.length > 4 ? ', ...' : ''}`, 'keep one copy and point at it', 'warn'));
  }
  return { findings: out, bloatBytes, duplicateBytes: dups.reduce((n, d) => n + d.wasted, 0) };
}

export function checkViews(views: AuditInput['views'], repoRoot: string): Finding[] {
  return views.filter((v) => !existsSync(join(repoRoot, v.path)) || readFileSync(join(repoRoot, v.path), 'utf8') !== v.expected)
    .map((v) => finding('generated-drift', v.path, 'differs from a fresh render (hand-edited or stale)',
      'run `compiler.ts compile` and commit the result; edit the sources, never the view'));
}

// ---------------------------------------------------------------- compile

export interface CompiledEntry {
  readonly id: string;
  readonly topic: string;
  readonly aliases: readonly string[];
  readonly area: string;
  readonly status: KnowledgeEntry['status'];
  readonly verifiedDate: string;
  readonly expires: string | null;
  readonly settled: boolean;
  readonly summary: string;
  readonly home: string;
  readonly also: readonly string[];
  readonly supersededBy: string | null;
}

export interface CompiledClaim {
  readonly id: string;
  readonly wrong: string;
  readonly truth: string;
  readonly home: string;
}

export interface CompiledIndex {
  readonly schema: 'knowledge-compiler.index/1';
  readonly compiledFor: string;
  readonly sources: { readonly corpusSha256: string; readonly claimsSha256: string };
  readonly areas: Readonly<Record<string, string>>;
  readonly entries: readonly CompiledEntry[];
  readonly claims: readonly CompiledClaim[];
}

const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

export function compileIndex(entries: readonly KnowledgeEntry[], claims: readonly RetiredClaim[], areas: Readonly<Record<string, string>>,
  ctx: { readonly repoRoot: string; readonly houseHome: string | null; readonly today: string; readonly corpusText: string; readonly claimsText: string;
    readonly redact: Redactor }): CompiledIndex {
  const r = ctx.redact;
  return {
    schema: 'knowledge-compiler.index/1',
    compiledFor: ctx.today,
    sources: { corpusSha256: sha256(ctx.corpusText), claimsSha256: sha256(ctx.claimsText) },
    areas,
    entries: entries.map((e) => {
      const words = terms([e.topic, ...e.aliases].join(' '));
      return {
        id: e.id, topic: r(e.topic), aliases: e.aliases.map(r), area: e.area, status: e.status, verifiedDate: e.verifiedDate,
        expires: e.evergreen ? null : addDays(e.verifiedDate, e.ttlDays), settled: e.doNotReresearch, summary: r(e.summary),
        home: r(citeText(anchor(e.home, words, ctx.repoRoot, ctx.houseHome))),
        also: e.also.map((c) => r(citeText(anchor(c, words, ctx.repoRoot, ctx.houseHome)))),
        supersededBy: e.supersededBy === null ? null : r(e.supersededBy),
      };
    }),
    claims: claims.map((c) => ({ id: c.id, wrong: c.wrong, truth: r(c.truth), home: r(c.home) })),
  };
}

const cell = (s: string): string => s.replace(/\|/g, '\\|');

/** The Tier-2 human view of a compiled index: one table per area, generated, never edited. */
export function renderView(ix: CompiledIndex): string {
  const out = ['# Compiled knowledge: what is already answered, and where', '',
    '<!-- Generated by siso knowledge compile; edit the corpus manifest, never this page. -->', '',
    'Every answer carries its provenance tag: `[PRIMARY: <home>]` is the one file (and line) the fact lives in.', '',
    `Compiled for ${ix.compiledFor} from corpus sha256 \`${ix.sources.corpusSha256.slice(0,
      12)}\` and retired claims sha256 \`${ix.sources.claimsSha256.slice(0, 12)}\`.`,
    `${ix.entries.length} topics, ${ix.claims.length} retired claims. Query: \`siso knowledge query <topic>\`.`];
  const areas = Object.keys(ix.areas).length > 0 ? ix.areas : Object.fromEntries([...new Set(ix.entries.map((e) => e.area))].map((a) => [a, a]));
  for (const [area, title] of Object.entries(areas)) {
    out.push('', `## ${title}`, '', '| Topic | Status | Verified | Expires | Home | Answer |', '|---|---|---|---|---|---|');
    for (const e of ix.entries.filter((x) => x.area === area)) {
      const status = e.status + (e.settled ? ', settled' : '') + (e.supersededBy === null ? '' : `; see ${e.supersededBy}`);
      out.push(`| ${cell(e.topic)} | ${cell(status)} | ${e.verifiedDate} | ${e.expires
        ?? 'evergreen'} | \`${cell(e.home)}\` | ${cell(e.summary)} [PRIMARY: ${cell(e.home)}] |`);
    }
  }
  out.push('', '## Retired claims (never say these again)', '', '| Id | Truth | Home |', '|---|---|---|');
  for (const c of ix.claims) out.push(`| ${c.id} | ${cell(c.truth)} [PRIMARY: ${cell(c.home)}] | \`${c.home}\` |`);
  return `${out.join('\n')}\n`;
}

/** The agent briefing: counts, the worst findings and the one command to run. Held under `budget` tokens. */
export function renderBriefing(ix: CompiledIndex, findings: readonly Finding[], budget = 480): string {
  const count = (s: string): number => ix.entries.filter((e) => e.status === s).length;
  const errors = findings.filter((f) => f.severity === 'error');
  const byCode = new Map<string, number>();
  for (const f of findings) byCode.set(f.code, (byCode.get(f.code) ?? 0) + 1);
  const head = [
    '# Knowledge briefing (generated)',
    `${ix.entries.length} topics (${count('current')} current, ${count('stale')} stale, ${count('superseded')} superseded); `
      + `${ix.entries.filter((e) => e.settled).length} settled: never research them again.`,
    `${ix.claims.length} retired claims are checks; saying one again fails CI.`,
    'Before any research: `siso knowledge query <topic>`; a settled current row IS the answer.',
    `Audit: ${errors.length} errors, ${findings.length - errors.length} warnings/info.`,
    ...[...byCode].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([code,
      n]) => `- ${code} x${n}: ${FINDING_CODES[code as keyof typeof FINDING_CODES]}`),
  ];
  const lines = [...head];
  for (const f of errors) {
    const line = `- [${f.code}] ${f.subject}: ${f.message}`;
    if (tokensOf([...lines, line,
      '- ...'].join('\n')) > budget) { lines.push(`- ... ${errors.length - (lines.length - head.length)} more errors (--json)`); break; }
    lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- whole audit

export interface AuditResult {
  readonly findings: readonly Finding[];
  readonly entries: readonly KnowledgeEntry[];
  readonly claims: readonly RetiredClaim[];
  readonly areas: Readonly<Record<string, string>>;
  readonly leaks: LeakReport;
  readonly research: ResearchReport;
  readonly docs: DocsReport;
  readonly ms: number;
}

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 } as const;
/** Findings sorted errors first, then by code and subject; one finding per code and subject (a docs-tree file that is also
 *  in a research home is reported once). */
const sortFindings = (fs: readonly Finding[]): Finding[] =>
  [...new Map(fs.map((f) => [`${f.code}\0${
    f.subject}`, f])).values()].toSorted(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
      || (a.code < b.code ? -1 : a.code > b.code ? 1 : a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0),
  );

export function audit(input: AuditInput): AuditResult {
  const t0 = performance.now();
  const corpus = parseCorpus(input.corpusRaw, { defaultTtlDays: input.defaultTtlDays });
  const claims = parseRetiredClaims(input.claimsRaw);
  const leaks = checkClaimLeaks(claims.claims, input.claimScan);
  const research = checkResearch(corpus.entries, researchDocs(input.research, input.researchExt, input.researchSkip));
  const docs = checkDocs(input.docs, input.docsPrefix, input.binaryBudgetBytes);
  const findings = sortFindings([
    ...corpus.findings, ...claims.findings,
    ...checkEntries(corpus.entries, input),
    ...checkClaimsSelf(claims.claims),
    ...leaks.findings, ...research.findings, ...docs.findings,
    ...checkViews(input.views, input.repoRoot),
  ]);
  return { findings, entries: corpus.entries, claims: claims.claims, areas: corpus.areas, leaks, research, docs, ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------- profile (where a repo keeps each input)

export interface Profile {
  readonly repoRoot: string;
  readonly corpus: string;
  readonly claims: string;
  readonly defaultTtlDays: number;
  readonly houseHome: string | null;
  readonly claimScanRoots: readonly string[];
  readonly claimScanSkip: readonly string[];
  readonly docsRoot: string;
  readonly binaryBudgetBytes: number;
  readonly research: readonly ResearchHome[];
  readonly researchExt: readonly string[];
  readonly researchSkip: readonly string[];
  readonly redaction: { readonly hashListFiles: readonly string[]; readonly salt: string };
  readonly outDir: string;
}

const str = (o: Record<string, unknown>, k: string): string => {
  const v = o[k];
  if (typeof v !== 'string' || v === '') throw new Error(`profile: "${k}" must be a non-empty string`);
  return v;
};
const strs = (o: Record<string, unknown>, k: string): string[] => {
  const v = o[k];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`profile: "${k}" must be a list of strings`);
  return v;
};

/** `~/x` -> home; relative -> against `base`. */
export const expand = (p: string, base: string, home: string): string =>
  (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : isAbsolute(p) ? p : resolve(base, p));

export function loadProfile(file: string, home = homedir()): Profile {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('profile: expected an object');
  const o = raw as Record<string, unknown>;
  const base = dirname(file);
  const repoRoot = expand(str(o, 'repoRoot'), base, home);
  const red = o['redaction'];
  const redObj = typeof red === 'object' && red !== null ? red as Record<string, unknown> : {};
  const researchRaw = o['research'];
  if (!Array.isArray(researchRaw)) throw new Error('profile: "research" must be a list');
  const ttl = o['defaultTtlDays'], budget = o['binaryBudgetBytes'], houseHome = o['houseHome'];
  if (typeof ttl !== 'number' || typeof budget !== 'number') throw new Error('profile: defaultTtlDays and binaryBudgetBytes are numbers');
  return {
    repoRoot, corpus: str(o, 'corpus'), claims: str(o, 'claims'), defaultTtlDays: ttl,
    houseHome: houseHome === null ? null : typeof houseHome === 'string' ? expand(houseHome, base, home) : home,
    claimScanRoots: strs(o, 'claimScanRoots'), claimScanSkip: strs(o, 'claimScanSkip'),
    docsRoot: str(o, 'docsRoot'), binaryBudgetBytes: budget,
    research: researchRaw.map((r: unknown) => {
      const ro = typeof r === 'object' && r !== null ? r as Record<string, unknown> : {};
      return { root: expand(str(ro, 'root'), base, home), citePrefix: str(ro, 'citePrefix') };
    }),
    researchExt: strs(o, 'researchExt'), researchSkip: strs(o, 'researchSkip'),
    redaction: {
      hashListFiles: Array.isArray(redObj['hashListFiles']) ? redObj['hashListFiles'].filter((x): x is string => typeof x === 'string').map((x) => expand(x,
        base, home)) : [],
      salt: typeof redObj['salt'] === 'string' ? redObj['salt'] : '',
    },
    outDir: expand(str(o, 'outDir'), base, home),
  };
}

/** Files under the profile's claim-scan roots, minus skipped globs, as repo-relative walked files. */
function claimScanFiles(p: Profile): WalkedFile[] {
  const skip = p.claimScanSkip.map(globToRegExp);
  const out: WalkedFile[] = [];
  for (const r of p.claimScanRoots) {
    const abs = join(p.repoRoot, r);
    if (!existsSync(abs)) continue;
    const files = statSync(abs).isFile() ? [{ rel: '', abs, bytes: statSync(abs).size }] : walk(abs);
    for (const f of files) {
      const rel = f.rel === '' ? r : `${r.replace(/\/$/, '')}/${f.rel}`;
      if (!skip.some((g) => g.test(rel))) out.push({ rel, abs: f.abs, bytes: f.bytes });
    }
  }
  return out;
}

export interface Built {
  readonly result: AuditResult;
  readonly index: CompiledIndex;
  readonly view: string;
  readonly briefing: string;
}

/** Audit + compile in one pass. The views check compares the profile's outDir with this very render. */
export function build(p: Profile, today: string, checkViewsOnDisk: boolean): Built {
  const corpusText = readFileSync(join(p.repoRoot, p.corpus), 'utf8');
  const claimsText = readFileSync(join(p.repoRoot, p.claims), 'utf8');
  const corpusRaw: unknown = JSON.parse(corpusText);
  const claimsRaw: unknown = JSON.parse(claimsText);
  const docsAbs = join(p.repoRoot, p.docsRoot);
  const base = {
    repoRoot: p.repoRoot, houseHome: p.houseHome, corpusRaw, claimsRaw, today, defaultTtlDays: p.defaultTtlDays, tracked: null,
    claimScan: claimScanFiles(p), docs: walk(docsAbs), docsPrefix: `${p.docsRoot.replace(/\/$/, '')}/`,
    binaryBudgetBytes: p.binaryBudgetBytes, research: p.research.filter((r) => existsSync(r.root)), researchExt: p.researchExt, researchSkip: p.researchSkip,
  };
  const first = audit({ ...base, views: [] });
  const redact = redactor(p.redaction);
  const index = compileIndex(first.entries, first.claims, first.areas, { repoRoot: p.repoRoot, houseHome: p.houseHome, today, corpusText, claimsText, redact });
  const view = renderView(index);
  const briefing = renderBriefing(index, first.findings);
  if (!checkViewsOnDisk) return { result: first, index, view, briefing };
  const drift = checkViews([{ path: join(p.outDir, 'KNOWLEDGE.md'), expected: view }, { path: join(p.outDir, 'compiled-index.json'),
    expected: `${JSON.stringify(index, null, 2)}\n` }], '/');
  return { result: { ...first, findings: sortFindings([...first.findings, ...drift]) }, index, view, briefing };
}

// ---------------------------------------------------------------- CLI

export const DEFAULT_PROFILE = join(HERE, 'knowledge.profile.json');

function arg(argv: readonly string[], name: string): string | null {
  const i = argv.indexOf(name);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v === undefined ? null : v;
}

/** The profile's retired claims run over another tree: what a successor repo says that its predecessor retired. */
export function transfer(p: Profile, target: string, skip: readonly string[]): LeakReport {
  const raw: unknown = JSON.parse(readFileSync(join(p.repoRoot, p.claims), 'utf8'));
  const claims = parseRetiredClaims(raw).claims;
  const skipRx = skip.map(globToRegExp);
  return checkClaimLeaks(claims, walk(target).filter((f) => !skipRx.some((g) => g.test(f.rel))));
}

function main(argv: readonly string[]): number {
  const cmd = argv[0];
  if (cmd !== 'audit' && cmd !== 'compile' && cmd !== 'check' && cmd !== 'transfer') {
    process.stderr.write('usage: compiler.ts audit|compile|check|transfer [--profile <json>] [--today YYYY-MM-DD] [--json] [--out <dir>] [--target <dir>]\n');
    return 2;
  }
  const profile = loadProfile(arg(argv, '--profile') ?? DEFAULT_PROFILE);
  if (cmd === 'transfer') {
    const target = arg(argv, '--target');
    if (target === null) { process.stderr.write('transfer: --target <dir> is required\n'); return 2; }
    const report = transfer(profile, resolve(target), (arg(argv, '--skip') ?? '').split(',').filter(Boolean));
    const leaks = report.findings.filter((f) => f.code === 'retired-claim-leak');
    const redact = redactor(profile.redaction);
    if (argv.includes('--json')) process.stdout.write(`${redact(JSON.stringify({ filesScanned: report.filesScanned, leaks }, null, 2))}\n`);
    else for (const f of leaks) process.stdout.write(redact(`${f.subject}: ${f.message}\n`));
    process.stdout.write(`${leaks.length} retired-claim hit(s) in ${report.filesScanned} files\n`);
    return leaks.length > 0 ? 1 : 0;
  }
  const today = arg(argv, '--today') ?? new Date().toISOString().slice(0, 10);
  const built = build(profile, today, cmd === 'check');
  const fs = built.result.findings;
  const errors = fs.filter((f) => f.severity === 'error').length;
  if (cmd === 'compile') {
    const out = arg(argv, '--out') ?? profile.outDir;
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'compiled-index.json'), `${JSON.stringify(built.index, null, 2)}\n`);
    writeFileSync(join(out, 'KNOWLEDGE.md'), built.view);
    writeFileSync(join(out, 'BRIEFING.md'), built.briefing);
    process.stdout.write(`compiled ${built.index.entries.length} topics, ${built.index.claims.length} claims -> ${out} (${built.result.ms} ms audit)\n`);
    return 0;
  }
  if (argv.includes('--json')) {
    const redact = redactor(profile.redaction);
    process.stdout.write(`${redact(JSON.stringify({ today, ms: built.result.ms, errors, findings: fs }, null, 2))}\n`);
  } else {
    process.stdout.write(redactor(profile.redaction)(built.briefing));
  }
  return errors > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`compiler: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
