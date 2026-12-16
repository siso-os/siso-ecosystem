// Load indexed records on demand and produce a decision brief and stable prompt slices.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { field, isRecord, parseJson, readJsonOrNull } from '../contract/contract.api.ts';
import type { ContextSlice } from './prompt-infra.ts';
import type { ProtocolId } from './reasoning.core.ts';

export interface CorpusHitItem {
  readonly id: string;
  readonly source: string;
  readonly title: string;
  readonly summary: string;
  readonly mapping: string;
  readonly score: number;
}

export interface CorpusBrief {
  readonly schema: 'siso.corpus-brief/1';
  readonly goal: string;
  readonly corpusDir: string;
  readonly corpusSha: string;
  readonly indexedFiles: number;
  readonly indexedItems: number;
  readonly elapsedMs: number;
  readonly laurenPyramidLayer: { readonly layer: 1 | 2 | 3 | 4 | 5; readonly name: string; readonly rule: string };
  readonly recommendedProtocols: readonly ProtocolId[];
  readonly principles: readonly CorpusHitItem[];
  readonly tombstones: readonly CorpusHitItem[];
  readonly godQuestions: readonly CorpusHitItem[];
  readonly pavement: readonly CorpusHitItem[];
}

export interface CorpusBriefOptions {
  readonly corpusDir?: string;
  readonly repoDir?: string;
  readonly maxPrinciples?: number;
  readonly maxTombstones?: number;
  readonly maxQuestions?: number;
  readonly maxPavement?: number;
}

