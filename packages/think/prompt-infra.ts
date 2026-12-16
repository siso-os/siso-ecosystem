// Prompting Infrastructure: PromptIR + S->P->V cache compiler, Tier-0 dispatch guard, Tier-1 sanity-gate IR, claim verifier.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
export type ArchetypeId = 'scout' | 'architect' | 'builder' | 'hostile-auditor' | 'verifier' | 'sanity-gate' | 'distiller';
export type ModelFamily = 'anthropic' | 'openai' | 'google';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface DonePredicate { readonly cmd: string; readonly expectExit: 0 }
export interface ContextSlice { readonly id: string; readonly stability: 'stable' | 'problem' | 'volatile'; readonly text: string }
export interface PromptIR {
  readonly schema: 'siso.prompt-ir/1'; readonly archetype: ArchetypeId; readonly problemIds: readonly string[];
  readonly goal: string; readonly done: DonePredicate; readonly walls: readonly string[];
  readonly humanGate?: 'physical' | 'money' | 'message-as-person';
  readonly scope: {
    readonly repo: string; readonly host: string; readonly sha: string;
    readonly ownedGlobs: readonly string[]; readonly maxFiles: number; readonly oneWayDoor?: boolean;
  };
  readonly requiredProtocols: readonly string[]; readonly outputSchemaRef: string;
  readonly model: { readonly family: ModelFamily; readonly id: string; readonly effort: Effort };
  readonly budget: { readonly tokensIn: number; readonly tokensOut: number; readonly wallMs: number; readonly usdMills: number | null };
  readonly slices: readonly ContextSlice[];
}
export interface CompiledPrompt {
  readonly promptIrHash: string; readonly prefixHash: string; readonly estimatedTokens: number;
  readonly markdown: string; readonly findings: readonly { readonly code: string; readonly message: string }[];
}
export interface HostManifest {
  readonly host: string; readonly collectedAt: string; readonly memAvailMiB: number;
  readonly bins: readonly string[]; readonly repos: Readonly<Record<string, { readonly headSha: string }>>;
}
export interface TombstoneEntry { readonly key: string; readonly approach: string; readonly why: string }
export interface GuardFacts {
  readonly nowIso: string; readonly manifest: HostManifest | null; readonly tombstones: readonly TombstoneEntry[];
  readonly reopenEvidence?: boolean; readonly activeScopeGlobs: readonly string[]; readonly priorAcceptedHashes: ReadonlySet<string>;
  readonly seatForbiddenPairs: readonly { readonly seat: string; readonly modelPattern: string }[];
  readonly seat: string; readonly requiredBins: readonly string[];
}
export interface GuardDecision {
  readonly exit: 0 | 1 | 2; readonly verdict: 'GO' | 'REFUSE' | 'UNMEASURABLE';
  readonly codes: readonly { readonly code: string; readonly message: string }[];
  readonly tier1Required: boolean; readonly tier1Ir?: PromptIR;
}
export type Claim =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'commit'; readonly sha: string }
  | { readonly kind: 'receipt'; readonly path: string };
