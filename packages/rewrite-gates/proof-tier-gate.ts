// proof-tier-gate: every row of an innovation ledger says what its green test really proves, so a unit test never passes for
// a live proof. Three tiers:
//   UNIT_ONLY      on the test host with no real database: doubles, loopback HTTP and real local binaries count here
//   LOOPBACK_PG16  a real throwaway PostgreSQL 16 and loopback services on the test host
//   LIVE_PROVEN    seen on a real machine: needs `liveReceipt`, a non-empty regular file inside the repo
// WIRED with UNIT_ONLY or LOOPBACK_PG16 is not live proof. A row never leaves the ledger (retiring one is a status change), the
// ids the policy requires are all present, every row's test file exists, and `owedCeiling` (debts not yet held by a guard)
// is a ratchet: it may only go down, and never above the policy's maximum.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseJson } from '../contract/contract.api.ts';
import { finding, isRecord, report } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'proof-tier';

export type ProofTier = 'UNIT_ONLY' | 'LOOPBACK_PG16' | 'LIVE_PROVEN';
export const PROOF_TIERS: readonly ProofTier[] = ['UNIT_ONLY', 'LOOPBACK_PG16', 'LIVE_PROVEN'];
export const DEFAULT_PROOF_STATUSES: readonly string[] = ['WIRED', 'IN_PROGRESS', 'PARKED'];

export interface ProofRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly proofTier: ProofTier;
  readonly test: string;
  readonly owner: string;
  /** The receipt a LIVE_PROVEN row stands on; empty for any other tier. */
  readonly liveReceipt: string;
}

export interface ProofLedgerPolicy {
  /** Allowed statuses; defaults to WIRED, IN_PROGRESS and PARKED. */
  readonly statuses?: readonly string[];
  /** Ids that must have a row, whatever its status. */
  readonly required?: readonly string[];
  /** Ids that must be LIVE_PROVEN (a cutover's go list). */
  readonly requireLive?: readonly string[];
  /** The ratchet: `owedCeiling` above this is red. Defaults to 0. */
  readonly owedCeilingMax?: number;
  /** Debts open today; over the ledger's owedCeiling is red. */
  readonly owedCount?: number;
}

/** What a repo-relative path is: a non-empty regular file, an empty one, missing, something else, or outside the repo. */
export type PathFact = 'file' | 'empty' | 'missing' | 'not-file' | 'outside';

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isTier = (v: string): v is ProofTier => PROOF_TIERS.some((t) => t === v);

/** The ledger's rows that parse, in order; `checkProofLedger` reports the rest. */
export function proofRows(raw: unknown): ProofRow[] {
  const rows = isRecord(raw) && Array.isArray(raw['innovations']) ? raw['innovations'] : [];
  return rows.filter(isRecord).flatMap((r) => {
    const tier = text(r['proofTier']);
    if (!isTier(tier)) return [];
    return [{
      id: text(r['id']), title: text(r['title']), status: text(r['status']), proofTier: tier, test: text(r['test']), owner: text(r['owner']),
      liveReceipt: text(r['liveReceipt']),
    }];
  });
}

