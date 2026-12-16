// Live Bifrost Spend -> GQ-023 Cost-per-Accepted-Change Ledger:
// Tracks exact integer-cent cash spend, shadow list-price spend, flat-seat utilization %,
// client margin spread, and fail-closed per-client budget cap enforcement.
export interface SpendEvent {
  readonly clientSlug: string;
  readonly route: string;
  readonly cashCents: number;
  readonly shadowListCents: number;
  readonly acceptedChanges: number;
  readonly slotCapacityUnits: number;
  readonly slotUsedUnits: number;
}

export interface ClientCostSummary {
  readonly clientSlug: string;
  readonly cashCents: number;
  readonly shadowListCents: number;
  readonly flatSeatSpreadCents: number;
  readonly acceptedChanges: number;
  readonly shadowCentsPerAcceptedChange: number;
  readonly utilizationPct: number;
  readonly capCents: number | null;
  readonly capExceeded: boolean;
}

export interface CostLedgerReport {
  readonly schema: 'siso.gq023-cost-ledger/1';
  readonly totalCashCents: number;
  readonly totalShadowListCents: number;
  readonly totalAcceptedChanges: number;
  readonly overallShadowCentsPerChange: number;
  readonly overallUtilizationPct: number;
  readonly anyCapExceeded: boolean;
  readonly clients: readonly ClientCostSummary[];
}

export function evaluateCostLedger(
  events: readonly SpendEvent[],
  clientCapsCents: Readonly<Record<string, number>> = {},
): CostLedgerReport {
  const byClient = new Map<string, { cash: number; shadow: number; accepted: number; cap: number; used: number }>();
  for (const ev of events) {
    if (!Number.isInteger(ev.cashCents) || !Number.isInteger(ev.shadowListCents)) {
      throw new Error(`NON_INTEGER_CENTS in route ${ev.route}: money must use exact integer cents`);
    }
    const cur = byClient.get(ev.clientSlug) ?? { cash: 0, shadow: 0, accepted: 0, cap: 0, used: 0 };
    cur.cash += ev.cashCents;
    cur.shadow += ev.shadowListCents;
    cur.accepted += ev.acceptedChanges;
    cur.cap += ev.slotCapacityUnits;
    cur.used += ev.slotUsedUnits;
    byClient.set(ev.clientSlug, cur);
  }

  const clients: ClientCostSummary[] = [];
  let totalCash = 0;
  let totalShadow = 0;
  let totalAccepted = 0;
  let totalCap = 0;
  let totalUsed = 0;

  for (const [clientSlug, s] of [...byClient.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    totalCash += s.cash;
    totalShadow += s.shadow;
    totalAccepted += s.accepted;
    totalCap += s.cap;
    totalUsed += s.used;
    const capCents = clientCapsCents[clientSlug] ?? null;
    const capExceeded = capCents !== null && s.shadow > capCents;
    clients.push({
      clientSlug,
      cashCents: s.cash,
      shadowListCents: s.shadow,
      flatSeatSpreadCents: s.shadow - s.cash,
      acceptedChanges: s.accepted,
      shadowCentsPerAcceptedChange: s.accepted > 0 ? Math.round(s.shadow / s.accepted) : s.shadow,
      utilizationPct: s.cap > 0 ? Number(((s.used / s.cap) * 100).toFixed(2)) : 0,
      capCents,
      capExceeded,
    });
  }

  return {
    schema: 'siso.gq023-cost-ledger/1',
    totalCashCents: totalCash,
    totalShadowListCents: totalShadow,
    totalAcceptedChanges: totalAccepted,
    overallShadowCentsPerChange: totalAccepted > 0 ? Math.round(totalShadow / totalAccepted) : totalShadow,
    overallUtilizationPct: totalCap > 0 ? Number(((totalUsed / totalCap) * 100).toFixed(2)) : 0,
    anyCapExceeded: clients.some((c) => c.capExceeded),
    clients,
  };
}