const STOP = new Set([
  'an', 'as', 'at', 'by', 'do', 'in', 'is', 'of', 'on', 'to', 'we',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'our', 'your', 'all', 'are', 'how', 'can', 'not',
  'but', 'what', 'when', 'where', 'why', 'will', 'should', 'need', 'make', 'use', 'using', 'build', 'system',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strList = (v: unknown): string => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').join(' ') : '');
const clip = (s: string, max = 180): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

export function resolveCorpusDir(repoDir: string, explicitDir?: string): string | null {
  const candidates = explicitDir === undefined
    ? [process.env['SISO_CORPUS_DIR'], join(repoDir, 'corpus'), resolve(repoDir, '..', 'siso-corpus')]
    : [explicitDir];
  const dir = candidates.find(path => path && existsSync(join(path, 'corpus-index.json')));
  return dir ? resolve(dir) : null;
}

function tokenize(goal: string): string[] {
  return [...new Set(goal.toLowerCase().split(/[^a-z0-9#+_-]+/).filter(t => t.length >= 2 && !STOP.has(t)))];
}

// A pair of independent clues carries the same weight as two title words. No corpus text becomes a regular expression.
function topicMatch(pairs: unknown, terms: readonly string[]): boolean {
  if (!Array.isArray(pairs)) return false;
  const words = terms.flatMap(t => t.split(/[-_]/)).filter(Boolean);
  return pairs.some((pair: unknown) => {
    if (!Array.isArray(pair) || pair.length !== 2) return false;
    const left = str(pair[0]).split(' '), right = str(pair[1]).split(' ');
    return words.some(a => left.includes(a) && words.some(b => b !== a && right.includes(b)));
  });
}

function scoreText(terms: readonly string[], title: string, body: string): number {
  // Short terms such as CI and PR must stand alone, including in CI/CD or PR-based.
  const matches = (text: string, term: string): boolean =>
    text.includes(term) && (term.length > 3 || text.split(/[^a-z0-9#+]+/).includes(term));
  const tl = title.toLowerCase(), bl = body.toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (matches(tl, t)) score += 3;
    if (matches(bl, t)) score += 1;
  }
  return score;
}

function recommendProtocols(goal: string): ProtocolId[] {
  const g = goal.toLowerCase();
  const out = new Set<ProtocolId>(['problem-decomposition']);
  if (/\b(delete|cut|bloat|simplify|clean|legacy|refactor|migrate|shelf|prune)\b/.test(g)) out.add('musk-5-step-cut');
  if (/\b(fast|speed|perf|latency|ms|ram|token|cost|scale|amdahl|ci|pg|pool)\b/.test(g)) out.add('physical-floor');
  if (/\b(debug|why|root|bug|fail|crash|red.?team|hypothesis|audit)\b/.test(g)) out.add('competing-hypotheses');
  if (/\b(security|auth|money|ledger|migration|client|sovereign|release|live|store|topology)\b/.test(g)) out.add('cross-provider-review');
  return [...out];
}

function pickLaurenLayer(goal: string): CorpusBrief['laurenPyramidLayer'] {
  const g = goal.toLowerCase();
  if (/\b(type|schema|compiler|edg|contract|api|genome|brand|manifest|store)\b/.test(g)) {
    return { layer: 1, name: 'Types & Compiler', rule: 'Make illegal states unrepresentable in schema/types before writing runtime code.' };
  }
  if (/\b(sql|db|postgres|pg|ledger|money|cent|rbac|grant|rls|outbox|idempoten)\b/.test(g)) {
    return { layer: 2, name: 'DB Constraints & Ledger Invariants', rule: 'Enforce money, tenant isolation, and idempotency in DB/ledger invariants.' };
  }
  if (/\b(lint|gate|wall|leak|secret|boundary|import|brand|white.?label|hook)\b/.test(g)) {
    return { layer: 3, name: 'Static Analysis & Dependency Walls', rule: 'Ship an AST/static rule whose error names the exact fix; never rely on prose.' };
  }
  if (/\b(test|crucible|chrome|verify|mutant|eval|bench|drill|shadow|replay)\b/.test(g)) {
    return { layer: 4, name: 'Deterministic Verification & Evals', rule: 'Prove the invariant with a planted-fault test on the real artifact (pass^k).' };
  }
  return { layer: 1, name: 'Types & Compiler (Default Floor)', rule: 'Push every rule as far down Layers 1-4 as possible; delete prose rules.' };
}

function collectArray(
  doc: Record<string, unknown>,
  key: string,
  source: string,
  terms: readonly string[],
  out: CorpusHitItem[],
): void {
  const arr = doc[key];
  if (!Array.isArray(arr)) return;
  for (const raw of arr) {
    if (typeof raw === 'string') {
      const id = raw.trim().split(/\s+/)[0] || source;
      const score = scoreText(terms, `${id} ${raw}`, raw);
      if (score > 0) out.push({ id, source, title: clip(raw, 120), summary: clip(raw, 180), mapping: key, score });
    }
    if (!isRecord(raw)) continue;
    const id = str(raw['id']) || str(raw['name']) || str(raw['vertical']) || source;
    const title = str(raw['title']) || str(raw['name']) || str(raw['vertical']) || str(raw['question']) || id;
    const cccWedge = isRecord(raw['cccWedge']) ? str(raw['cccWedge']['wedge']) : '';
    const exoMtp = isRecord(raw['exo']) ? str(raw['exo']['mtp']) : '';
    const summary = str(raw['summary']) || str(raw['claim']) || str(raw['principle']) || str(raw['directive'])
      || str(raw['corePhysics']) || cccWedge || exoMtp
      || str(raw['reason']) || str(raw['thesis']) || str(raw['doctrine']) || str(raw['question'])
      || str(raw['rule']) || str(raw['physicsFloor']) || str(raw['steal']) || str(raw['note']) || str(raw['detail']) || str(raw['trap']);
    const mapping = str(raw['bedrockMapping']) || str(raw['bedrockCheckableRule']) || str(raw['evidenceRef'])
      || str(raw['physics']) || str(raw['wedge']) || str(raw['state']) || str(raw['steal']) || str(raw['falsifier48h']) || str(raw['repo']);
    const tags = Array.isArray(raw['tags']) ? raw['tags'].filter((x): x is string => typeof x === 'string').join(' ') : '';
    const extra = `${str(raw['category'])} ${str(raw['sector'])} ${str(raw['vertical'])} ${tags}`;
    const score = scoreText(terms, `${id} ${title}`, `${summary} ${mapping} ${extra} ${strList(raw['items'])} ${str(raw['repo'])} ${str(raw['license'])} ${str(raw['fence'])} ${str(raw['note'])}`) + (topicMatch(raw['topicPairs'], terms) ? 6 : 0);
    if (score > 0) {
      out.push({ id, source, title: clip(title, 120), summary: clip(summary, 180), mapping: clip(mapping, 140), score });
    }
  }
}

const topN = (items: readonly CorpusHitItem[], n: number): CorpusHitItem[] =>
  items.toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, n);

function failedExperiments(dir: string): Omit<CorpusHitItem, 'score'>[] {
  const rows = field(readJsonOrNull(join(dir, 'SOURCES.json')), 'failedExperiments');
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (!isRecord(row)) return [];
    const id = str(row['id']), title = str(row['title']), summary = str(row['lesson']);
    if (!id.trim() || !title.trim() || !summary.trim()) return [];
    return [{ id, title, summary, source: 'SOURCES.json', mapping: str(row['source']) }];
  });
}

const WARNING_STOP = new Set(['one', 'two', 'same', 'than', 'run', 'its', 'before', 'after', 'based', 'out', 'per', 'or', 'no', 'sub', 'time']);

function warningWords(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[-_]/g, ' ')
    .replace(/\b(?:(?:typescript|ts) compiler|compiler for typescript)\b/g, 'tsc')
    .replace(/\bwall clock\b/g, 'elapsed').replace(/\b(?:mandatory|required) checks?\b/g, 'gate')
    .replace(/\bcanceled\b/g, 'cancelled').replace(/\bmain\b/g, 'trunk');
  return new Set(tokenize(normalized).filter(w => !WARNING_STOP.has(w)).map(w => w.replace(/([^s])s$/, '$1')));
}

function warningsFor(goal: string, indexed: CorpusHitItem[], experiments: readonly Omit<CorpusHitItem, 'score'>[]): CorpusHitItem[] {
  if (!experiments.length) return indexed;
  const words = warningWords(goal), ids = tokenize(goal);
  const overlap = (text: string) => [...warningWords(text)].filter(w => words.has(w));
  const hits = indexed.filter(t => ids.includes(t.id.toLowerCase()) || overlap(t.title).length >= 2);
  // Lessons describe the consequences and often mention the remedy. Only the failed approach triggers a warning.
  for (const item of experiments) {
    const count = overlap(item.title).length;
    const byId = ids.includes(item.id.toLowerCase());
    if (count < 2 && !byId && goal.toLowerCase() !== item.title.toLowerCase()) continue;
    hits.push({ ...item, score: 3 * Math.max(2, count) });
  }
  // Keep an indexed keyword search or a match corroborated by the reason, never a lone acronym or substring.
  if (hits.length) return hits;
  return indexed.filter(t => {
    const reason = overlap(t.summary);
    return reason.length >= 2 || ((words.size === 1 || reason.length > 0) && overlap(t.title).some(w => w.length > 3));
  });
}

export function compileCorpusBrief(goal: string, opts: CorpusBriefOptions = {}): CorpusBrief {
  const t0 = performance.now();
  const repoDir = opts.repoDir ?? process.cwd();
  const corpusDir = resolveCorpusDir(repoDir, opts.corpusDir);
  if (!corpusDir) {
    throw new Error('siso-corpus not found. Set SISO_CORPUS_DIR, pass --corpus <dir>, or place siso-corpus beside siso-bedrock.');
  }
  const idxRaw = readFileSync(join(corpusDir, 'corpus-index.json'), 'utf8');
  const idx = parseJson(idxRaw);
  if (!isRecord(idx) || !Array.isArray(idx['entries'])) throw new Error('Invalid corpus-index.json in siso-corpus.');
  const experiments = failedExperiments(corpusDir);
  const hash = createHash('sha256').update(idxRaw, 'utf8');
  if (experiments.length) hash.update('\0').update(JSON.stringify(experiments));
  const corpusSha = hash.digest('hex').slice(0, 12);
  const terms = tokenize(goal);
  const principles: CorpusHitItem[] = [];
  const tombstones: CorpusHitItem[] = [];
  const godQuestions: CorpusHitItem[] = [];
  const pavement: CorpusHitItem[] = [];
  for (const entry of idx['entries']) {
    if (!isRecord(entry)) continue;
    const rel = str(entry['path']);
    if (!rel) continue;
    const doc = parseJson(readFileSync(join(corpusDir, rel), 'utf8'));
    if (!isRecord(doc)) continue;
    for (const key of ['atoms', 'blocks', 'theses', 'tiers', 'candidates']) collectArray(doc, key, rel, terms, principles);
    for (const key of ['builders', 'verticals']) collectArray(doc, key, rel, terms, pavement);
    for (const key of ['tombstones', 'landmines', 'archivedDoNotBuildOn']) collectArray(doc, key, rel, terms, tombstones);
    collectArray(doc, 'questions', rel, terms, godQuestions);
  }
  // A strong match should not fill the brief with incidental hits. Warnings have their own relevance check.
  const floor = terms.length < 2 ? 0 : principles.reduce((best, p) => Math.max(best, p.score), 0) / 2;
  return {
    schema: 'siso.corpus-brief/1',
    goal,
    corpusDir,
    corpusSha,
    indexedFiles: typeof idx['fileCount'] === 'number' ? idx['fileCount'] : idx['entries'].length,
    indexedItems: typeof idx['totalItems'] === 'number' ? idx['totalItems'] : 0,
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
    laurenPyramidLayer: pickLaurenLayer(goal),
    recommendedProtocols: recommendProtocols(goal),
    principles: topN(principles.filter(p => p.score >= floor), opts.maxPrinciples ?? 6),
    tombstones: topN(warningsFor(goal, tombstones, experiments), opts.maxTombstones ?? 4),
    godQuestions: topN(godQuestions, opts.maxQuestions ?? 4),
    pavement: topN(pavement.filter(p => p.score >= floor), opts.maxPavement ?? 4),
  };
}

export function buildCorpusSlices(brief: CorpusBrief): readonly ContextSlice[] {
  const slices: ContextSlice[] = [];
  const lines = [
    // No wall-clock field here: this slice is stable prompt text, so a warm Block P must be byte-identical across runs.
    `CORPUS_SHA=${brief.corpusSha} (${brief.indexedItems} items)`,
    `LAUREN_LAYER=${brief.laurenPyramidLayer.layer} (${brief.laurenPyramidLayer.name}): ${brief.laurenPyramidLayer.rule}`,
    `PROTOCOLS=${brief.recommendedProtocols.join(', ')}`,
    ...brief.principles.map((p) => `- [${p.id}] ${p.title}: ${p.summary}`),
  ];
  slices.push({ id: 'corpus-laws', stability: 'problem', text: lines.join('\n') });
  if (brief.tombstones.length > 0) {
    slices.push({
      id: 'corpus-tombstones',
      stability: 'problem',
      text: brief.tombstones.map((t) => `DO NOT REBUILD [${t.id}] ${t.title}: ${t.summary}`).join('\n'),
    });
  }
  if (brief.godQuestions.length > 0) {
    slices.push({
      id: 'corpus-god-questions',
      stability: 'problem',
      text: brief.godQuestions.map((q) => `[${q.id}] ${q.title}`).join('\n'),
    });
  }
  return slices;
}

export function formatCorpusBrief(brief: CorpusBrief): string {
  const out = [
    `siso reason "${brief.goal}" (${brief.elapsedMs}ms | corpus@${brief.corpusSha} | ${brief.indexedItems} items)`,
    `LAUREN LAYER ${brief.laurenPyramidLayer.layer} (${brief.laurenPyramidLayer.name}): ${brief.laurenPyramidLayer.rule}`,
    `PROTOCOLS: ${brief.recommendedProtocols.join(', ')}`,
    'PRINCIPLES:',
    ...(brief.principles.length ? brief.principles.map((p) => `  [${p.id}] ${p.title} — ${p.summary}`) : ['  (none matched)']),
  ];
  if (brief.tombstones.length > 0) {
    out.push('TOMBSTONES (DEAD ENDS — DO NOT REPEAT):');
    for (const t of brief.tombstones) out.push(`  [${t.id}] ${t.title} — ${t.summary}`);
  }
  if (brief.godQuestions.length > 0) {
    out.push('GOD QUESTIONS:');
    for (const q of brief.godQuestions) out.push(`  [${q.id}] ${q.title}`);
  }
  if (brief.pavement.length > 0) {
    out.push('BUILDERS / VERTICALS:');
    for (const b of brief.pavement) out.push(`  [${b.id}] ${b.title} — ${b.summary}`);
  }
  return `${out.join('\n')}\n`;
}