/** Checks a parsed ledger. `facts` answers for repo-relative paths; the caller decides how (see checkProofLedgerAt). */
export function checkProofLedger(raw: unknown, facts: (rel: string) => PathFact, policy: ProofLedgerPolicy = {}): GateReport {
  const findings: Finding[] = [];
  const hard = (code: string, subject: string, message: string): void => { findings.push(finding(GATE, code, 'hard', subject, message)); };
  if (!isRecord(raw)) {
    hard('LEDGER_UNREADABLE', '(ledger)', 'the ledger is not a JSON object');
    return report(GATE, findings, { rows: 0 });
  }
  const statuses = new Set(policy.statuses ?? DEFAULT_PROOF_STATUSES);
  const items: unknown[] = Array.isArray(raw['innovations']) ? raw['innovations'] : [];
  if (items.length === 0) hard('VACUOUS_LEDGER', '(ledger)', 'the ledger has no rows; a green gate over nothing proves nothing');
  const seen = new Set<string>(), tiers = new Map<ProofTier, number>(PROOF_TIERS.map((t) => [t, 0]));
  for (const [i, item] of items.entries()) {
    const r = isRecord(item) ? item : {};
    const id = text(r['id']), at = id === '' ? `innovations[${String(i)}]` : id;
    if (id === '' || text(r['title']) === '' || text(r['owner']) === '' || text(r['test']) === '') {
      hard('ROW_INCOMPLETE', at, 'needs id, title, owner and test');
      continue;
    }
    if (seen.has(id)) hard('DUPLICATE_ID', id, 'listed twice; keep one row');
    seen.add(id);
    const status = text(r['status']);
    if (!statuses.has(status)) hard('BAD_STATUS', id, `status ${status || '(none)'} is not ${[...statuses].join(' / ')}`);
    const testFact = facts(text(r['test']));
    if (testFact !== 'file') hard('TEST_MISSING', id, `test ${text(r['test'])} is ${testFact}, not a file in this repo`);
    const tier = text(r['proofTier']), receipt = text(r['liveReceipt']);
    if (!isTier(tier)) { hard('BAD_TIER', id, `proofTier ${tier || '(none)'} is not ${PROOF_TIERS.join(' / ')}; name what its test really proves`); continue; }
    tiers.set(tier, (tiers.get(tier) ?? 0) + 1);
    if (tier === 'LIVE_PROVEN') {
      const got = receipt === '' ? 'missing' : facts(receipt);
      if (got !== 'file') {
        hard('LIVE_WITHOUT_RECEIPT', id, `LIVE_PROVEN needs a non-empty liveReceipt file in this repo, but ${receipt || '(none)'} is ${got}; `
          + 'commit the receipt or label it UNIT_ONLY / LOOPBACK_PG16');
      }
    } else if (receipt !== '') {
      findings.push(finding(GATE, 'RECEIPT_ON_UNPROVEN_TIER', 'soft', id, `liveReceipt set on a ${tier} row; promote it to LIVE_PROVEN or drop the receipt`));
    }
  }
  for (const id of policy.required ?? []) if (!seen.has(id)) hard('REQUIRED_MISSING', id, 'a required row never leaves the ledger; change its status instead');
  const live = new Set(proofRows(raw).filter((r) => r.proofTier === 'LIVE_PROVEN').map((r) => r.id));
  for (const id of policy.requireLive ?? []) {
    if (!live.has(id)) hard('NOT_LIVE_PROVEN', id, 'must be LIVE_PROVEN with a receipt; a green unit or loopback test is not a live proof');
  }
  const ceiling = raw['owedCeiling'], max = policy.owedCeilingMax ?? 0;
  if (typeof ceiling !== 'number' || !Number.isSafeInteger(ceiling) || ceiling < 0) {
    hard('OWED_CEILING_INVALID', 'owedCeiling', "must be a whole number from 0: today's open debt count");
  } else {
    if (ceiling > max) {
      hard('OWED_CEILING_RAISED', 'owedCeiling', `${String(ceiling)} is above the ratchet ${String(max)}; pay a debt (a guard test) instead of raising it`);
    }
    if (policy.owedCount !== undefined && policy.owedCount > ceiling) {
      hard('OWED_OVER_CEILING', 'owedCeiling', `${String(policy.owedCount)} debts are open, over the ceiling ${String(ceiling)}`);
    }
  }
  return report(GATE, findings, { rows: items.length, live: live.size, ...Object.fromEntries(tiers) });
}

/** The proof-tier breakdown: how many rows stand on a unit test, a loopback PG16, or a live machine. */
export function proofTierLines(rows: readonly ProofRow[]): string[] {
  const live = rows.filter((r) => r.proofTier === 'LIVE_PROVEN').length;
  return [
    `proof tiers (${String(live)}/${String(rows.length)} live-proven; a green unit or loopback test is not a live proof):`,
    ...PROOF_TIERS.map((t) => {
      const these = rows.filter((r) => r.proofTier === t);
      return `  ${t} ${String(these.length)}: ${these.map((r) => (t === 'LIVE_PROVEN' ? `${r.id} (${r.liveReceipt})` : r.id)).join(', ') || '(none)'}`;
    }),
  ];
}

/** A repo-relative path's fact on disk. A symlink is judged by its target, and a target outside the repo is `outside`. */
export function pathFact(repo: string, rel: string): PathFact {
  if (rel === '' || isAbsolute(rel)) return 'outside';
  const root = realpathSync(repo), abs = resolve(root, rel);
  const inside = (p: string): boolean => { const r = relative(root, p); return r !== '' && !r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r); };
  if (!inside(abs)) return 'outside';
  if (lstatSync(abs, { throwIfNoEntry: false }) === undefined) return 'missing';
  let real: string;
  try { real = realpathSync(abs); } catch { return 'missing'; } // a dangling link
  if (!inside(real)) return 'outside';
  const st = lstatSync(real);
  if (!st.isFile()) return 'not-file';
  return st.size > 0 ? 'file' : 'empty';
}

/** Reads `<repo>/<ledger>` and checks it against the repo's files. */
export function checkProofLedgerAt(repo: string, ledger: string, policy: ProofLedgerPolicy = {}): GateReport {
  let raw: unknown;
  try { raw = parseJson(readFileSync(join(repo, ledger), 'utf8')); } catch (e) {
    const why = `cannot read the ledger: ${e instanceof Error ? e.message : String(e)}`;
    return report(GATE, [finding(GATE, 'LEDGER_UNREADABLE', 'hard', ledger, why)], { rows: 0 });
  }
  return checkProofLedger(raw, (rel) => pathFact(repo, rel), policy);
}
