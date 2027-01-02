// Stage 2 — Second-Pass Distiller & Cross-Mapper.
// Reads every raw dossier in an intake dir, extracts claim-shaped lines/objects, and cross-maps each one against what
// the repo already knows (corpus JSON, beads ledger, ADRs, INVARIANTS.json) and against the rest of the intake.
// Output is a deterministic, content-hashed `siso.distillation-plan/1`: same bytes in, same plan bytes out.
import { parseJson } from '../../contract/contract.api.ts';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join, posix } from 'node:path';
import { extractPackets } from './schema.ts';
import { canonicalJson, estTokens, isRecord, jaccard, listFiles, normKey, parseJsonOrUndefined, round, sha256, tokenSet } from './util.ts';

export const PLAN_SCHEMA = 'siso.distillation-plan/1' as const;
export const LEDGER_FILE = 'DISTILL-LEDGER.jsonl';
export const THRESHOLDS = {
  duplicate: 0.5, related: 0.3, minTokens: 5, minWords: 3, overlapMinTokens: 8, overlapWeight: 0.8, maxDfShare: 0.04, minDfCap: 40,
} as const;

export type FileKind = 'prose' | 'structured' | 'code' | 'other';
export type Verdict = 'REINVENTS_TOMBSTONE' | 'SUPERSEDES' | 'DUPLICATE' | 'REINVENTION' | 'RELATED' | 'NOVEL';
export type PlanAction = 'DROP' | 'TOMBSTONE_OLD' | 'MERGE_EVIDENCE' | 'MERGE_INTO_FIRST' | 'REVIEW' | 'PROMOTE_CANDIDATE';

const ACTION_OF: Readonly<Record<Verdict, PlanAction>> = {
  REINVENTS_TOMBSTONE: 'DROP',
  SUPERSEDES: 'TOMBSTONE_OLD',
  DUPLICATE: 'MERGE_EVIDENCE',
  REINVENTION: 'MERGE_INTO_FIRST',
  RELATED: 'REVIEW',
  NOVEL: 'PROMOTE_CANDIDATE',
};

export interface LedgerEntry {
  readonly rawPath: string;
  readonly rawSha256: string;
  readonly distilledAtUtc: string;
  readonly promotedIds: readonly string[];
}

export interface IntakeFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly estTokens: number;
  readonly kind: FileKind;
  readonly distilled: boolean;
  readonly distilledBy: 'ledger' | 'packet' | 'none';
  readonly claims: number;
}

export interface Claim {
  readonly id: string;
  readonly file: string;
  readonly ref: string;
  readonly text: string;
  readonly tokens: ReadonlySet<string>;
  readonly key: string;
  readonly supersedeHint: boolean;
}

export interface KnownItem {
  readonly id: string;
  readonly source: string;
  readonly text: string;
  readonly tokens: ReadonlySet<string>;
  readonly key: string;
  readonly tombstone: boolean;
}

export interface KnowledgeSources {
  readonly corpusDir?: string;
  readonly beadsFile?: string;
  readonly adrDir?: string;
  readonly invariantsFile?: string;
}

const PROSE_EXT = new Set(['.md', '.markdown', '.txt', '.rst']);
const STRUCT_EXT = new Set(['.json', '.jsonl', '.ndjson', '.yaml', '.yml']);
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.sh', '.py', '.rs', '.go', '']);
const SKIP_NAMES = new Set([LEDGER_FILE, '.gitkeep', '.DS_Store']);
const TEXT_FIELDS = ['claim', 'statement', 'summary', 'coreLaw', 'problem', 'principle', 'why', 'decision', 'description'];
const SUPERSEDE = /\b(?:supersed\w*|replaces?|replaced|deprecat\w*|tombstone\w*|retire[ds]?|obsolete|kill(?:ed|s)?|do not|don't)\b/iu;
const TOMBSTONE_STATUS = /TOMBSTONE|RETIRED|DEAD|DEPRECATED|SUPERSEDED|KILLED/u;

function kindOf(path: string): FileKind {
  const ext = extname(path).toLowerCase();
  if (PROSE_EXT.has(ext)) return 'prose';
  if (STRUCT_EXT.has(ext)) return 'structured';
  if (CODE_EXT.has(ext)) return 'code';
  return 'other';
}

export function readLedger(path: string): Map<string, LedgerEntry> {
  const out = new Map<string, LedgerEntry>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = parseJson(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || typeof row['rawSha256'] !== 'string' || typeof row['rawPath'] !== 'string') continue;
    const ids = Array.isArray(row['promotedIds']) ? row['promotedIds'].filter((id): id is string => typeof id === 'string') : [];
    const prior = out.get(row['rawSha256']);
    const promotedIds = [...new Set([...(prior?.promotedIds ?? []), ...ids])].toSorted();
    const distilledAtUtc = typeof row['distilledAtUtc'] === 'string' ? row['distilledAtUtc'] : '';
    out.set(row['rawSha256'], { rawPath: row['rawPath'], rawSha256: row['rawSha256'], distilledAtUtc, promotedIds });
  }
  return out;
}

