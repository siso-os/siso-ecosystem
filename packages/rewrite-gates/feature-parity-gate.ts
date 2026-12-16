// feature-parity-gate: a rewrite is done only when every capability the incumbent serves (route, job, screen, site
// adapter, CLI verb) has a ledger row that says WIRED_REAL. "N/N routes served" counted mounted handlers, not working
// ones; handlers answering an honest 503 and jobs written but never started both passed. This gate harvests both sides
// through one contract, classifies each capability, and fails closed on MISSING, STUB_503 and METAL_BUILT_UNWIRED.
//
// Vacuity guards: an empty harvest, a harvest below its declared floor, and a ledger that does not cover every incumbent
// capability are all hard failures, so a broken harvester cannot report a clean 0/0.
import { finding, report } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'feature-parity';

export type ParityStatus = 'WIRED_REAL' | 'METAL_BUILT_UNWIRED' | 'STUB_503' | 'MISSING' | 'RETIRED';
export const PARITY_STATUSES: readonly ParityStatus[] = ['WIRED_REAL', 'METAL_BUILT_UNWIRED', 'STUB_503', 'MISSING', 'RETIRED'];

/** One thing the incumbent does, e.g. { kind: 'route', id: 'GET /v1/invoices' }. */
export interface Capability {
  readonly kind: string;
  readonly id: string;
}

/** What the rewrite's harvester observed about one capability. */
export interface RewriteObservation extends Capability {
  /** A handler / job / screen with this id exists in source. */
  readonly implemented: boolean;
  /** It is reachable from a production root (see wire-reachability-gate). */
  readonly reachable: boolean;
  /** Its body is a placeholder: answers 501/503, throws "not implemented", or calls a NO_* port. */
  readonly stub: boolean;
}

export interface LedgerRow extends Capability {
  readonly status: ParityStatus;
  readonly evidence?: string;
  /** Required for RETIRED: why the capability is intentionally gone, and who decided. */
  readonly retiredReason?: string;
}

/** The contract every harvester implements, one per side, so both sides are read the same way. */
export interface ParityHarvester {
  readonly side: 'incumbent' | 'rewrite';
  harvest(): readonly Capability[];
}

export interface ParityPolicy {
  /** Minimum incumbent capabilities per kind; below it the harvester is assumed broken. */
  readonly minimumPerKind?: Readonly<Record<string, number>>;
  /** Statuses that fail the gate. Defaults to everything except WIRED_REAL and RETIRED. */
  readonly failing?: readonly ParityStatus[];
}

export function capabilityKey(c: Capability): string {
  return `${c.kind}::${c.id}`;
}

