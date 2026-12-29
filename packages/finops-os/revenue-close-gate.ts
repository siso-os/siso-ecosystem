// Deterministic period-close and revenue-recognition verifier (siso.revenue-close/1).
// Enforces per-currency balanced trial balances, zero-delta bank-to-cash reconciliations with SLA age limits,
// closed-period immutability (requiring open-period adjustment journals), and deferred-revenue sum conservation.
import { isoDay } from '../contract/contract.api.ts';
import { checkMoney, finding } from './finding.ts';
import type { Finding } from './finding.ts';

export const REVENUE_CLOSE_SCHEMA = 'siso.revenue-close/1';

export type PeriodStatus = 'open' | 'closing' | 'locked';
export type ReconcilingItemKind = 'deposit_in_transit' | 'outstanding_check' | 'bank_fee_pending' | 'timing_difference';
export type RecognitionMethod = 'ratable' | 'milestone' | 'point_in_time';

export interface AccountingPeriod {
  readonly id: string;
  readonly startDay: string;
  readonly endDay: string;
  readonly status: PeriodStatus;
}

export interface LockedPeriod {
  readonly id: string;
  readonly startDay: string;
  readonly endDay: string;
  readonly lockedAtDay: string;
}

export interface TrialBalanceRow {
  readonly account: string;
  readonly currency: string;
  readonly debitMinor: number;
  readonly creditMinor: number;
}

export interface ReconcilingItem {
  readonly id: string;
  readonly kind: ReconcilingItemKind;
  readonly amountMinor: number;
  readonly currency: string;
  readonly originDay: string;
}

export interface CashReconciliation {
  readonly accountId: string;
  readonly currency: string;
  readonly asOfDay: string;
  readonly bankStatementBalanceMinor: number;
  readonly cashLedgerBalanceMinor: number;
  readonly reconcilingItems: readonly ReconcilingItem[];
  readonly maxUnreconciledAgeDays?: number;
}

export interface PeriodJournalPosting {
  readonly id: string;
  readonly postingDay: string;
  readonly recordedDay: string;
  readonly periodId: string;
  readonly currency: string;
  readonly debitMinor: number;
  readonly creditMinor: number;
  readonly isAdjustment?: boolean;
  readonly adjustsPeriodId?: string;
}

export interface RecognitionSlice {
  readonly periodId: string;
  readonly recognizedMinor: number;
  readonly deferredEndingMinor?: number;
}

export interface RevenueSchedule {
  readonly contractId: string;
  readonly currency: string;
  readonly contractTotalMinor: number;
  readonly startDay: string;
  readonly endDay: string;
  readonly servicePeriodCount: number;
  readonly recognitionMethod: RecognitionMethod;
  readonly periods: readonly RecognitionSlice[];
}

export interface RevenueClosePolicy {
  readonly maxUnreconciledAgeDays: number;
  readonly allowDayProration?: boolean;
}

export interface RevenueCloseInput {
  readonly period: AccountingPeriod;
  readonly policy: RevenueClosePolicy;
  readonly trialBalance: readonly TrialBalanceRow[];
  readonly bankReconciliations: readonly CashReconciliation[];
  readonly lockedPeriods: readonly LockedPeriod[];
  readonly journalPostings: readonly PeriodJournalPosting[];
  readonly revenueSchedules: readonly RevenueSchedule[];
}

export interface CurrencyTrialSummary {
  readonly debitsMinor: string;
  readonly creditsMinor: string;
  readonly deltaMinor: string;
}

export interface BankReconSummary {
  readonly accountId: string;
  readonly currency: string;
  readonly varianceMinor: string;
  readonly staleItems: number;
}

export interface RevenueCloseReport {
  readonly schema: typeof REVENUE_CLOSE_SCHEMA;
  readonly ok: boolean;
  readonly periodId: string;
  readonly trialBalanceByCurrency: Readonly<Record<string, CurrencyTrialSummary>>;
  readonly bankReconSummary: readonly BankReconSummary[];
  readonly checkedPostings: number;
  readonly checkedSchedules: number;
  readonly findings: readonly Finding[];
}

