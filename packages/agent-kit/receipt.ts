// receipt: the ONE blinded-eval receipt verifier (siso.eval-receipt/1) for every gate that promotes or counts a skill
// (flywheel harvest, route-check). A receipt is produced by a runner, never typed: it binds the eval plan hash, the exact
// SKILL.md bytes it vouches for, every per-trial result and every cross-vendor judge verdict, and its summary fields
// (passRate, passK) must be recomputable from those trials. A hand-typed {k, passK, passRate, vendors} object fails.
import { isRecord, sha256 } from '../contract/contract.api.ts';

export const EVAL_RECEIPT_SCHEMA = 'siso.eval-receipt/1';

export type Arm = 'treatment' | 'control';
export interface EvalTrial {
  readonly trialId: string; readonly arm: Arm; readonly passed: boolean; readonly checksPassed: number; readonly checksTotal: number
}
export interface JudgeVerdict { readonly trialId: string; readonly winner: Arm | 'tie'; readonly rubricPassed: boolean }
export interface EvalReceipt {
  readonly schema: typeof EVAL_RECEIPT_SCHEMA; readonly planSha256: string; readonly skillSha256: string; readonly authorVendor: string
  readonly judgeVendor: string; readonly k: number; readonly trials: readonly EvalTrial[]; readonly judgeVerdicts: readonly JudgeVerdict[]
  readonly passRate: number; readonly passK: boolean; readonly bestOfNPassRate?: number; readonly tokenDeltaPct?: number
}

export interface VerifyReceiptOptions { readonly requireBestOfN?: boolean }

export type ReceiptCode =
  | 'RECEIPT_NOT_OBJECT' | 'SCHEMA_MISMATCH' | 'PLAN_SHA_MISSING' | 'PLAN_SHA_INVALID' | 'SKILL_SHA_MISSING' | 'SKILL_SHA_INVALID'
  | 'SKILL_SHA_MISMATCH' | 'VENDOR_MISSING' | 'SAME_VENDOR_JUDGE' | 'K_INVALID' | 'TRIALS_MISSING' | 'TRIALS_TOO_FEW' | 'TRIAL_INVALID'
  | 'TRIAL_DUPLICATE' | 'TRIAL_INCONSISTENT' | 'CONTROL_TRIALS_MISSING' | 'VERDICTS_MISSING' | 'VERDICTS_TOO_FEW' | 'VERDICT_INVALID'
  | 'VERDICT_UNKNOWN_TRIAL' | 'VERDICT_DUPLICATE' | 'VERDICT_RUBRIC_FAILED' | 'VERDICT_TREATMENT_LOST' | 'VERDICT_COVERAGE_MISSING'
  | 'PASS_RATE_MISMATCH' | 'PASS_K_MISMATCH' | 'PASS_K_NOT_MET' | 'ZERO_LIFT' | 'TOKEN_FAIR_FAILED';
export interface ReceiptProblem { readonly code: ReceiptCode; readonly detail: string }

const HEX64 = /^[0-9a-f]{64}$/;
const ZERO = '0'.repeat(64);
/** Vendor aliases folded to one family, so "claude" cannot judge "anthropic" and "antigravity" cannot judge "gemini". */
const FAMILY: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', claude: 'anthropic', claudeagent: 'anthropic', opus: 'anthropic', sonnet: 'anthropic', haiku: 'anthropic', fable: 'anthropic',
  openai: 'openai', gpt: 'openai', codex: 'openai', chatgpt: 'openai', o1: 'openai', o3: 'openai', o4: 'openai', astra: 'openai',
  google: 'google', gemini: 'google', deepmind: 'google', antigravity: 'google', agy: 'google',
  meta: 'meta', llama: 'meta', mistral: 'mistral', xai: 'xai', grok: 'xai',
  deepseek: 'deepseek', alibaba: 'alibaba', qwen: 'alibaba', moonshot: 'moonshot', kimi: 'moonshot', zhipu: 'zhipu', glm: 'zhipu',
};