/** Plain alphabetic words (no digits / file-ish fragments): a table row of paths and numbers is not a claim. */
function wordTokens(tokens: ReadonlySet<string>): number {
  let words = 0;
  for (const token of tokens) if (/^[a-z]{4,}$/u.test(token)) words += 1;
  return words;
}

/** Similarity: Jaccard, lifted by the overlap coefficient when both sides are long enough to be specific. */
export function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const base = jaccard(a, b);
  const small = Math.min(a.size, b.size);
  if (small < THRESHOLDS.overlapMinTokens) return base;
  let shared = 0;
  for (const token of a.size <= b.size ? a : b) if ((a.size <= b.size ? b : a).has(token)) shared += 1;
  return Math.max(base, (shared / small) * THRESHOLDS.overlapWeight);
}

function stripMd(line: string): string {
  return line.replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, '$1').replaceAll(/[*_`]/gu, '').replaceAll(/\s+/gu, ' ').trim();
}

function makeClaim(file: string, ref: string, rawText: string): Claim | undefined {
  const text = rawText.length > 400 ? `${rawText.slice(0, 399)}…` : rawText;
  const tokens = tokenSet(text);
  if (tokens.size < THRESHOLDS.minTokens || wordTokens(tokens) < THRESHOLDS.minWords) return undefined;
  return { id: sha256(`${file}\n${ref}\n${text}`).slice(0, 16), file, ref, text, tokens, key: normKey(text), supersedeHint: SUPERSEDE.test(text) };
}

function claimsFromMarkdown(file: string, content: string): Claim[] {
  const out: Claim[] = [];
  let inFence = false;
  for (const [index, line] of content.split('\n').entries()) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{2,4}\s+(.+)$/u.exec(line);
    const bullet = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/u.exec(line);
    const isRow = /^\s*\|.*\|\s*$/u.test(line) && !/^\s*\|[\s|:-]+\|\s*$/u.test(line);
    const body = heading?.[1] ?? bullet?.[1] ?? (isRow ? line.split('|').join(' ') : undefined);
    if (body === undefined) continue;
    const claim = makeClaim(file, `L${index + 1}`, stripMd(body));
    if (claim) out.push(claim);
  }
  return out;
}

function objectText(obj: Record<string, unknown>): string | undefined {
  const title = typeof obj['title'] === 'string' ? obj['title'] : undefined;
  const field = TEXT_FIELDS.find((key) => typeof obj[key] === 'string');
  const body = field === undefined ? undefined : obj[field];
  const parts = [title, typeof body === 'string' ? body : undefined].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(' — ');
}

/** Depth-first walk yielding every object that carries claim-shaped text, with a JSON-pointer ref. */
function walkJson(value: unknown, pointer: string, visit: (obj: Record<string, unknown>, pointer: string, inTombstones: boolean) => void, tomb = false): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) walkJson(item, `${pointer}/${index}`, visit, tomb);
    return;
  }
  if (!isRecord(value)) return;
  visit(value, pointer, tomb);
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'object' && child !== null) walkJson(child, `${pointer}/${key}`, visit, tomb || /tombstone|retired/iu.test(key));
  }
}

function parseJsonDocs(path: string, content: string): unknown[] {
  if (path.endsWith('.jsonl') || path.endsWith('.ndjson')) {
    const docs: unknown[] = [];
    for (const line of content.split('\n')) {
      if (line.trim() === '') continue;
      // a malformed ledger line carries no claim
      const doc = parseJsonOrUndefined(line);
      if (doc !== undefined) docs.push(doc);
    }
    return docs;
  }
  try {
    return [parseJson(content)];
  } catch {
    return [];
  }
}

function claimsFromJson(file: string, content: string): Claim[] {
  const out: Claim[] = [];
  for (const [docIndex, doc] of parseJsonDocs(file, content).entries()) {
    walkJson(doc, `#${docIndex}`, (obj, pointer) => {
      const text = objectText(obj);
      const claim = text === undefined ? undefined : makeClaim(file, pointer, text);
      if (claim) out.push(claim);
    });
  }
  return out;
}