const STUB_PATTERNS: readonly RegExp[] = [
  /\bstatus\s*\(\s*50[13]\s*\)/,
  /\bstatus\s*:\s*50[13]\b/,
  /['"`]not[ _-]?implemented['"`]/i,
  /throw\s+new\s+Error\s*\(\s*['"`](?:todo|tbd|stub|unimplemented)/i,
  /\bNO_[A-Z][A-Z0-9_]*\b/,
];

/** Heuristic: does a handler body look like a placeholder? */
export function looksLikeStub(source: string): boolean {
  return STUB_PATTERNS.some((p) => p.test(source));
}

/** Turns one observation into a status. Absent observation means MISSING. */
export function classify(observation: RewriteObservation | undefined): ParityStatus {
  if (observation === undefined || !observation.implemented) return 'MISSING';
  if (observation.stub) return 'STUB_503';
  if (!observation.reachable) return 'METAL_BUILT_UNWIRED';
  return 'WIRED_REAL';
}

/** Builds the ledger: one row per incumbent capability, in a stable order. */
export function buildLedger(incumbent: readonly Capability[], rewrite: readonly RewriteObservation[]): LedgerRow[] {
  const observed = new Map(rewrite.map((o) => [capabilityKey(o), o]));
  const unique = new Map(incumbent.map((c) => [capabilityKey(c), c]));
  return [...unique.values()]
    .toSorted((a, b) => capabilityKey(a).localeCompare(capabilityKey(b)))
    .map((c) => ({ kind: c.kind, id: c.id, status: classify(observed.get(capabilityKey(c))) }));
}

export function countByStatus(ledger: readonly LedgerRow[]): Record<ParityStatus, number> {
  const counts: Record<ParityStatus, number> = { WIRED_REAL: 0, METAL_BUILT_UNWIRED: 0, STUB_503: 0, MISSING: 0, RETIRED: 0 };
  for (const row of ledger) counts[row.status] += 1;
  return counts;
}

function isParityStatus(value: string): value is ParityStatus {
  return PARITY_STATUSES.some((s) => s === value);
}

/** Verifies a (possibly hand-edited, committed) ledger against a fresh incumbent harvest. */
export function verifyLedger(incumbent: readonly Capability[], ledger: readonly LedgerRow[], policy: ParityPolicy = {}): GateReport {
  const findings: Finding[] = [];
  const failing = new Set<ParityStatus>(policy.failing ?? ['METAL_BUILT_UNWIRED', 'STUB_503', 'MISSING']);
  if (incumbent.length === 0) {
    findings.push(finding(GATE, 'VACUOUS_HARVEST', 'hard', '(incumbent)', 'incumbent harvest is empty; parity would be 0/0'));
  }
  const perKind = new Map<string, number>();
  for (const c of incumbent) perKind.set(c.kind, (perKind.get(c.kind) ?? 0) + 1);
  for (const [kind, floor] of Object.entries(policy.minimumPerKind ?? {})) {
    const got = perKind.get(kind) ?? 0;
    if (got < floor) {
      findings.push(finding(GATE, 'HARVEST_BELOW_FLOOR', 'hard', kind, `harvested ${got} < floor ${floor}; harvester regressed`));
    }
  }
  const rows = new Map<string, LedgerRow>();
  for (const row of ledger) {
    const key = capabilityKey(row);
    if (rows.has(key)) findings.push(finding(GATE, 'LEDGER_DUPLICATE', 'hard', key, 'capability listed twice'));
    rows.set(key, row);
    if (!isParityStatus(row.status)) {
      findings.push(finding(GATE, 'LEDGER_BAD_STATUS', 'hard', key, `unknown status ${String(row.status)}`));
    }
  }
  const incumbentKeys = new Set(incumbent.map(capabilityKey));
  for (const key of [...incumbentKeys].toSorted()) {
    const row = rows.get(key);
    if (row === undefined) {
      findings.push(finding(GATE, 'LEDGER_GAP', 'hard', key, 'incumbent capability has no ledger row'));
    } else if (row.status === 'RETIRED') {
      if ((row.retiredReason ?? '').trim().length < 8) {
        findings.push(finding(GATE, 'RETIRED_NO_REASON', 'hard', key, 'RETIRED needs a written reason'));
      }
    } else if (failing.has(row.status)) {
      findings.push(finding(GATE, row.status, 'hard', key, `capability is ${row.status}, not WIRED_REAL`));
    }
  }
  for (const key of rows.keys()) {
    if (!incumbentKeys.has(key)) findings.push(finding(GATE, 'LEDGER_PHANTOM', 'soft', key, 'row names no incumbent capability'));
  }
  const counts = countByStatus(ledger);
  return report(GATE, findings, { incumbent: incumbentKeys.size, rows: rows.size, ...counts });
}

/** Harvest both sides through the contract, classify, and verify in one call. */
export function runParity(
  incumbent: ParityHarvester,
  observe: (capabilities: readonly Capability[]) => readonly RewriteObservation[],
  policy: ParityPolicy = {},
): { readonly ledger: LedgerRow[]; readonly report: GateReport } {
  const caps = incumbent.harvest();
  const ledger = buildLedger(caps, observe(caps));
  return { ledger, report: verifyLedger(caps, ledger, policy) };
}
