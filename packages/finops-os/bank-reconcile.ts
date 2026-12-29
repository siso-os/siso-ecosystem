// One day's bank statement against the ledger, to the last minor unit. Nothing is matched by guess: a settlement id joins the
// two sides, and every line left over, doubled or a unit out is named.
import { isoDay } from '../contract/contract.api.ts';
import { checkMoney, finding, sumMinor } from './finding.ts';
import type { Finding, Money } from './finding.ts';

export interface StatementLine extends Money {
  readonly settlementId: string;
}
export interface BankStatement {
  /** `YYYY-MM-DD`, in the bank's time zone. */
  readonly day: string;
  readonly currency: string;
  readonly openingMinor: number;
  readonly closingMinor: number;
  readonly lines: readonly StatementLine[];
}
export interface BookedPayment extends Money {
  readonly entryId: string;
  readonly settlementId: string;
  readonly day: string;
}
export interface Invoice {
  readonly series: string;
  readonly number: number;
}
export interface ReconcileInput {
  readonly statement: BankStatement;
  /** Payments still open: those booked this day and those the bank had not shown before. */
  readonly booked: readonly BookedPayment[];
  /** Yesterday's closing balance, when there is one. */
  readonly previousClosingMinor?: number;
  /** How many days a booked payment may wait for the bank. 0 means it must be on this statement. */
  readonly maxDaysInTransit: number;
}
export interface ReconcileReport {
  readonly ok: boolean;
  readonly matched: number;
  /** Booked payments still inside their waiting time. They are not errors, and not money in the bank. */
  readonly inTransit: readonly string[];
  /** Bank movement minus the matched ledger movement. Anything but 0 is unexplained money. */
  readonly driftMinor: string;
  readonly findings: readonly Finding[];
}

const repeats = (ids: readonly string[]): string[] => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
const DAY = 86_400_000;