export function extractClaims(file: string, content: string): Claim[] {
  const kind = kindOf(file);
  if (kind === 'prose') return claimsFromMarkdown(file, content);
  if (kind === 'structured') return claimsFromJson(file, content);
  return [];
}

export interface ScanResult {
  readonly files: readonly IntakeFile[];
  readonly claims: readonly Claim[];
  readonly beads: { readonly open: number; readonly closed: number };
  readonly verifiedPromotions: number;
  readonly packetsFound: number;
}

/** Walk an intake dir: hash, size, classify, ledger-check and claim-extract every raw file. */
export function scanIntake(intakeDir: string, ledgerPath: string = join(intakeDir, LEDGER_FILE)): ScanResult {
  const ledger = readLedger(ledgerPath);
  const files: IntakeFile[] = [];
  const claims: Claim[] = [];
  const promoted = new Set<string>();
  let open = 0;
  let closed = 0;
  let packetsFound = 0;
  for (const rel of listFiles(intakeDir)) {
    if (SKIP_NAMES.has(basename(rel))) continue;
    const buf = readFileSync(join(intakeDir, rel));
    const content = buf.toString('utf8');
    if (rel.startsWith('.beads/') || rel.includes('/.beads/')) {
      for (const doc of parseJsonDocs(rel, content)) {
        if (!isRecord(doc)) continue;
        if (doc['status'] === 'closed') closed += 1;
        else open += 1;
      }
      continue;
    }
    const hash = sha256(buf);
    const kind = kindOf(rel);
    const fileClaims = extractClaims(rel, content);
    claims.push(...fileClaims);
    const entry = ledger.get(hash);
    const packets = kind === 'code' ? 0 : extractPackets(content).packets.length;
    packetsFound += packets;
    for (const id of entry?.promotedIds ?? []) promoted.add(id);
    const distilledBy = entry ? 'ledger' : packets > 0 ? 'packet' : 'none';
    files.push({
      path: rel, sha256: hash, bytes: buf.length, estTokens: estTokens(buf.length), kind,
      distilled: distilledBy !== 'none' || kind === 'code', distilledBy, claims: fileClaims.length,
    });
  }
  return { files, claims, beads: { open, closed }, verifiedPromotions: promoted.size, packetsFound };
}

function knownFromJsonFile(source: string, content: string, fileTomb: boolean, fileName: string = source): KnownItem[] {
  const out: KnownItem[] = [];
  for (const [docIndex, doc] of parseJsonDocs(fileName, content).entries()) {
    walkJson(doc, `#${docIndex}`, (obj, pointer, inTomb) => {
      const text = objectText(obj);
      if (text === undefined) return;
      const tokens = tokenSet(text);
      if (tokens.size < THRESHOLDS.minTokens) return;
      const id = typeof obj['id'] === 'string' ? obj['id'] : `${source}${pointer}`;
      const status = typeof obj['status'] === 'string' ? obj['status'].toUpperCase() : '';
      const tombstone = fileTomb || inTomb || TOMBSTONE_STATUS.test(status);
      out.push({ id, source, text, tokens, key: normKey(text), tombstone });
      const title = typeof obj['title'] === 'string' ? obj['title'] : '';
      const titleTokens = tokenSet(title);
      if (title !== text && titleTokens.size >= THRESHOLDS.minTokens) out.push({ id, source, text: title, tokens: titleTokens, key: normKey(title),
        tombstone });
    });
  }
  return out;
}

function knownFromAdr(source: string, content: string): KnownItem[] {
  const id = /ADR-\d+/u.exec(source)?.[0] ?? source;
  return claimsFromMarkdown(source, content).map((claim) => ({
    id: `${id}#${claim.ref}`, source, text: claim.text, tokens: claim.tokens, key: claim.key, tombstone: /superseded/iu.test(content.slice(0, 300)),
  }));
}

