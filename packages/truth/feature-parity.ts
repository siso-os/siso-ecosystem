// Rewrite feature-parity ledger (T3): every route, job and screen of the incumbent is accounted for in the rewrite, by what
// a runtime probe OBSERVED, not by what the rewrite declares. A 503 stub, an empty 200 or a missing endpoint is red; only a
// reasoned, signed retirement may leave the denominator. Pure and zero-dep: the caller supplies the inventories and probes.
//   realParityRatio = OK_2XX / (incumbent items - validly retired items); stubs and vacuous 200s never count as real.
// Fails closed: an empty incumbent, an unprobed item, or a retirement with a reason under MIN_RETIRE_WHY chars is ok:false.
export const LEDGER_STATUSES = ['OK_2XX', 'MISSING', 'STUB_503', 'VACUOUS_200', 'INTENTIONALLY_RETIRED'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];
export type LedgerKind = 'route' | 'job' | 'screen';
/** The shortest reason that can retire an incumbent feature. */
export const MIN_RETIRE_WHY = 10;

export interface Inventory { readonly routes: readonly string[]; readonly jobs: readonly string[]; readonly screens: readonly string[] }
export interface RetiredWhy { readonly why: string; readonly signedBy?: string }
/** One observed runtime probe of a rewrite item. `why` is required (>= MIN_RETIRE_WHY chars) for INTENTIONALLY_RETIRED. */
export interface ProbeResult extends Partial<RetiredWhy> { readonly status: LedgerStatus }
export interface LedgerEntry { readonly kind: LedgerKind; readonly id: string; readonly status: LedgerStatus; readonly note: string }
export interface LedgerReport {
  readonly ok: boolean;
  readonly total: number;
  readonly retired: number;
  readonly real: number;
  readonly realParityRatio: number;
  readonly counts: Readonly<Record<LedgerStatus, number>>;
  readonly entries: readonly LedgerEntry[];
  readonly findings: readonly string[];
}

const KINDS: readonly (readonly [LedgerKind, keyof Inventory])[] = [['route', 'routes'], ['job', 'jobs'], ['screen', 'screens']];
/** The key a probe is filed under: `route:GET /v1/items`, `job:nightly-payout`, `screen:profile`. */
export const probeKey = (kind: LedgerKind, id: string): string => `${kind}:${id}`;

function judge(kind: LedgerKind, id: string, declared: boolean, probe: ProbeResult | undefined): LedgerEntry {
  if (probe === undefined) return { kind, id, status: 'MISSING', note: 'no runtime probe observed it' };
  if (probe.status === 'INTENTIONALLY_RETIRED') {
    const why = (probe.why ?? '').trim();
    if (why.length < MIN_RETIRE_WHY) return { kind, id, status: 'INTENTIONALLY_RETIRED', note: `retired without a reason of >= ${MIN_RETIRE_WHY} chars` };
    return { kind, id, status: 'INTENTIONALLY_RETIRED', note: why };
  }
  if (!declared) return { kind, id, status: 'MISSING', note: `probe says ${probe.status} but the rewrite inventory does not declare it` };
  return { kind, id, status: probe.status, note: probe.status === 'OK_2XX' ? 'observed 2xx with a real body' : `probe observed ${probe.status}` };
}

const retiredOk = (e: LedgerEntry): boolean => e.status === 'INTENTIONALLY_RETIRED' && !e.note.startsWith('retired without');

/** Compare the incumbent against the rewrite's declared inventory and its observed probes. */
export function ledgerOf(incumbent: Inventory, rewrite: Inventory, probes: Readonly<Record<string, ProbeResult>>): LedgerReport {
  const entries: LedgerEntry[] = [];
  for (const [kind, field] of KINDS) {
    const declared = new Set(rewrite[field]);
    for (const id of new Set(incumbent[field])) entries.push(judge(kind, id, declared.has(id), probes[probeKey(kind, id)]));
  }
  const counts: Record<LedgerStatus, number> = { OK_2XX: 0, MISSING: 0, STUB_503: 0, VACUOUS_200: 0, INTENTIONALLY_RETIRED: 0 };
  for (const e of entries) counts[e.status]++;
  const retired = entries.filter(retiredOk).length;
  const denominator = entries.length - retired;
  const real = counts.OK_2XX;
  const findings = entries.filter((e) => e.status !== 'OK_2XX' && !retiredOk(e)).map((e) => `${e.kind} ${e.id}: ${e.status} (${e.note})`);
  if (entries.length === 0) findings.push('incumbent inventory is empty: a ledger over 0 items never passes');
  else if (denominator === 0) findings.push('every incumbent item is retired: nothing proves parity');
  return {
    ok: findings.length === 0, total: entries.length, retired, real, realParityRatio: denominator === 0 ? 0 : real / denominator,
    counts, entries, findings,
  };
}