export function reconcileDay(input: ReconcileInput): ReconcileReport {
  const { statement: s, booked } = input,
    out: Finding[] = [],
    day = isoDay(s.day);
  out.push(
    ...checkMoney({ amountMinor: s.openingMinor, currency: s.currency }, 'statement.opening'),
    ...checkMoney({ amountMinor: s.closingMinor, currency: s.currency }, 'statement.closing'),
  );
  if (day === null) out.push(finding('bank/bad-day', 'statement.day', 'it is not a real day', 'Write YYYY-MM-DD.'));
  if (!Number.isSafeInteger(input.maxDaysInTransit) || input.maxDaysInTransit < 0)
    out.push(finding('bank/bad-policy', 'maxDaysInTransit', 'it is not a whole number from 0', 'Set the days your bank needs, such as 2.'));
  if (input.previousClosingMinor !== undefined)
    out.push(...checkMoney({ amountMinor: input.previousClosingMinor, currency: s.currency }, 'previousClosing'));
  for (const [i, l] of s.lines.entries()) out.push(...checkMoney(l, `statement.lines[${i}]`));
  for (const [i, b] of booked.entries()) {
    out.push(...checkMoney(b, `booked[${i}]`));
    if (isoDay(b.day) === null) out.push(finding('bank/bad-day', `booked[${i}].day`, 'it is not a real day', 'Write YYYY-MM-DD.'));
  }
  for (const [side, ids] of [
    ['statement', s.lines.map((l) => l.settlementId)],
    ['booked', booked.map((b) => b.settlementId)],
  ] as const)
    if (ids.includes(''))
      out.push(
        finding(
          'bank/no-settlement-id',
          side,
          'a line has no settlement id, so it cannot be matched',
          'Store the id the payment provider or bank gives.',
        ),
      );
  // Sums over input that is not whole money would only hide what is wrong with it.
  if (out.length > 0) return { ok: false, matched: 0, inTransit: [], driftMinor: 'unknown', findings: out };

  const moved = sumMinor(s.lines.map((l) => l.amountMinor)),
    gap = BigInt(s.closingMinor) - BigInt(s.openingMinor) - moved;
  if (gap !== 0n)
    out.push(
      finding(
        'bank/statement-does-not-add-up',
        'statement',
        `opening plus lines misses closing by ${gap}`,
        'Fetch the statement again: a line is missing or doubled.',
      ),
    );
  if (input.previousClosingMinor !== undefined && input.previousClosingMinor !== s.openingMinor)
    out.push(
      finding(
        'bank/opening-mismatch',
        'statement.opening',
        `it is not the last closing balance; they differ by ${BigInt(s.openingMinor) - BigInt(input.previousClosingMinor)}`,
        'Find the statement in between.',
      ),
    );
  for (const id of repeats(s.lines.map((l) => l.settlementId)))
    out.push(
      finding(
        'bank/duplicate-settlement',
        `statement.${id}`,
        'the bank shows this settlement more than once',
        'Ask the bank or provider whether it paid twice.',
      ),
    );
  for (const id of repeats(booked.map((b) => b.settlementId)))
    out.push(
      finding(
        'ledger/duplicate-settlement',
        `booked.${id}`,
        'the ledger books this settlement more than once',
        'Reverse the second entry, and make the settlement id unique.',
      ),
    );
  for (const id of repeats(booked.map((b) => b.entryId)))
    out.push(finding('ledger/duplicate-entry', `booked.${id}`, 'two payments carry this entry id', 'Give every entry its own id.'));

  const inTransit: string[] = [];
  let matched = 0,
    drift = moved;
  for (const [i, l] of s.lines.entries()) {
    if (l.currency !== s.currency)
      out.push(
        finding(
          'bank/wrong-currency',
          `statement.lines[${i}]`,
          `it is in ${l.currency} on a ${s.currency} account`,
          'Reconcile each currency account by itself.',
        ),
      );
    if (!booked.some((x) => x.settlementId === l.settlementId))
      out.push(
        finding(
          'bank/not-in-ledger',
          `statement.${l.settlementId}`,
          `the bank moved ${l.amountMinor} ${l.currency} that nobody booked`,
          'Find what it was for and book it.',
        ),
      );
  }
  for (const b of booked) {
    const line = s.lines.find((x) => x.settlementId === b.settlementId),
      at = `booked.${b.settlementId}`;
    if (line === undefined) {
      const waited = ((day ?? 0) - (isoDay(b.day) ?? 0)) / DAY;
      if (waited < 0)
        out.push(finding('ledger/future-payment', at, `it is booked on ${b.day}, after this statement`, 'Leave it for its own day.'));
      else if (waited >= input.maxDaysInTransit)
        out.push(
          finding(
            'ledger/not-in-bank',
            at,
            `booked ${b.amountMinor} ${b.currency} on ${b.day} and the bank has not shown it`,
            'Ask the provider where it is, or reverse the entry.',
          ),
        );
      else inTransit.push(b.settlementId);
      continue;
    }
    drift -= BigInt(b.amountMinor);
    const off = BigInt(line.amountMinor) - BigInt(b.amountMinor);
    if (line.currency !== b.currency)
      out.push(finding('ledger/wrong-currency', at, `the bank says ${line.currency}, the ledger ${b.currency}`, 'Correct the entry.'));
    if (off === 0n) matched++;
    else
      out.push(
        finding(
          'ledger/amount-drift',
          at,
          `the bank moved ${off} more than the ledger says`,
          'Book the missing part, such as a fee, as its own line. Never edit the total.',
        ),
      );
  }
  return { ok: out.length === 0, matched, inTransit, driftMinor: String(drift), findings: out };
}

/** Each series must count on from `after` with no number missing or used twice. A cancelled invoice keeps its number. */
export function checkInvoiceSequence(invoices: readonly Invoice[], after: Readonly<Record<string, number>> = {}): Finding[] {
  const out: Finding[] = [],
    whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 1,
    bySeries = new Map<string, number[]>();
  for (const [i, v] of invoices.entries()) {
    if (whole(v.number)) bySeries.set(v.series, [...(bySeries.get(v.series) ?? []), v.number]);
    else out.push(finding('invoice/bad-number', `invoices[${i}]`, 'its number is not a whole number from 1', 'Count 1, 2, 3.'));
  }
  for (const [series, numbers] of bySeries) {
    const sorted = numbers.toSorted((a, b) => a - b),
      at = `invoices.${series}`;
    let last = Object.hasOwn(after, series) ? (after[series] ?? 0) : 0;
    for (const n of sorted) {
      if (n <= last)
        out.push(
          finding(
            'invoice/number-reused',
            at,
            `number ${n} was already used`,
            'Give each invoice the next free number inside one database step.',
          ),
        );
      else if (n > last + 1)
        out.push(
          finding(
            'invoice/gap',
            at,
            n === last + 2 ? `number ${last + 1} is missing` : `numbers ${last + 1} to ${n - 1} are missing`,
            'Find the missing invoice. A cancelled one stays on file with its number.',
          ),
        );
      last = Math.max(last, n);
    }
  }
  return out;
}