/** Everything the repo already knows, as comparable items. Missing sources are simply absent. */
export function loadKnowledge(src: KnowledgeSources): { readonly items: KnownItem[]; readonly counts: Record<string, number> } {
  const items: KnownItem[] = [];
  const counts: Record<string, number> = { corpus: 0, beads: 0, adr: 0, invariants: 0 };
  const add = (bucket: string, rows: KnownItem[]): void => {
    items.push(...rows);
    counts[bucket] = (counts[bucket] ?? 0) + new Set(rows.map((row) => `${row.source}\n${row.id}`)).size;
  };
  if (src.corpusDir !== undefined) {
    for (const rel of listFiles(src.corpusDir)) {
      if (!rel.endsWith('.json') || rel === 'corpus-index.json') continue;
      add('corpus', knownFromJsonFile(`corpus:${rel}`, readFileSync(join(src.corpusDir, rel), 'utf8'), /RETIRED|TOMBSTONE/u.test(rel)));
    }
  }
  if (src.beadsFile !== undefined && existsSync(src.beadsFile)) {
    add('beads', knownFromJsonFile('beads', readFileSync(src.beadsFile, 'utf8'), false, src.beadsFile));
  }
  if (src.adrDir !== undefined) {
    for (const rel of listFiles(src.adrDir)) {
      if (rel.endsWith('.md')) add('adr', knownFromAdr(`adr:${rel}`, readFileSync(join(src.adrDir, rel), 'utf8')));
    }
  }
  if (src.invariantsFile !== undefined && existsSync(src.invariantsFile)) {
    add('invariants', knownFromJsonFile('invariants', readFileSync(src.invariantsFile, 'utf8'), false, src.invariantsFile));
  }
  return { items, counts };
}

/** Inverted token index with a document-frequency cap so boilerplate words never drive candidate generation. */
class TokenIndex<T extends { readonly tokens: ReadonlySet<string>; readonly key: string }> {
  private readonly postings = new Map<string, number[]>();
  private readonly byKey = new Map<string, number>();
  readonly rows: T[] = [];

  add(row: T): void {
    const index = this.rows.length;
    this.rows.push(row);
    if (!this.byKey.has(row.key)) this.byKey.set(row.key, index);
    for (const token of row.tokens) {
      const list = this.postings.get(token);
      if (list) list.push(index);
      else this.postings.set(token, [index]);
    }
  }

  best(probe: { readonly tokens: ReadonlySet<string>; readonly key: string }, accept: (row: T) => boolean): { row: T; score: number } | undefined {
    const exact = this.byKey.get(probe.key);
    const exactRow = exact === undefined ? undefined : this.rows[exact];
    if (exactRow && accept(exactRow)) return { row: exactRow, score: 1 };
    const cap = Math.max(THRESHOLDS.minDfCap, Math.floor(this.rows.length * THRESHOLDS.maxDfShare));
    const shared = new Map<number, number>();
    for (const token of probe.tokens) {
      const list = this.postings.get(token);
      if (!list || list.length > cap) continue;
      for (const index of list) shared.set(index, (shared.get(index) ?? 0) + 1);
    }
    let winner: { row: T; score: number } | undefined;
    for (const [index, count] of shared) {
      if (count < 2) continue;
      const row = this.rows[index];
      if (row === undefined || !accept(row)) continue;
      const score = similarity(probe.tokens, row.tokens);
      if (!winner || score > winner.score) winner = { row, score };
    }
    return winner;
  }
}

export interface PlanRow {
  readonly claimId: string;
  readonly file: string;
  readonly ref: string;
  readonly verdict: Verdict;
  readonly action: PlanAction;
  readonly matchId?: string;
  readonly matchSource?: string;
  readonly score: number;
  readonly text?: string;
}

export interface Metrics {
  readonly files: number;
  readonly rawFiles: number;
  readonly codeFiles: number;
  readonly totalBytes: number;
  readonly rawBytes: number;
  readonly proseBytes: number;
  readonly estInputTokens: number;
  readonly undistilledRawFiles: number;
  readonly undistilledRawBytes: number;
  readonly strandedRawRatio: number;
  readonly strandedProseRatio: number;
  readonly claims: number;
  readonly verdicts: Readonly<Record<Verdict, number>>;
  readonly redundancyRatio: number;
  readonly verifiedPromotions: number;
  readonly tyr: number;
  readonly packetsFound: number;
  readonly beadsOpen: number;
  readonly beadsClosed: number;
}