const DAY_MS = 86_400_000n;
const isSafeWhole = (v: number): boolean => typeof v === 'number' && Number.isSafeInteger(v);

function checkTrialBalance(rows: readonly TrialBalanceRow[], out: Finding[]): Record<string, CurrencyTrialSummary> {
  const seen = new Set<string>();
  const sums = new Map<string, { debits: bigint; credits: bigint }>();

  for (const [i, row] of rows.entries()) {
    const at = `trialBalance[${i}]`;
    if (row.account.trim().length === 0) {
      out.push(finding('close/missing-account', `${at}.account`, 'trial balance row has no account', 'Name every ledger account.'));
    }
    const key = `${row.currency}::${row.account}`;
    if (seen.has(key)) {
      out.push(
        finding(
          'close/duplicate-trial-balance-account',
          at,
          `account ${row.account} (${row.currency}) appears more than once`,
          'Roll up each account once per currency in the trial balance.',
        ),
      );
    } else {
      seen.add(key);
    }

    const bad = [
      ...checkMoney({ amountMinor: row.debitMinor, currency: row.currency }, `${at}.debitMinor`),
      ...checkMoney({ amountMinor: row.creditMinor, currency: row.currency }, `${at}.creditMinor`),
    ];
    out.push(...bad);
    if (bad.length > 0) continue;

    if (row.debitMinor < 0 || row.creditMinor < 0) {
      out.push(
        finding(
          'close/negative-trial-balance-side',
          at,
          `account ${row.account} has a negative debitMinor or creditMinor`,
          'Store non-negative debit and credit columns.',
        ),
      );
      continue;
    }

    const acc = sums.get(row.currency) ?? { debits: 0n, credits: 0n };
    acc.debits += BigInt(row.debitMinor);
    acc.credits += BigInt(row.creditMinor);
    sums.set(row.currency, acc);
  }

  const summary: Record<string, CurrencyTrialSummary> = {};
  const unbalancedCurrencies: string[] = [];
  let globalDebits = 0n;
  let globalCredits = 0n;

  for (const [currency, tot] of [...sums.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const delta = tot.debits - tot.credits;
    globalDebits += tot.debits;
    globalCredits += tot.credits;
    summary[currency] = {
      debitsMinor: String(tot.debits),
      creditsMinor: String(tot.credits),
      deltaMinor: String(delta),
    };
    if (delta !== 0n) {
      unbalancedCurrencies.push(currency);
      out.push(
        finding(
          'close/unbalanced-trial-balance',
          `trialBalance.${currency}`,
          `${currency} trial balance is off by ${delta} (debits ${tot.debits}, credits ${tot.credits})`,
          'Balance debits and credits independently within each currency before closing.',
        ),
      );
    }
  }

  if (unbalancedCurrencies.length >= 2 && globalDebits === globalCredits) {
    out.push(
      finding(
        'close/cross-currency-balance-mixing',
        'trialBalance',
        `global sums cancel across currencies (${unbalancedCurrencies.join(', ')}) while each currency is unbalanced`,
        'Route multi-currency entries through explicit FX clearing accounts; never net different currencies together.',
      ),
    );
  }

  return summary;
}

function checkBankReconciliations(
  recons: readonly CashReconciliation[],
  defaultMaxAgeDays: number,
  out: Finding[],
): BankReconSummary[] {
  const seenAccounts = new Set<string>();
  const summaries: BankReconSummary[] = [];

  for (const [i, recon] of recons.entries()) {
    const at = `bankReconciliations[${i}]`;
    if (recon.accountId.trim().length === 0) {
      out.push(finding('close/missing-bank-account', `${at}.accountId`, 'reconciliation has no accountId', 'Name the cash account.'));
    } else if (seenAccounts.has(recon.accountId)) {
      out.push(
        finding(
          'close/duplicate-bank-account',
          `${at}.accountId`,
          `cash account ${recon.accountId} appears more than once`,
          'Include one reconciliation per cash account per close.',
        ),
      );
    } else {
      seenAccounts.add(recon.accountId);
    }

    const asOfMs = isoDay(recon.asOfDay);
    if (asOfMs === null) {
      out.push(finding('close/bad-day', `${at}.asOfDay`, `asOfDay "${recon.asOfDay}" is not a real day`, 'Write YYYY-MM-DD.'));
    }
    const maxAge = recon.maxUnreconciledAgeDays ?? defaultMaxAgeDays;
    if (!isSafeWhole(maxAge) || maxAge < 0) {
      out.push(
        finding(
          'close/bad-policy',
          `${at}.maxUnreconciledAgeDays`,
          `maxUnreconciledAgeDays (${String(maxAge)}) must be a whole integer >= 0`,
          'Set a non-negative SLA in days, such as 5.',
        ),
      );
    }

    const headBad = [
      ...checkMoney({ amountMinor: recon.bankStatementBalanceMinor, currency: recon.currency }, `${at}.bankStatementBalanceMinor`),
      ...checkMoney({ amountMinor: recon.cashLedgerBalanceMinor, currency: recon.currency }, `${at}.cashLedgerBalanceMinor`),
    ];
    out.push(...headBad);

    const seenItems = new Set<string>();
    let itemsBad = headBad.length > 0;
    let itemsSum = 0n;
    let staleItems = 0;

    for (const [j, item] of recon.reconcilingItems.entries()) {
      const itemAt = `${at}.reconcilingItems[${j}]`;
      if (item.id.trim().length === 0) {
        out.push(finding('close/missing-recon-item-id', `${itemAt}.id`, 'reconciling item has no id', 'Assign a unique item id.'));
      } else if (seenItems.has(item.id)) {
        out.push(
          finding(
            'close/bank-recon-duplicate-item',
            `${itemAt}.id`,
            `reconciling item ${item.id} appears more than once`,
            'Deduplicate reconciling items before closing.',
          ),
        );
      } else {
        seenItems.add(item.id);
      }

      const moneyBad = checkMoney({ amountMinor: item.amountMinor, currency: item.currency }, `${itemAt}.amountMinor`);
      if (moneyBad.length > 0) {
        itemsBad = true;
        out.push(...moneyBad);
      } else if (item.currency !== recon.currency) {
        itemsBad = true;
        out.push(
          finding(
            'close/bank-recon-currency-mismatch',
            `${itemAt}.currency`,
            `reconciling item ${item.id} is in ${item.currency}, account is ${recon.currency}`,
            'Reconcile each currency cash account independently.',
          ),
        );
      } else {
        itemsSum += BigInt(item.amountMinor);
      }

      const originMs = isoDay(item.originDay);
      if (originMs === null) {
        out.push(finding('close/bad-day', `${itemAt}.originDay`, `originDay "${item.originDay}" is not a real day`, 'Write YYYY-MM-DD.'));
      } else if (asOfMs !== null && isSafeWhole(maxAge) && maxAge >= 0) {
        const ageDays = (BigInt(asOfMs) - BigInt(originMs)) / DAY_MS;
        if (ageDays < 0n) {
          out.push(
            finding(
              'close/bank-recon-future-item',
              `${itemAt}.originDay`,
              `reconciling item ${item.id} originDay ${item.originDay} is after asOfDay ${recon.asOfDay}`,
              'Remove future-dated items from this period reconciliation.',
            ),
          );
        } else if (ageDays > BigInt(maxAge)) {
          staleItems++;
          out.push(
            finding(
              'close/bank-recon-stale-item',
              itemAt,
              `unreconciled item ${item.id} is ${ageDays} days old, exceeding SLA of ${maxAge} days`,
              'Investigate and clear or write off aged reconciling items before closing.',
            ),
          );
        }
      }
    }

    if (itemsBad) {
      summaries.push({ accountId: recon.accountId, currency: recon.currency, varianceMinor: 'unknown', staleItems });
      continue;
    }

    const adjustedBank = BigInt(recon.bankStatementBalanceMinor) + itemsSum;
    const variance = adjustedBank - BigInt(recon.cashLedgerBalanceMinor);
    summaries.push({ accountId: recon.accountId, currency: recon.currency, varianceMinor: String(variance), staleItems });
    if (variance !== 0n) {
      out.push(
        finding(
          'close/bank-recon-variance',
          at,
          `account ${recon.accountId} (${recon.currency}) has unexplained bank-to-ledger variance of ${variance}`,
          'Identify and book missing fees, deposits, or errors until varianceMinor is exactly 0.',
        ),
      );
    }
  }

  return summaries;
}

interface ParsedLockedPeriod {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly lockedAtMs: number;
}

function checkPeriodImmutability(
  period: AccountingPeriod,
  lockedPeriods: readonly LockedPeriod[],
  postings: readonly PeriodJournalPosting[],
  out: Finding[],
): void {
  const periodStart = isoDay(period.startDay);
  const periodEnd = isoDay(period.endDay);
  if (periodStart === null) out.push(finding('close/bad-day', 'period.startDay', 'not a real day', 'Write YYYY-MM-DD.'));
  if (periodEnd === null) out.push(finding('close/bad-day', 'period.endDay', 'not a real day', 'Write YYYY-MM-DD.'));
  if (periodStart !== null && periodEnd !== null && periodEnd < periodStart) {
    out.push(finding('close/bad-period-range', 'period', 'endDay is before startDay', 'Ensure startDay <= endDay.'));
  }

  const lockedById = new Map<string, ParsedLockedPeriod>();
  const parsedLocked: ParsedLockedPeriod[] = [];
  for (const [i, lp] of lockedPeriods.entries()) {
    const at = `lockedPeriods[${i}]`;
    const s = isoDay(lp.startDay);
    const e = isoDay(lp.endDay);
    const l = isoDay(lp.lockedAtDay);
    if (s === null) out.push(finding('close/bad-day', `${at}.startDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (e === null) out.push(finding('close/bad-day', `${at}.endDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (l === null) out.push(finding('close/bad-day', `${at}.lockedAtDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (s !== null && e !== null && e < s) {
      out.push(finding('close/bad-period-range', at, 'locked period endDay is before startDay', 'Fix period bounds.'));
    }
    if (lockedById.has(lp.id)) {
      out.push(finding('close/duplicate-locked-period', `${at}.id`, `locked period ${lp.id} is duplicated`, 'Keep period ids unique.'));
    } else if (s !== null && e !== null && l !== null) {
      const parsed: ParsedLockedPeriod = { id: lp.id, startMs: s, endMs: e, lockedAtMs: l };
      lockedById.set(lp.id, parsed);
      parsedLocked.push(parsed);
    }
  }

  const seenPostings = new Set<string>();
  for (const [i, post] of postings.entries()) {
    const at = `journalPostings[${i}]`;
    if (post.id.trim().length === 0) {
      out.push(finding('close/missing-posting-id', `${at}.id`, 'journal posting has no id', 'Assign a unique id.'));
    } else if (seenPostings.has(post.id)) {
      out.push(finding('close/duplicate-posting-id', `${at}.id`, `journal posting ${post.id} appears twice`, 'Keep ids unique.'));
    } else {
      seenPostings.add(post.id);
    }

    const moneyBad = [
      ...checkMoney({ amountMinor: post.debitMinor, currency: post.currency }, `${at}.debitMinor`),
      ...checkMoney({ amountMinor: post.creditMinor, currency: post.currency }, `${at}.creditMinor`),
    ];
    out.push(...moneyBad);
    if (moneyBad.length === 0) {
      if (post.debitMinor < 0 || post.creditMinor < 0) {
        out.push(finding('close/negative-journal-posting', at, 'posting has negative debit or credit', 'Use non-negative amounts.'));
      } else if (BigInt(post.debitMinor) !== BigInt(post.creditMinor)) {
        out.push(
          finding(
            'close/unbalanced-journal-posting',
            at,
            `journal posting ${post.id} debits (${post.debitMinor}) != credits (${post.creditMinor})`,
            'Balance debits and credits on every journal posting.',
          ),
        );
      }
    }

    const postingMs = isoDay(post.postingDay);
    const recordedMs = isoDay(post.recordedDay);
    if (postingMs === null) out.push(finding('close/bad-day', `${at}.postingDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (recordedMs === null) out.push(finding('close/bad-day', `${at}.recordedDay`, 'not a real day', 'Write YYYY-MM-DD.'));

    if (lockedById.has(post.periodId)) {
      out.push(
        finding(
          'close/locked-period-mutation',
          at,
          `posting ${post.id} targets locked period ${post.periodId}`,
          'Never post into a locked period; record an adjustment journal in an open period.',
        ),
      );
      continue;
    }

    if (postingMs === null) continue;
    const matchedLocked = parsedLocked.find((lp) => postingMs >= lp.startMs && postingMs <= lp.endMs);
    if (matchedLocked !== undefined) {
      const validAdjustment = post.isAdjustment === true && post.adjustsPeriodId === matchedLocked.id;
      if (!validAdjustment) {
        out.push(
          finding(
            'close/backdated-locked-period-posting',
            at,
            `posting ${post.id} is backdated to ${post.postingDay} inside locked period ${matchedLocked.id} without an open-period adjustment`,
            'Mark as an adjustment journal (isAdjustment: true, adjustsPeriodId) booked into an open period.',
          ),
        );
      }
      continue;
    }

    if (post.isAdjustment === true && post.adjustsPeriodId !== undefined && !lockedById.has(post.adjustsPeriodId)) {
      out.push(
        finding(
          'close/invalid-adjustment-target',
          `${at}.adjustsPeriodId`,
          `adjustment ${post.id} references unknown locked period ${post.adjustsPeriodId}`,
          'Reference an existing prior locked period id.',
        ),
      );
    }

    if (
      post.periodId === period.id &&
      periodStart !== null &&
      periodEnd !== null &&
      (postingMs < periodStart || postingMs > periodEnd) &&
      post.isAdjustment !== true
    ) {
      out.push(
        finding(
          'close/posting-outside-period',
          `${at}.postingDay`,
          `posting ${post.id} date ${post.postingDay} falls outside period ${period.id} (${period.startDay}..${period.endDay})`,
          'Post into the matching accounting period or mark a prior-period adjustment.',
        ),
      );
    }
  }
}

function checkRevenueSchedules(
  schedules: readonly RevenueSchedule[],
  allowDayProration: boolean,
  out: Finding[],
): void {
  const seenContracts = new Set<string>();

  for (const [i, sched] of schedules.entries()) {
    const at = `revenueSchedules[${i}]`;
    if (sched.contractId.trim().length === 0) {
      out.push(finding('close/missing-contract-id', `${at}.contractId`, 'schedule has no contractId', 'Name the contract.'));
    } else if (seenContracts.has(sched.contractId)) {
      out.push(
        finding(
          'close/duplicate-contract-id',
          `${at}.contractId`,
          `contract ${sched.contractId} appears more than once`,
          'Keep one revenue recognition schedule per contract.',
        ),
      );
    } else {
      seenContracts.add(sched.contractId);
    }

    const startMs = isoDay(sched.startDay);
    const endMs = isoDay(sched.endDay);
    if (startMs === null) out.push(finding('close/bad-day', `${at}.startDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (endMs === null) out.push(finding('close/bad-day', `${at}.endDay`, 'not a real day', 'Write YYYY-MM-DD.'));
    if (startMs !== null && endMs !== null && endMs < startMs) {
      out.push(finding('close/bad-period-range', at, 'contract endDay is before startDay', 'Ensure startDay <= endDay.'));
    }

    const totalBad = checkMoney({ amountMinor: sched.contractTotalMinor, currency: sched.currency }, `${at}.contractTotalMinor`);
    out.push(...totalBad);
    if (totalBad.length === 0 && sched.contractTotalMinor <= 0) {
      out.push(
        finding(
          'close/non-positive-contract-total',
          `${at}.contractTotalMinor`,
          `contract ${sched.contractId} total must be > 0`,
          'Store positive contract totals in minor units.',
        ),
      );
    }

    if (!isSafeWhole(sched.servicePeriodCount) || sched.servicePeriodCount < 1) {
      out.push(
        finding(
          'close/bad-service-period-count',
          `${at}.servicePeriodCount`,
          `servicePeriodCount (${String(sched.servicePeriodCount)}) must be a whole integer >= 1`,
          'Set the number of subscription or delivery periods in the contract term.',
        ),
      );
    }

    if (sched.periods.length === 0) {
      out.push(
        finding(
          'close/empty-recognition-schedule',
          `${at}.periods`,
          `contract ${sched.contractId} has no recognition periods`,
          'Allocate contractTotalMinor across the contract delivery periods.',
        ),
      );
      continue;
    }

    const seenPeriods = new Set<string>();
    let slicesBad = totalBad.length > 0 || sched.contractTotalMinor <= 0;
    let sumRecognized = 0n;
    const total = isSafeWhole(sched.contractTotalMinor) ? BigInt(sched.contractTotalMinor) : 0n;

    for (const [j, slice] of sched.periods.entries()) {
      const sliceAt = `${at}.periods[${j}]`;
      if (slice.periodId.trim().length === 0) {
        out.push(finding('close/missing-period-id', `${sliceAt}.periodId`, 'slice has no periodId', 'Name the period.'));
      } else if (seenPeriods.has(slice.periodId)) {
        out.push(
          finding(
            'close/duplicate-recognition-period',
            `${sliceAt}.periodId`,
            `period ${slice.periodId} is listed twice for contract ${sched.contractId}`,
            'Keep each accounting period unique in a revenue schedule.',
          ),
        );
      } else {
        seenPeriods.add(slice.periodId);
      }

      const sliceBad = checkMoney({ amountMinor: slice.recognizedMinor, currency: sched.currency }, `${sliceAt}.recognizedMinor`);
      if (sliceBad.length > 0) {
        slicesBad = true;
        out.push(...sliceBad);
        continue;
      }
      if (slice.recognizedMinor < 0) {
        slicesBad = true;
        out.push(
          finding(
            'close/negative-recognition-slice',
            `${sliceAt}.recognizedMinor`,
            `recognizedMinor (${slice.recognizedMinor}) cannot be negative`,
            'Use a separate credit memo or contract modification for reversals.',
          ),
        );
        continue;
      }

      sumRecognized += BigInt(slice.recognizedMinor);

      if (slice.deferredEndingMinor !== undefined) {
        const defBad = checkMoney(
          { amountMinor: slice.deferredEndingMinor, currency: sched.currency },
          `${sliceAt}.deferredEndingMinor`,
        );
        if (defBad.length > 0) {
          slicesBad = true;
          out.push(...defBad);
        } else if (slice.deferredEndingMinor < 0) {
          out.push(
            finding(
              'close/negative-deferred-balance',
              `${sliceAt}.deferredEndingMinor`,
              `deferredEndingMinor (${slice.deferredEndingMinor}) cannot be negative`,
              'Keep remaining deferred revenue >= 0.',
            ),
          );
        } else if (!slicesBad && sumRecognized + BigInt(slice.deferredEndingMinor) !== total) {
          out.push(
            finding(
              'close/deferred-balance-drift',
              `${sliceAt}.deferredEndingMinor`,
              `cumulative recognized (${sumRecognized}) + deferred (${slice.deferredEndingMinor}) != contract total (${total})`,
              'Maintain exact conservation: cumulative recognized + remaining deferred === contractTotalMinor.',
            ),
          );
        }
      }
    }

    if (slicesBad || !isSafeWhole(sched.servicePeriodCount) || sched.servicePeriodCount < 1) continue;

    if (sumRecognized !== total) {
      out.push(
        finding(
          'close/revenue-schedule-sum-mismatch',
          `${at}.periods`,
          `sum of recognized periods (${sumRecognized}) does not equal contractTotalMinor (${total})`,
          'Ensure recognized period slices sum exactly to contractTotalMinor with zero rounding drift.',
        ),
      );
    }

    if (sched.servicePeriodCount > 1) {
      if (sched.recognitionMethod === 'point_in_time') {
        out.push(
          finding(
            'close/premature-upfront-recognition',
            `${at}.recognitionMethod`,
            `multi-period contract ${sched.contractId} (${sched.servicePeriodCount} periods) cannot use point_in_time recognition`,
            'Recognize multi-period subscriptions ratably or by verified delivery milestones over the term.',
          ),
        );
        continue;
      }

      const fullUpfrontIndex = sched.periods.findIndex((s) => BigInt(s.recognizedMinor) === total);
      if (fullUpfrontIndex !== -1) {
        out.push(
          finding(
            'close/premature-upfront-recognition',
            `${at}.periods[${fullUpfrontIndex}]`,
            `contract ${sched.contractId} recognizes 100% (${total}) in a single period across ${sched.servicePeriodCount} service periods`,
            'Defer unearned revenue and amortize it across the full service term.',
          ),
        );
        continue;
      }

      if (sched.recognitionMethod === 'ratable') {
        if (sched.periods.length < sched.servicePeriodCount) {
          out.push(
            finding(
              'close/incomplete-recognition-schedule',
              `${at}.periods`,
              `ratable schedule has ${sched.periods.length} periods for a ${sched.servicePeriodCount}-period contract`,
              'Spread recognition across every service period in the contract term.',
            ),
          );
        }
        const n = BigInt(sched.servicePeriodCount);
        const maxPerPeriod = allowDayProration
          ? (total * 31n + n * 28n - 1n) / (n * 28n) + 1n
          : (total + n - 1n) / n;
        for (const [j, slice] of sched.periods.entries()) {
          if (BigInt(slice.recognizedMinor) > maxPerPeriod) {
            out.push(
              finding(
                'close/premature-upfront-recognition',
                `${at}.periods[${j}]`,
                `period ${slice.periodId} recognizes ${slice.recognizedMinor}, exceeding ratable cap ${maxPerPeriod}`,
                'Allocate ratable recognition evenly across service periods without front-loading.',
              ),
            );
            break;
          }
        }
      }
    }
  }
}

/** Verifies period-close integrity and revenue recognition conservation deterministically. */
export function evaluateRevenueClose(input: RevenueCloseInput): RevenueCloseReport {
  const out: Finding[] = [];
  if (!isSafeWhole(input.policy.maxUnreconciledAgeDays) || input.policy.maxUnreconciledAgeDays < 0) {
    out.push(
      finding(
        'close/bad-policy',
        'policy.maxUnreconciledAgeDays',
        'maxUnreconciledAgeDays must be a whole integer >= 0',
        'Set a non-negative reconciling item age SLA in days.',
      ),
    );
  }

  const trialBalanceByCurrency = checkTrialBalance(input.trialBalance, out);
  const bankReconSummary = checkBankReconciliations(input.bankReconciliations, input.policy.maxUnreconciledAgeDays, out);
  checkPeriodImmutability(input.period, input.lockedPeriods, input.journalPostings, out);
  checkRevenueSchedules(input.revenueSchedules, input.policy.allowDayProration === true, out);

  return {
    schema: REVENUE_CLOSE_SCHEMA,
    ok: out.length === 0,
    periodId: input.period.id,
    trialBalanceByCurrency,
    bankReconSummary,
    checkedPostings: input.journalPostings.length,
    checkedSchedules: input.revenueSchedules.length,
    findings: out,
  };
}