export interface AgentReport { readonly claims: readonly Claim[]; readonly selfScore?: number }
type ClaimProvenance = { readonly schema: 'siso.guard-claims/1'; readonly claimsSha256: string; readonly repoHeadSha: string | null };
type ClaimCounts = { readonly verifiedCommits: number; readonly verifiedReceipts: number };
export interface ClaimVerificationResult extends ClaimProvenance, ClaimCounts {
  readonly ok: boolean; readonly selfScoreStripped: boolean; readonly total: number; readonly verified: number;
  readonly failures: readonly { readonly kind: string; readonly target: string; readonly reason: string }[];
}
export interface RepoGuardFinding { readonly code: string; readonly file: string; readonly message: string }
const ARCHETYPE_CHARTER: Readonly<Record<ArchetypeId, { readonly maxFiles: number; readonly charter: string }>> = {
  scout: { maxFiles: 0, charter: 'Read-only evidence gatherer. Answer one bounded question with graded refs only.' },
  architect: { maxFiles: 0, charter: 'One-way-door design architect. Emit validated reasoning protocols; zero ungraded multipliers.' },
  builder: { maxFiles: 12, charter: 'Scoped leaf builder (<=12 files, one deliverable). Pass done.cmd before finishing.' },
  'hostile-auditor': { maxFiles: 0, charter: 'Adversarial blind auditor (provider family != author). Break claims with planted faults.' },
  verifier: { maxFiles: 0, charter: 'Deterministic claim verifier. Re-check files, commits, tests, receipts; strip self-scores.' },
  'sanity-gate': { maxFiles: 0, charter: 'Cheap pre-flight waste gate. Answer 5 binary checks quoting exact prompt lines.' },
  distiller: { maxFiles: 0, charter: 'Zero-evaporation distiller. Convert outcomes into tombstones, evidence atoms, or ideas.' },
};
const STALL_RE = /\b(ask before|check with me|confirm before proceeding|let me know if|wait for approval)\b/i;
const HYPE_RE = /\b(1,?000x|10x better|revolutionary|game[- ]changing|world[- ]class|blazing|supercharg\w*|unleash|seamless|magic(al)?)\b/i;
const ROLEPLAY_RE = /\b(you are a (world-class|10x|genius|legendary))\b/i;
const VOLATILE_TOKEN_RE = /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}|\brun[-_]?id[:=]\s*[a-f0-9]{8,}/i;
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  const rec = v as Readonly<Record<string, unknown>>;
  return '{' + Object.keys(v).toSorted().map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',') + '}';
}
export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}
export function estimateTokens(text: string): number {
  return Math.ceil((Buffer.byteLength(text, 'utf8') / 4) * 1.3);
}
export function compilePrompt(ir: PromptIR): CompiledPrompt {
  const findings: Array<{ code: string; message: string }> = [];
  const meta = ARCHETYPE_CHARTER[ir.archetype];
  const stableSlices = ir.slices.filter((s) => s.stability === 'stable').toSorted((a, b) => a.id.localeCompare(b.id));
  const problemSlices = ir.slices.filter((s) => s.stability === 'problem').toSorted((a, b) => a.id.localeCompare(b.id));
  const volatileSlices = ir.slices.filter((s) => s.stability === 'volatile').toSorted((a, b) => a.id.localeCompare(b.id));
  // Block S: immutable across runs of this archetype (cache breakpoint 1)
  const blockS = [
    '<!-- BLOCK:S STABLE_PREFIX -->',
    `ARCHETYPE: ${ir.archetype} — ${meta.charter}`,
    `WALLS: ${[...ir.walls].toSorted().join(' | ')}`,
    `REQUIRED_PROTOCOLS: ${[...ir.requiredProtocols].toSorted().join(', ') || 'none'}`,
    `OUTPUT_SCHEMA: ${ir.outputSchemaRef}`,
    ...stableSlices.map((s) => `[SLICE:${s.id}]\n${s.text}`),
    '<!-- CACHE_BREAKPOINT:1 -->',
  ].join('\n');
  // Block P: stable across runs on the same problemIds (cache breakpoint 2)
  const blockP = [
    '<!-- BLOCK:P PROBLEM_CONTEXT -->',
    `PROBLEM_IDS: ${[...ir.problemIds].toSorted().join(', ') || 'none'}`,
    ...problemSlices.map((s) => `[SLICE:${s.id}]\n${s.text}`),
    '<!-- CACHE_BREAKPOINT:2 -->',
  ].join('\n');
  // Block V: volatile task details ALWAYS last
  const blockV = [
    '<!-- BLOCK:V VOLATILE_TASK -->',
    `GOAL: ${ir.goal}`,
    `SCOPE: host=${ir.scope.host} repo=${ir.scope.repo} sha=${ir.scope.sha} maxFiles=${ir.scope.maxFiles} globs=${ir.scope.ownedGlobs.join(',')}`,
    `DONE_CMD: ${ir.done.cmd} (expect exit ${ir.done.expectExit})`,
    ...volatileSlices.map((s) => `[SLICE:${s.id}]\n${s.text}`),
  ].join('\n');
  const prefixText = `${blockS}\n${blockP}`;
  const markdown = `${prefixText}\n${blockV}\n`;
  const estimatedTokens = estimateTokens(markdown);
  // Hygiene & cache-prefix laws
  if (VOLATILE_TOKEN_RE.test(blockS)) {
    findings.push({ code: 'CACHE_ORDER_VIOLATION', message: 'Volatile timestamp or run-id found inside Block S (breaks 20x Opus cache prefix).' });
  }
  if (!ir.humanGate && STALL_RE.test(markdown)) {
    findings.push({ code: 'STALL_PHRASE', message: 'Prompt contains stall/permission-asking phrase without an authorized humanGate.' });
  }
  if (HYPE_RE.test(markdown)) {
    findings.push({ code: 'HYPE', message: 'Prompt contains banned hype wording (use graded numbers instead).' });
  }
  if (ROLEPLAY_RE.test(markdown)) {
    findings.push({ code: 'ROLEPLAY', message: 'Roleplay theater phrase detected; specify invariants and floors instead.' });
  }
  if (!ir.done?.cmd || !ir.done.cmd.trim()) {
    findings.push({ code: 'NO_DONE', message: 'Missing runnable done.cmd predicate.' });
  }
  if (!ir.outputSchemaRef?.trim()) {
    findings.push({ code: 'NO_OUTPUT_SCHEMA', message: 'Missing outputSchemaRef.' });
  }
  if (ir.archetype === 'builder' && /\b(and also|and then|plus also)\b/i.test(ir.goal)) {
    findings.push({ code: 'MULTI_DELIVERABLE', message: 'Builder goal combines multiple deliverables; split into leaf tasks.' });
  }
  if (ir.scope.maxFiles > meta.maxFiles) {
    findings.push({ code: 'MAX_FILES_EXCEEDED', message: `scope.maxFiles (${ir.scope.maxFiles}) exceeds archetype cap (${meta.maxFiles}).` });
  }
  const maxPromptTokens = Math.floor(ir.budget.tokensIn * 0.6);
  if (estimatedTokens > maxPromptTokens) {
    findings.push({ code: 'OVER_CAP', message: `Compiled prompt (${estimatedTokens} tok) exceeds 60% of tokensIn budget (${maxPromptTokens} tok).` });
  }
  return {
    promptIrHash: sha256Hex(canonicalJson(ir)),
    prefixHash: sha256Hex(prefixText),
    estimatedTokens,
    markdown,
    findings,
  };
}
function jaccardTerms(a: string, b: string, cover = false): number {
  const tok = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  return inter / (cover ? sb.size : sa.size + sb.size - inter);
}
/** Pure Tier-0 dispatch guard (<5ms). Fails closed before a single LLM token is spent. */
export function evaluateDispatchGuard(ir: PromptIR, compiled: CompiledPrompt, facts: GuardFacts): GuardDecision {
  const codes: Array<{ code: string; message: string }> = [];
  let unmeasurable = false;
  if (!ir.scope.repo || (ir.archetype === 'builder' && ir.scope.ownedGlobs.length === 0)) {
    codes.push({ code: 'BLIND_DISPATCH_NO_SCOPE', message: 'Empty scope.repo or builder ownedGlobs.' });
  }
  if (!facts.manifest) {
    codes.push({ code: 'MANIFEST_MISSING', message: `No host manifest for "${ir.scope.host}".` });
    unmeasurable = true;
  } else {
    const ageMs = Date.parse(facts.nowIso) - Date.parse(facts.manifest.collectedAt);
    if (!Number.isFinite(ageMs) || ageMs > 15 * 60 * 1000) {
      codes.push({ code: 'MANIFEST_STALE', message: `Host manifest is older than 15 minutes (${facts.manifest.collectedAt}).` });
      unmeasurable = true;
    }
    const repoRec = facts.manifest.repos[ir.scope.repo];
    if (!repoRec) {
      codes.push({ code: 'TARGET_REPO_MISSING', message: `Repo "${ir.scope.repo}" not synced on host "${ir.scope.host}".` });
    } else if (ir.scope.sha && repoRec.headSha !== ir.scope.sha) {
      codes.push({ code: 'TARGET_SHA_MISMATCH', message: `Host "${ir.scope.host}" has ${repoRec.headSha}, expected ${ir.scope.sha}.` });
    }
    const hostBins = new Set(facts.manifest.bins);
    for (const bin of facts.requiredBins) {
      if (!hostBins.has(bin)) codes.push({ code: 'REQUIRED_BIN_MISSING', message: `Required binary "${bin}" missing on ${ir.scope.host}.` });
    }
    if (/\b(pg|postgres|chrome|chromium|playwright|test:cold)\b/i.test(ir.done.cmd) && facts.manifest.memAvailMiB < 6144) {
      codes.push({ code: 'RAM_HEAVY_IN_LEAF', message: `Heavy check requested on host with only ${facts.manifest.memAvailMiB} MiB available.` });
    }
  }
  if (ir.archetype === 'builder' && ir.scope.ownedGlobs.some((g) => g.includes('_data/scratch/'))) {
    codes.push({ code: 'SCRATCH_DOUBLE_WORK', message: 'Builder scope targets _data/scratch/ (causes 3x scratch->port->polish tax).' });
  }
  for (const g of ir.scope.ownedGlobs) {
    if (facts.activeScopeGlobs.includes(g)) {
      codes.push({ code: 'OVERLAPPING_SCOPE', message: `Glob "${g}" is already leased by an active worker.` });
    }
  }
  if (!facts.reopenEvidence) {
    for (const t of facts.tombstones) {
      const sim = jaccardTerms(ir.goal, `${t.key} ${t.approach}`);
      if (sim >= 0.3 || jaccardTerms(ir.goal, t.key, true) === 1) {
        codes.push({ code: 'TOMBSTONED_APPROACH', message: `Goal overlaps tombstoned dead end "${t.key}" (${t.why}); supply reopenEvidence to override.` });
      }
    }
  }
  if (facts.priorAcceptedHashes.has(compiled.promptIrHash)) {
    codes.push({ code: 'DUPLICATE_RUN', message: `promptIrHash ${compiled.promptIrHash.slice(0, 12)} already accepted.` });
  }
  for (const pair of facts.seatForbiddenPairs) {
    if (facts.seat === pair.seat && new RegExp(pair.modelPattern, 'i').test(ir.model.id)) {
      codes.push({ code: 'SEAT_POLICY', message: `Model "${ir.model.id}" forbidden on seat "${facts.seat}".` });
    }
  }
  if (ir.archetype === 'builder' && !ir.scope.oneWayDoor && (ir.model.effort === 'high' || ir.model.effort === 'xhigh' || ir.model.effort === 'max')) {
    codes.push({ code: 'BUDGET_INSANE', message: `Builder effort "${ir.model.effort}" disallowed on two-way-door task.` });
  }
  const tier1Required =
    /opus|fable/i.test(ir.model.id) || (ir.budget.usdMills !== null && ir.budget.usdMills >= 500);
  const tier1Ir: PromptIR | undefined = tier1Required
    ? {
        schema: 'siso.prompt-ir/1',
        archetype: 'sanity-gate',
        problemIds: ir.problemIds,
        goal: `Verify 5 binary sanity gates on compiled prompt ${compiled.promptIrHash.slice(0, 12)} before expensive dispatch.`,
        done: { cmd: 'echo verdict-json-valid', expectExit: 0 },
        walls: ['quote exact lines', 'binary go/refuse only'],
        scope: { repo: ir.scope.repo, host: ir.scope.host, sha: ir.scope.sha, ownedGlobs: [], maxFiles: 0 },
        requiredProtocols: [],
        outputSchemaRef: 'siso.sanity-gate-verdict/1',
        model: { family: 'anthropic', id: 'claude-haiku-5-5', effort: 'low' },
        budget: { tokensIn: 24000, tokensOut: 1000, wallMs: 15000, usdMills: 5 },
        slices: [{ id: 'candidate-prompt', stability: 'volatile', text: compiled.markdown }],
      }
    : undefined;
  if (codes.length > 0) {
    const onlyUnmeasurable = unmeasurable && codes.every((c) => c.code === 'MANIFEST_MISSING' || c.code === 'MANIFEST_STALE');
    return {
      exit: onlyUnmeasurable ? 2 : 1,
      verdict: onlyUnmeasurable ? 'UNMEASURABLE' : 'REFUSE',
      codes,
      tier1Required,
      ...(tier1Ir ? { tier1Ir } : {}),
    };
  }
  return { exit: 0, verdict: 'GO', codes: [], tier1Required, ...(tier1Ir ? { tier1Ir } : {}) };
}
/** Post-run claim verifier: checks real files & commits on disk and forbids/strips self-scores. */
export function verifyAgentClaims(repoRoot: string, report: AgentReport): ClaimVerificationResult {
  const selfScoreStripped = typeof report.selfScore === 'number';
  const failures: Array<{ kind: string; target: string; reason: string }> = [];
  let verified = 0, verifiedCommits = 0, verifiedReceipts = 0;
  if (report.claims.length === 0) failures.push({ kind: 'report', target: 'claims', reason: 'At least one claim is required.' });
  for (const c of report.claims) {
    if (c.kind === 'file' || c.kind === 'receipt') {
      const abs = resolve(repoRoot, c.path), rel = relative(repoRoot, abs);
      if (!rel || isAbsolute(c.path) || rel.startsWith('..') || isAbsolute(rel)) {
        failures.push({ kind: c.kind, target: c.path, reason: 'Path must be relative inside repoRoot.' });
      } else if (existsSync(abs) && statSync(abs).isFile()) { verified += 1; if (c.kind === 'receipt') verifiedReceipts += 1; }
      else failures.push({ kind: c.kind, target: c.path, reason: 'Path does not exist on disk.' });
    } else if (!/^[0-9a-f]{7,40}$/i.test(c.sha)) {
      failures.push({ kind: 'commit', target: c.sha, reason: 'Commit must be a 7-40 char hex SHA.' });
    } else {
      try { execFileSync('git', ['-C', repoRoot, 'cat-file', '-e', `${c.sha}^{commit}`], { stdio: 'ignore' }); verified += 1; verifiedCommits += 1; }
      catch { failures.push({ kind: 'commit', target: c.sha, reason: 'Commit SHA not found in repo.' }); }
    }
  }
  let repoHeadSha: string | null = null;
  try {
    const opts = { encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
    repoHeadSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], opts).trim() || null;
  } catch { repoHeadSha = null; }
  return {
    schema: 'siso.guard-claims/1', ok: failures.length === 0 && !selfScoreStripped, selfScoreStripped,
    total: report.claims.length, verified, verifiedCommits, verifiedReceipts,
    claimsSha256: sha256Hex(canonicalJson(report)), repoHeadSha, failures,
  };
}
const GUARD_USAGE = 'usage: siso guard <compile <ir.json> | dispatch <ir.json> <facts.json> | claims <report.json> [--repo DIR]>\n';
function readJsonFile(p: string): unknown {
  try { const r = parseStrictJson(readFileSync(p, 'utf8')); return r.ok ? r.value : undefined; } catch { return undefined; }
}
function asReport(v: unknown): AgentReport | null {
  if (!isRecord(v) || !Array.isArray(v['claims'])) return null;
  const claims: Claim[] = [];
  for (const c of v['claims']) {
    if (isRecord(c) && (c['kind'] === 'file' || c['kind'] === 'receipt') && typeof c['path'] === 'string') claims.push({ kind: c['kind'], path: c['path'] });
    else if (isRecord(c) && c['kind'] === 'commit' && typeof c['sha'] === 'string') claims.push({ kind: 'commit', sha: c['sha'] });
    else return null;
  }
  const s = v['selfScore'];
  if (s !== undefined && (typeof s !== 'number' || !Number.isFinite(s))) return null;
  return s === undefined ? { claims } : { claims, selfScore: s };
}
const isStr = (v: unknown): v is string => typeof v === 'string';
const inList = (v: unknown, xs: readonly string[]): v is string => isStr(v) && xs.includes(v);
const strArr = (v: unknown): string[] | null => (Array.isArray(v) && v.every(isStr) ? v : null);
const numOk = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function isIr(v: unknown): v is PromptIR {
  if (!isRecord(v) || v['schema'] !== 'siso.prompt-ir/1' || !isStr(v['archetype']) || !(v['archetype'] in ARCHETYPE_CHARTER)) return false;
  if (!strArr(v['problemIds']) || !strArr(v['walls']) || !strArr(v['requiredProtocols']) || !isStr(v['goal']) || !isStr(v['outputSchemaRef'])) return false;
  if (v['humanGate'] !== undefined && !inList(v['humanGate'], ['physical', 'money', 'message-as-person'])) return false;
  const d = v['done'], sc = v['scope'], m = v['model'], b = v['budget'], sl = v['slices'];
  if (!isRecord(d) || !isStr(d['cmd']) || d['expectExit'] !== 0) return false;
  if (!isRecord(sc) || !isStr(sc['repo']) || !isStr(sc['host']) || !isStr(sc['sha']) || !strArr(sc['ownedGlobs']) || !numOk(sc['maxFiles'])) return false;
  if (sc['oneWayDoor'] !== undefined && typeof sc['oneWayDoor'] !== 'boolean') return false;
  if (!isRecord(m) || !isStr(m['id']) || !inList(m['family'], ['anthropic', 'openai', 'google'])) return false;
  if (!inList(m['effort'], ['low', 'medium', 'high', 'xhigh', 'max'])) return false;
  if (!isRecord(b) || !numOk(b['tokensIn']) || !numOk(b['tokensOut']) || !numOk(b['wallMs'])) return false;
  if (b['usdMills'] !== null && !numOk(b['usdMills'])) return false;
  return Array.isArray(sl) && sl.every((s) => isRecord(s) && isStr(s['id']) && isStr(s['text']) && inList(s['stability'], ['stable', 'problem', 'volatile']));
}
function asManifest(v: unknown): HostManifest | null {
  if (!isRecord(v) || !isStr(v['host']) || !isStr(v['collectedAt']) || !numOk(v['memAvailMiB']) || !isRecord(v['repos'])) return null;
  const bins = strArr(v['bins']);
  if (!bins) return null;
  const repos: Record<string, { headSha: string }> = {};
  for (const [k, r] of Object.entries(v['repos'])) {
    if (!isRecord(r) || !isStr(r['headSha'])) return null;
    repos[k] = { headSha: r['headSha'] };
  }
  return { host: v['host'], collectedAt: v['collectedAt'], memAvailMiB: v['memAvailMiB'], bins, repos };
}
function asFacts(v: unknown): GuardFacts | null {
  if (!isRecord(v) || !isStr(v['nowIso']) || !isStr(v['seat'])) return null;
  const prior = strArr(v['priorAcceptedHashes']), active = strArr(v['activeScopeGlobs']), requiredBins = strArr(v['requiredBins']);
  if (!prior || !active || !requiredBins || !Array.isArray(v['tombstones']) || !Array.isArray(v['seatForbiddenPairs'])) return null;
  if (v['reopenEvidence'] !== undefined && typeof v['reopenEvidence'] !== 'boolean') return null;
  const manifest = v['manifest'] === null ? null : asManifest(v['manifest']);
  if (v['manifest'] !== null && !manifest) return null;
  const tombstones: TombstoneEntry[] = [];
  for (const t of v['tombstones']) {
    if (!isRecord(t) || !isStr(t['key']) || !isStr(t['approach']) || !isStr(t['why'])) return null;
    tombstones.push({ key: t['key'], approach: t['approach'], why: t['why'] });
  }
  const seatForbiddenPairs: Array<{ seat: string; modelPattern: string }> = [];
  for (const p of v['seatForbiddenPairs']) {
    if (!isRecord(p) || !isStr(p['seat']) || !isStr(p['modelPattern'])) return null;
    try { if (!RegExp(p['modelPattern'], 'i').flags) return null; } catch { return null; }
    seatForbiddenPairs.push({ seat: p['seat'], modelPattern: p['modelPattern'] });
  }
  const base: GuardFacts = {
    nowIso: v['nowIso'], manifest, tombstones, activeScopeGlobs: active,
    priorAcceptedHashes: new Set(prior), seatForbiddenPairs, seat: v['seat'], requiredBins,
  };
  return v['reopenEvidence'] === undefined ? base : { ...base, reopenEvidence: v['reopenEvidence'] };
}
export function promptGuardCli(rest: readonly string[]): number {
  const [sub, ...args] = rest;
  if (sub === '--help' || sub === '-h') { process.stdout.write(GUARD_USAGE); return 0; }
  if (sub === 'compile' && args.length === 1 && args[0]) {
    const ir = readJsonFile(args[0]);
    if (!isIr(ir)) { process.stderr.write(GUARD_USAGE); return 2; }
    const compiled = compilePrompt(ir);
    process.stdout.write(`${JSON.stringify({ ok: compiled.findings.length === 0, ...compiled }, null, 2)}\n`);
    return compiled.findings.length === 0 ? 0 : 1;
  }
  if (sub === 'dispatch' && args.length === 2 && args[0] && args[1]) {
    const ir = readJsonFile(args[0]), facts = asFacts(readJsonFile(args[1]));
    if (!isIr(ir) || !facts) { process.stderr.write(GUARD_USAGE); return 2; }
    const compiled = compilePrompt(ir), decision = evaluateDispatchGuard(ir, compiled, facts);
    const ok = decision.exit === 0 && compiled.findings.length === 0;
    process.stdout.write(`${JSON.stringify({ ok, compiled: { promptIrHash: compiled.promptIrHash, findings: compiled.findings }, decision }, null, 2)}\n`);
    return decision.exit !== 0 ? decision.exit : ok ? 0 : 1;
  }
  if (sub === 'claims') {
    let file = '', repo = '';
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--repo') { const v = args[++i] ?? ''; if (!v || v.startsWith('--') || repo) { process.stderr.write(GUARD_USAGE); return 2; } repo = v; }
      else if (file || (args[i] ?? '').startsWith('--')) { process.stderr.write(GUARD_USAGE); return 2; }
      else file = args[i] ?? '';
    }
    const report = file ? asReport(readJsonFile(file)) : null;
    if (!report) { process.stderr.write(GUARD_USAGE); return 2; }
    const verified = verifyAgentClaims(resolve(repo || process.cwd()), report);
    process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    return verified.ok ? 0 : 1;
  }
  process.stderr.write(GUARD_USAGE);
  return 2;
}