export interface BucketRow {
  readonly bucket: string;
  readonly files: number;
  readonly bytes: number;
  readonly strandedTokens: number;
  readonly claims: number;
  readonly redundantClaims: number;
  readonly redundantTokensEst: number;
}

export interface DistillationPlan {
  readonly schema: typeof PLAN_SCHEMA;
  readonly intakeSha256: string;
  readonly knowledge: Readonly<Record<string, number>>;
  readonly thresholds: typeof THRESHOLDS;
  readonly metrics: Metrics;
  readonly buckets: readonly BucketRow[];
  readonly files: readonly IntakeFile[];
  readonly rows: readonly PlanRow[];
  readonly planSha256: string;
}

export interface DistillOptions extends KnowledgeSources {
  readonly ledgerPath?: string;
  /** Replace intake paths with `<dir>/<sha8><ext>` and drop claim text, so the plan can leave the machine. */
  readonly redact?: boolean;
  /** Bucket depth for the leak table (path segments). */
  readonly bucketDepth?: number;
}

function redactPath(path: string, hash: string): string {
  const dir = posix.dirname(path);
  return `${dir === '.' ? '' : `${dir}/`}${hash.slice(0, 8)}${extname(path)}`;
}

function bucketOf(path: string, depth: number): string {
  const parts = path.split('/');
  return parts.length <= 1 ? '.' : parts.slice(0, Math.min(depth, parts.length - 1)).join('/');
}

function classify(claim: Claim, known: TokenIndex<KnownItem>, seen: TokenIndex<Claim>): Omit<PlanRow, 'file' | 'text'> {
  const base = { claimId: claim.id, ref: claim.ref };
  const hit = known.best(claim, () => true);
  if (hit && hit.score >= THRESHOLDS.related) {
    const match = { matchId: hit.row.id, matchSource: hit.row.source, score: round(hit.score, 3) };
    if (hit.row.tombstone) return { ...base, verdict: 'REINVENTS_TOMBSTONE', action: 'DROP', ...match };
    if (hit.score >= THRESHOLDS.duplicate) return { ...base, verdict: 'DUPLICATE', action: 'MERGE_EVIDENCE', ...match };
    if (claim.supersedeHint) return { ...base, verdict: 'SUPERSEDES', action: 'TOMBSTONE_OLD', ...match };
  }
  const twin = seen.best(claim, (row) => row.file !== claim.file);
  if (twin && twin.score >= THRESHOLDS.duplicate) {
    return { ...base, verdict: 'REINVENTION', action: 'MERGE_INTO_FIRST', matchId: twin.row.id, matchSource: twin.row.file, score: round(twin.score, 3) };
  }
  if (hit && hit.score >= THRESHOLDS.related) {
    return { ...base, verdict: 'RELATED', action: ACTION_OF.RELATED, matchId: hit.row.id, matchSource: hit.row.source, score: round(hit.score, 3) };
  }
  return { ...base, verdict: 'NOVEL', action: ACTION_OF.NOVEL, score: round(Math.max(hit?.score ?? 0, twin?.score ?? 0), 3) };
}