/** SHA-256 hex of the exact SKILL.md bytes a receipt vouches for. */
export const computeSkillSha256 = (bytes: Buffer): string => sha256(bytes);

/** Vendor family: scans all tokens so router prefixes ("openrouter/anthropic", "vertex/gemini") fold cleanly. */
export function vendorFamily(vendor: string): string {
  const clean = vendor.trim().toLowerCase();
  if (clean === '') return '';
  if (FAMILY[clean] !== undefined) return FAMILY[clean];
  const toks = clean.split(/[\s:/_.@-]+/).filter((t) => t !== '');
  for (const tok of toks) if (FAMILY[tok] !== undefined) return FAMILY[tok];
  return toks[0] ?? '';
}

/** Assert author and judge belong to strictly different vendor families. */
export function assertCrossVendor(authorVendor: string, judgeVendor: string): {
  readonly ok: boolean; readonly authorFamily: string; readonly judgeFamily: string; readonly error: string | null
} {
  const authorFamily = vendorFamily(authorVendor), judgeFamily = vendorFamily(judgeVendor);
  if (authorFamily === '' || judgeFamily === '') {
    return { ok: false, authorFamily, judgeFamily, error: 'authorVendor and judgeVendor must both be named' };
  }
  if (authorFamily === judgeFamily) {
    return { ok: false, authorFamily, judgeFamily, error: `judge ${judgeVendor} (${judgeFamily}) is the same family as author ${authorVendor}` };
  }
  return { ok: true, authorFamily, judgeFamily, error: null };
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parseTrial(v: unknown): EvalTrial | null {
  if (!isRecord(v)) return null;
  const { trialId, arm, passed, checksPassed, checksTotal } = v;
  if (!nonEmpty(trialId) || (arm !== 'treatment' && arm !== 'control') || typeof passed !== 'boolean') return null;
  if (!count(checksPassed) || !count(checksTotal) || checksPassed > checksTotal) return null;
  return { trialId, arm, passed, checksPassed, checksTotal };
}

function parseVerdict(v: unknown): JudgeVerdict | null {
  if (!isRecord(v)) return null;
  const { trialId, winner, rubricPassed } = v;
  if (!nonEmpty(trialId) || typeof rubricPassed !== 'boolean') return null;
  if (winner !== 'treatment' && winner !== 'control' && winner !== 'tie') return null;
  return { trialId, winner, rubricPassed };
}

function shaProblems(raw: Record<string, unknown>, skillBytes: Buffer, add: (c: ReceiptCode, d: string) => void): void {
  const { planSha256: plan, skillSha256: skill } = raw;
  if (plan === undefined) add('PLAN_SHA_MISSING', 'planSha256 binds the exact eval plan the runner executed');
  else if (typeof plan !== 'string' || !HEX64.test(plan) || plan === ZERO) add('PLAN_SHA_INVALID', 'planSha256 must be a non-zero lowercase sha256');
  if (skill === undefined) add('SKILL_SHA_MISSING', 'skillSha256 is required: a receipt must not survive edits to its skill');
  else if (typeof skill !== 'string' || !HEX64.test(skill)) add('SKILL_SHA_INVALID', 'skillSha256 must be a lowercase sha256');
  else if (computeSkillSha256(skillBytes) !== skill) add('SKILL_SHA_MISMATCH', 'skillSha256 does not match the live SKILL.md bytes');
}

function vendorProblems(raw: Record<string, unknown>, add: (c: ReceiptCode, d: string) => void): void {
  const { authorVendor: author, judgeVendor: judge } = raw;
  if (!nonEmpty(author) || !nonEmpty(judge)) add('VENDOR_MISSING', 'authorVendor and judgeVendor must both be named');
  else if (vendorFamily(author) === vendorFamily(judge)) add('SAME_VENDOR_JUDGE', `judge ${judge} is the same family as author ${author}`);
}

function listOf<T>(v: unknown, parse: (x: unknown) => T | null): { items: T[]; bad: number } | null {
  const parsed: unknown[] | null = Array.isArray(v) ? v.map(parse) : null;
  return parsed === null ? null : { items: parsed.filter((p): p is T => p !== null), bad: parsed.filter((p) => p === null).length };
}

/**
 * Verifies a blinded-eval receipt against the live SKILL.md bytes. Empty result = the receipt is real, internally
 * consistent and passing (passK true). Any problem = the gate refuses the skill.
 */
export function verifyEvalReceipt(raw: unknown, skillBytes: Buffer, opts: VerifyReceiptOptions = {}): ReceiptProblem[] {
  const out: ReceiptProblem[] = [];
  const add = (code: ReceiptCode, detail: string): void => { out.push({ code, detail }); };
  if (!isRecord(raw)) { add('RECEIPT_NOT_OBJECT', 'missing blinded-eval receipt'); return out; }
  if (raw['schema'] !== EVAL_RECEIPT_SCHEMA) add('SCHEMA_MISMATCH', `schema must be ${EVAL_RECEIPT_SCHEMA}`);
  shaProblems(raw, skillBytes, add);
  vendorProblems(raw, add);
  const kRaw = raw['k'];
  const k = typeof kRaw === 'number' && Number.isInteger(kRaw) && kRaw >= 2 ? kRaw : null;
  if (k === null) add('K_INVALID', 'k must be an integer >= 2');
  const trials = listOf(raw['trials'], parseTrial);
  if (trials === null) add('TRIALS_MISSING', 'trials[] holds the per-trial results the summary is computed from');
  else {
    if (trials.bad > 0) add('TRIAL_INVALID', `${String(trials.bad)} trial(s) lack trialId/arm/passed/checksPassed<=checksTotal`);
    if (k !== null && trials.items.length + trials.bad < k) add('TRIALS_TOO_FEW', `need >= k=${String(k)} trials`);
    const ids = new Set<string>();
    for (const t of trials.items) {
      if (ids.has(t.trialId)) add('TRIAL_DUPLICATE', `trialId ${t.trialId} repeats`);
      ids.add(t.trialId);
      const agrees = t.passed === (t.checksTotal > 0 && t.checksPassed === t.checksTotal);
      const why = `trial ${t.trialId} passed=${String(t.passed)} disagrees with ${String(t.checksPassed)}/${String(t.checksTotal)} checks`;
      if (!agrees) add('TRIAL_INCONSISTENT', why);
    }
  }
  const verdicts = listOf(raw['judgeVerdicts'], parseVerdict);
  if (verdicts === null) add('VERDICTS_MISSING', 'judgeVerdicts[] holds the cross-vendor judge decisions');
  else {
    if (verdicts.bad > 0) add('VERDICT_INVALID', `${String(verdicts.bad)} verdict(s) lack trialId/winner/rubricPassed`);
    if (k !== null && verdicts.items.length + verdicts.bad < k) add('VERDICTS_TOO_FEW', `need >= k=${String(k)} judge verdicts`);
    const ids = new Set((trials?.items ?? []).map((t) => t.trialId));
    const seen = new Set<string>();
    for (const v of verdicts.items) {
      if (trials !== null && !ids.has(v.trialId)) add('VERDICT_UNKNOWN_TRIAL', `verdict names unknown trial ${v.trialId}`);
      if (seen.has(v.trialId)) add('VERDICT_DUPLICATE', `duplicate judge verdict for trial ${v.trialId}`);
      seen.add(v.trialId);
      if (!v.rubricPassed) add('VERDICT_RUBRIC_FAILED', `judge rubric failed for trial ${v.trialId}`);
      if (v.winner === 'control') add('VERDICT_TREATMENT_LOST', `judge preferred control on trial ${v.trialId}`);
    }
    const uncovered = trials !== null && trials.bad === 0 ? trials.items.filter((t) => t.arm === 'treatment' && !seen.has(t.trialId)) : [];
    for (const t of uncovered) add('VERDICT_COVERAGE_MISSING', `treatment trial ${t.trialId} has no judge verdict`);
  }
  if (trials !== null && trials.bad === 0) {
    const treatment = trials.items.filter((t) => t.arm === 'treatment');
    const control = trials.items.filter((t) => t.arm === 'control');
    if (control.length === 0) add('CONTROL_TRIALS_MISSING', 'blinded eval requires at least one control-arm trial');
    const passedN = treatment.filter((t) => t.passed).length;
    const rate = treatment.length === 0 ? 0 : passedN / treatment.length;
    const claimed = raw['passRate'];
    const rateWhy = `passRate must equal ${String(passedN)}/${String(treatment.length)} treatment trials`;
    if (typeof claimed !== 'number' || !Number.isFinite(claimed) || Math.abs(claimed - rate) > 1e-9) add('PASS_RATE_MISMATCH', rateWhy);
    const passK = k !== null && treatment.length >= k && treatment.every((t) => t.passed);
    if (raw['passK'] !== passK) add('PASS_K_MISMATCH', `passK must equal ${String(passK)} as computed from treatment trials`);
    if (!passK) add('PASS_K_NOT_MET', 'not every one of >= k treatment trials passed');
    const ctrlRate = control.length === 0 ? 0 : control.filter((c) => c.passed).length / control.length;
    const wins = (verdicts?.items ?? []).filter((v) => v.winner === 'treatment').length;
    if (opts.requireBestOfN === true && rate === ctrlRate && wins === 0) add('ZERO_LIFT', 'treatment tied control passRate with zero judge wins');
    const bon = raw['bestOfNPassRate'];
    if (bon !== undefined) {
      const delta = raw['tokenDeltaPct'];
      if (typeof bon !== 'number' || !Number.isFinite(bon) || bon < 0 || bon > 1) add('TOKEN_FAIR_FAILED', 'bestOfNPassRate must be in [0, 1]');
      else if (rate < bon) add('TOKEN_FAIR_FAILED', `treatment (${String(rate)}) trailed best-of-N (${String(bon)})`);
      else if (rate === bon && !(typeof delta === 'number' && Number.isFinite(delta) && delta < 0)) {
        add('TOKEN_FAIR_FAILED', `treatment tied best-of-N (${String(bon)}) without negative tokenDeltaPct`);
      }
    } else if (opts.requireBestOfN === true) {
      add('TOKEN_FAIR_FAILED', 'bestOfNPassRate is required to justify additive skill edits');
    }
  }
  return out;
}

/** A pre-receipt `{k, passK: true | passRate: 1, judgeVendor, authorVendor, skillSha256?}`: the one legacy check flywheel and route-check share. */
export function legacyEvalProblems(ev: Readonly<Record<string, unknown>>, skillBytes: Buffer | null): string[] {
  const { k, judgeVendor: judge, authorVendor: author, skillSha256: sha } = ev;
  const out: string[] = [];
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 2) out.push('blinded-eval k must be an integer >= 2');
  if (ev['passK'] !== true && ev['passRate'] !== 1) out.push('blinded-eval passK is not true (nor passRate 1)');
  if (!nonEmpty(judge) || !nonEmpty(author)) out.push('blinded-eval must name judgeVendor and authorVendor');
  else if (vendorFamily(judge) === vendorFamily(author)) out.push('blinded-eval judge is the same vendor as the author');
  if (sha !== undefined && (typeof sha !== 'string' || !HEX64.test(sha))) out.push('blinded-eval skillSha256 is not a sha256');
  else if (sha !== undefined && skillBytes !== null && sha256(skillBytes) !== sha) out.push('blinded-eval skillSha256 does not match SKILL bytes');
  return out;
}

/** True when `raw` is a fully verified, passing receipt for `skillBytes` (type guard for callers). */
export function isVerifiedEvalReceipt(raw: unknown, skillBytes: Buffer): raw is EvalReceipt {
  return verifyEvalReceipt(raw, skillBytes).length === 0;
}