export function checkRepoGuards(repoRoot: string, opts?: { requireClaims?: boolean; claimsFile?: string }): readonly RepoGuardFinding[] {
  const out: RepoGuardFinding[] = [];
  const claimsRel = opts?.claimsFile || '.siso/claims.json';
  const claimsPath = resolve(repoRoot, claimsRel);
  if (existsSync(claimsPath)) {
    const report = asReport(readJsonFile(claimsPath));
    if (!report) out.push({ code: 'guard/claims-invalid', file: claimsRel, message: 'Malformed agent claims JSON.' });
    else {
      const v = verifyAgentClaims(repoRoot, report);
      if (v.selfScoreStripped) out.push({ code: 'guard/self-score-forbidden', file: claimsRel, message: 'Self-scored agent reports are forbidden.' });
      for (const f of v.failures) out.push({ code: 'guard/claims-failed', file: claimsRel, message: `${f.kind} "${f.target}": ${f.reason}` });
    }
  } else if (opts?.requireClaims) {
    out.push({ code: 'guard/claims-missing', file: claimsRel, message: 'Required agent claims file is missing.' });
  }
  const irRel = '.siso/dispatch.ir.json';
  const irPath = resolve(repoRoot, irRel);
  if (existsSync(irPath)) {
    const ir = readJsonFile(irPath);
    if (!isIr(ir)) out.push({ code: 'guard/prompt-invalid', file: irRel, message: 'Malformed dispatch PromptIR JSON.' });
    else {
      const compiled = compilePrompt(ir);
      for (const f of compiled.findings) out.push({ code: `guard/prompt-${f.code.toLowerCase()}`, file: irRel, message: f.message });
      const factsRel = '.siso/dispatch.facts.json';
      const factsPath = resolve(repoRoot, factsRel);
      if (existsSync(factsPath)) {
        const facts = asFacts(readJsonFile(factsPath));
        if (!facts) out.push({ code: 'guard/facts-invalid', file: factsRel, message: 'Malformed dispatch facts JSON.' });
        else {
          const decision = evaluateDispatchGuard(ir, compiled, facts);
          if (decision.exit !== 0) {
            for (const c of decision.codes) out.push({ code: `guard/dispatch-${c.code.toLowerCase()}`, file: factsRel, message: c.message });
          }
        }
      }
    }
  }
  return out;
}
