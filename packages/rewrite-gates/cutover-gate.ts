// Evidence-gated cutover (WG-01) and detached-restart continuity (WH-01). Pure validators over recorded evidence; MIT.
//   evaluateCutoverEvidence     cutover is allowed only when every required step has a receipt with a SHA-256, exit
//                               code 0 and the commit being cut over (a receipt for an older commit is stale), every
//                               registry entry is classified, and every legacy setting has an evidenced destination or
//                               an explicit retirement. Unknown names are refused before boot.
//   evaluateRestartContinuity   replacing the control process must not replace the media owner: same owner identity,
//                               constant spawn count, every active session still there, every gap within the budget.
import { createHash } from 'node:crypto';

export interface StepReceipt {
  readonly step: string;
  readonly sha256: string;
  readonly exitCode: number;
  readonly commit: string;
  /** When present, `sha256` must be the hash of this exact body. */
  readonly body?: string;
}

export type EntryClass = 'private' | 'local' | 'external' | 'retired';
export interface RegistryEntry { readonly name: string; readonly class?: EntryClass }
export interface SettingDisposition { readonly destination?: string; readonly evidenceSha256?: string; readonly retiredWhy?: string }

export interface CutoverInput {
  readonly headCommit: string;
  readonly requiredSteps: readonly string[];
  readonly receipts: readonly StepReceipt[];
  readonly registry?: readonly RegistryEntry[];
  readonly legacySettings?: readonly string[];
  readonly settings?: Readonly<Record<string, SettingDisposition>>;
}

export interface GateVerdict { readonly allow: boolean; readonly reasons: readonly string[] }

const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const CLASSES: ReadonlySet<string> = new Set<EntryClass>(['private', 'local', 'external', 'retired']);

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function receiptProblem(r: StepReceipt, head: string): string | null {
  if (!SHA256.test(r.sha256)) return `${r.step}: receipt has no valid SHA-256`;
  if (r.body !== undefined && sha256Hex(r.body) !== r.sha256) return `${r.step}: receipt SHA-256 does not match its body`;
  if (r.exitCode !== 0) return `${r.step}: exit code ${r.exitCode}`;
  if (!COMMIT.test(r.commit)) return `${r.step}: receipt names no commit`;
  if (!(head.startsWith(r.commit) || r.commit.startsWith(head))) return `${r.step}: stale receipt (${r.commit} is not ${head})`;
  return null;
}

/** Allow cutover only on complete, fresh, hashed, green evidence. Fails closed on any gap. */
export function evaluateCutoverEvidence(input: CutoverInput): GateVerdict {
  const reasons: string[] = [];
  if (!COMMIT.test(input.headCommit)) reasons.push('head commit is not a commit sha');
  if (input.requiredSteps.length === 0) reasons.push('no required steps declared: zero evidence');
  const required = new Set(input.requiredSteps);
  for (const r of input.receipts) if (!required.has(r.step)) reasons.push(`unknown step receipt: ${r.step}`);
  for (const step of input.requiredSteps) {
    const mine = input.receipts.filter((r) => r.step === step);
    if (mine.length === 0) reasons.push(`${step}: no receipt`);
    else if (mine.length > 1) reasons.push(`${step}: ${mine.length} receipts (ambiguous)`);
    else for (const r of mine) {
      const p = receiptProblem(r, input.headCommit);
      if (p !== null) reasons.push(p);
    }
  }
  const seen = new Set<string>();
  for (const e of input.registry ?? []) {
    const host = e.name.trim().toLowerCase();
    if (seen.has(host)) reasons.push(`registry: duplicate entry ${host}`);
    seen.add(host);
    if (e.class === undefined || !CLASSES.has(e.class)) reasons.push(`registry: unclassified entry ${host}`);
  }
  const settings = input.settings ?? {};
  const legacy = new Set(input.legacySettings ?? []);
  for (const name of legacy) {
    const d = settings[name];
    const evidenced = d?.destination !== undefined && d.destination !== '' && SHA256.test(d.evidenceSha256 ?? '');
    const retired = (d?.retiredWhy ?? '').trim() !== '';
    if (!evidenced && !retired) reasons.push(`setting ${name}: no evidenced destination or retirement`);
  }
  for (const name of Object.keys(settings)) if (!legacy.has(name)) reasons.push(`setting ${name}: unknown name`);
  return { allow: reasons.length === 0, reasons };
}

// ---- WH-01 detached restart continuity ----

export interface ReceiverSample {
  readonly id: string;
  readonly connectionBefore: string;
  readonly connectionAfter: string;
  readonly arrivalGapMs: number;
  readonly mediaGapMs: number;
  /** Media timestamps kept advancing across the control restart. */
  readonly mediaAdvanced: boolean;
}

export interface RestartInput {
  readonly budgetMs: number;
  readonly measuredGapMs: number;
  readonly activeBefore: readonly string[];
  readonly activeAfter: readonly string[];
  readonly ownerBefore?: string;
  readonly ownerAfter?: string;
  readonly spawnsBefore?: number;
  readonly spawnsAfter?: number;
  readonly receivers?: readonly ReceiverSample[];
}

const finiteGap = (n: number): boolean => Number.isFinite(n) && n >= 0;

/** The restart kept every session on the same owner and stayed within budget. Arrival continuity alone proves nothing. */
export function evaluateRestartContinuity(input: RestartInput): GateVerdict {
  const reasons: string[] = [];
  if (!finiteGap(input.budgetMs) || input.budgetMs === 0) reasons.push('budget must be a positive number of ms');
  if (!finiteGap(input.measuredGapMs)) reasons.push('measured gap is not a measurement');
  else if (input.measuredGapMs > input.budgetMs) reasons.push(`restart gap ${input.measuredGapMs}ms > budget ${input.budgetMs}ms`);
  const after = new Set(input.activeAfter);
  const dropped = input.activeBefore.filter((s) => !after.has(s));
  if (dropped.length > 0) reasons.push(`dropped ${dropped.length} active session(s): ${dropped.join(', ')}`);
  if (input.ownerBefore !== input.ownerAfter) reasons.push('media owner identity changed across the control restart');
  if (input.spawnsBefore !== input.spawnsAfter) reasons.push(`spawn count changed (${input.spawnsBefore ?? '?'} -> ${input.spawnsAfter ?? '?'})`);
  for (const r of input.receivers ?? []) {
    if (r.connectionBefore !== r.connectionAfter) reasons.push(`receiver ${r.id}: reconnected (new connection)`);
    if (!r.mediaAdvanced) reasons.push(`receiver ${r.id}: media timestamps stalled`);
    if (!finiteGap(r.arrivalGapMs) || r.arrivalGapMs > input.budgetMs) reasons.push(`receiver ${r.id}: arrival gap over budget`);
    if (!finiteGap(r.mediaGapMs) || r.mediaGapMs > input.budgetMs) reasons.push(`receiver ${r.id}: media gap over budget`);
  }
  return { allow: reasons.length === 0, reasons };
}