/** Stage 2 entry point. Pure function of (intake bytes, knowledge bytes, options): idempotent and content-hashed. */
export function distill(intakeDir: string, options: DistillOptions = {}): DistillationPlan {
  const scan = scanIntake(intakeDir, options.ledgerPath ?? join(intakeDir, LEDGER_FILE));
  const knowledge = loadKnowledge(options);
  const known = new TokenIndex<KnownItem>();
  for (const item of knowledge.items) known.add(item);
  const seen = new TokenIndex<Claim>();
  const shaOf = new Map(scan.files.map((file) => [file.path, file.sha256]));
  const pathOut = (path: string): string => (options.redact === true ? redactPath(path, shaOf.get(path) ?? sha256(path)) : path);
  const rows: PlanRow[] = [];
  const verdicts: Record<Verdict, number> = { REINVENTS_TOMBSTONE: 0, SUPERSEDES: 0, DUPLICATE: 0, REINVENTION: 0, RELATED: 0, NOVEL: 0 };
  const redundantByFile = new Map<string, number>();
  for (const claim of scan.claims) {
    const result = classify(claim, known, seen);
    seen.add(claim);
    verdicts[result.verdict] += 1;
    if (result.verdict !== 'NOVEL' && result.verdict !== 'RELATED') redundantByFile.set(claim.file, (redundantByFile.get(claim.file) ?? 0) + 1);
    const matchSource = result.verdict === 'REINVENTION' && result.matchSource !== undefined ? pathOut(result.matchSource) : result.matchSource;
    const matchId = result.matchId === undefined || options.redact !== true ? result.matchId : `id:${sha256(result.matchId).slice(0, 12)}`;
    const row: PlanRow = {
      ...result, file: pathOut(claim.file), ...(matchSource === undefined ? {} : { matchSource }), ...(matchId === undefined ? {} : { matchId }),
    };
    rows.push(options.redact === true ? row : { ...row, text: claim.text.slice(0, 160) });
  }
  const raw = scan.files.filter((file) => file.kind !== 'code');
  const rawBytes = raw.reduce((sum, file) => sum + file.bytes, 0);
  const prose = raw.filter((file) => file.kind === 'prose');
  const proseBytes = prose.reduce((sum, file) => sum + file.bytes, 0);
  const undistilled = raw.filter((file) => !file.distilled);
  const undistilledRawBytes = undistilled.reduce((sum, file) => sum + file.bytes, 0);
  const strandedProse = prose.filter((file) => !file.distilled).reduce((sum, file) => sum + file.bytes, 0);
  const estInputTokens = estTokens(rawBytes);
  const redundant = verdicts.DUPLICATE + verdicts.REINVENTION + verdicts.REINVENTS_TOMBSTONE + verdicts.SUPERSEDES;
  const metrics: Metrics = {
    files: scan.files.length,
    rawFiles: raw.length,
    codeFiles: scan.files.length - raw.length,
    totalBytes: scan.files.reduce((sum, file) => sum + file.bytes, 0),
    rawBytes,
    proseBytes,
    estInputTokens,
    undistilledRawFiles: undistilled.length,
    undistilledRawBytes,
    strandedRawRatio: rawBytes === 0 ? 0 : round(undistilledRawBytes / rawBytes),
    strandedProseRatio: proseBytes === 0 ? 0 : round(strandedProse / proseBytes),
    claims: scan.claims.length,
    verdicts,
    redundancyRatio: scan.claims.length === 0 ? 0 : round(redundant / scan.claims.length),
    verifiedPromotions: scan.verifiedPromotions,
    tyr: estInputTokens === 0 ? 0 : round(scan.verifiedPromotions / (estInputTokens / 1000), 6),
    packetsFound: scan.packetsFound,
    beadsOpen: scan.beads.open,
    beadsClosed: scan.beads.closed,
  };
  const depth = options.bucketDepth ?? 3;
  const buckets = new Map<string, { files: number; bytes: number; stranded: number; claims: number; redundant: number; redundantTokens: number }>();
  for (const file of raw) {
    const key = bucketOf(file.path, depth);
    const acc = buckets.get(key) ?? { files: 0, bytes: 0, stranded: 0, claims: 0, redundant: 0, redundantTokens: 0 };
    const red = redundantByFile.get(file.path) ?? 0;
    acc.files += 1;
    acc.bytes += file.bytes;
    acc.stranded += file.distilled ? 0 : file.estTokens;
    acc.claims += file.claims;
    acc.redundant += red;
    acc.redundantTokens += file.claims === 0 ? 0 : Math.round((file.estTokens * red) / file.claims);
    buckets.set(key, acc);
  }
  const bucketRows: BucketRow[] = [...buckets.entries()]
    .map(([bucket, acc]) => ({
      bucket, files: acc.files, bytes: acc.bytes, strandedTokens: acc.stranded, claims: acc.claims, redundantClaims: acc.redundant,
        redundantTokensEst: acc.redundantTokens,
    }))
    .toSorted((a, b) => b.strandedTokens - a.strandedTokens || a.bucket.localeCompare(b.bucket));
  const files = scan.files.map((file) => ({ ...file, path: pathOut(file.path) }));
  const intakeSha256 = sha256(scan.files.map((file) => `${file.sha256}  ${file.path}`).join('\n'));
  const body = { schema: PLAN_SCHEMA, intakeSha256, knowledge: knowledge.counts, thresholds: THRESHOLDS, metrics, buckets: bucketRows, files, rows };
  return { ...body, planSha256: sha256(canonicalJson(body)) };
}
