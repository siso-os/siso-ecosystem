// Ledger entries in more than one currency. Amounts are whole minor units with a currency beside them; a rate is decimal text
// with a time and a source; a conversion is worked out again exactly and must agree to the last unit.
import { checkMoney, finding, minorDigits, sumMinor } from './finding.ts';
import type { Finding, Money } from './finding.ts';

/** One unit of `base` costs `rate` units of `quote`. The rate is text, `"1.0842"`, because a float has already lost it. */
export interface FxQuote {
  readonly id: string;
  readonly base: string;
  readonly quote: string;
  readonly rate: string;
  readonly asOfMs: number;
  readonly source: string;
}
export interface LedgerLine extends Money {
  readonly account: string;
}
export interface Conversion {
  readonly quoteId: string;
  readonly from: Money;
  readonly to: Money;
}
export interface LedgerEntry {
  readonly id: string;
  readonly atMs: number;
  readonly lines: readonly LedgerLine[];
  readonly conversion?: Conversion;
}
export interface FxPolicy {
  readonly maxAgeSeconds: number;
}

const RATE = /^(\d{1,12})(?:\.(\d{1,12}))?$/;

export function checkQuote(q: FxQuote, at: string): Finding[] {
  const out: Finding[] = [];
  for (const side of [q.base, q.quote])
    if (typeof side !== 'string' || minorDigits(side) === null)
      out.push(finding('money/unknown-currency', at, `${side} is not an ISO 4217 code`, 'Name both currencies of the pair.'));
  if (typeof q.rate !== 'string')
    out.push(
      finding(
        'fx/float-rate',
        at,
        'the rate is a number, so its last digits are already lost',
        'Keep the rate as the text the provider sent.',
      ),
    );
  else if (!RATE.test(q.rate) || /^[0.]+$/.test(q.rate))
    out.push(finding('fx/bad-rate', at, 'the rate is not a decimal above zero', 'Use plain digits, such as "1.0842".'));
  if (!Number.isSafeInteger(q.asOfMs)) out.push(finding('fx/no-time', at, 'the quote has no time', 'Store when the provider set it.'));
  if (typeof q.source !== 'string' || q.source === '')
    out.push(finding('fx/no-source', at, 'the quote names no source', 'Store who gave the rate.'));
  return out;
}

/** Why a quote may not be used at `atMs`, or nothing. A quote from after the conversion is refused as well. */
export function checkFreshness(q: FxQuote, atMs: number, policy: FxPolicy, at: string): Finding[] {
  if (!Number.isSafeInteger(policy.maxAgeSeconds) || policy.maxAgeSeconds <= 0)
    return [finding('fx/bad-policy', at, 'maxAgeSeconds is not a whole number above 0', 'Set how old a rate may be.')];
  if (!(q.asOfMs <= atMs))
    return [finding('fx/future-rate', at, `quote ${q.id} is from after the conversion`, 'Use the rate that was in force at the time.')];
  if (atMs - q.asOfMs > policy.maxAgeSeconds * 1_000)
    return [
      finding(
        'fx/stale-rate',
        at,
        `quote ${q.id} is ${Math.ceil((atMs - q.asOfMs) / 1_000)} seconds old; the limit is ${policy.maxAgeSeconds}`,
        'Fetch a new quote, and do not convert until one arrives.',
      ),
    ];
  return [];
}

/** Converts exactly and rounds once, half to even. Works in both directions of the pair; null when the pair does not fit. */
export function convertMinor(from: Money, to: string, q: FxQuote): bigint | null {
  const parts = RATE.exec(q.rate),
    fromDigits = minorDigits(from.currency),
    toDigits = minorDigits(to);
  const forward = q.base === from.currency && q.quote === to;
  if (parts === null || fromDigits === null || toDigits === null || !(forward || (q.quote === from.currency && q.base === to))) return null;
  const fraction = parts[2] ?? '',
    rate = BigInt(`${parts[1] ?? '0'}${fraction}`),
    scale = 10n ** BigInt(fraction.length);
  if (rate === 0n) return null;
  const top = BigInt(from.amountMinor) * 10n ** BigInt(toDigits) * (forward ? rate : scale),
    bottom = 10n ** BigInt(fromDigits) * (forward ? scale : rate);
  const size = top < 0n ? -top : top,
    whole = size / bottom,
    twice = (size % bottom) * 2n;
  const rounded = whole + (twice > bottom || (twice === bottom && whole % 2n === 1n) ? 1n : 0n);
  return top < 0n ? -rounded : rounded;
}

/** Checks a whole ledger: every amount, the balance of each entry in each currency, and every conversion. */
export function checkLedger(entries: readonly LedgerEntry[], quotes: readonly FxQuote[], policy: FxPolicy): Finding[] {
  const out: Finding[] = quotes.flatMap((q, i) => checkQuote(q, `quotes[${i}]`)),
    broken = new Set(quotes.filter((q) => checkQuote(q, '').length > 0).map((q) => q.id));
  for (const [i, q] of quotes.entries())
    if (quotes.findIndex((x) => x.id === q.id) !== i)
      out.push(finding('fx/quote-id-reused', `quotes[${i}]`, `two quotes are called ${q.id}`, 'Give every quote its own id.'));
  for (const [i, e] of entries.entries()) {
    const at = `entries[${i}]`,
      bad = e.lines.flatMap((l, j) => checkMoney(l, `${at}.lines[${j}]`));
    out.push(...bad);
    if (entries.findIndex((x) => x.id === e.id) !== i)
      out.push(finding('ledger/entry-id-reused', at, `entry ${e.id} is written twice`, 'Give every entry its own id and post it once.'));
    if (e.lines.length < 2) out.push(finding('ledger/one-sided', at, 'an entry needs at least two lines', 'Post both sides.'));
    if (bad.length === 0) {
      for (const currency of new Set(e.lines.map((l) => l.currency))) {
        const off = sumMinor(e.lines.filter((l) => l.currency === currency).map((l) => l.amountMinor));
        if (off !== 0n)
          out.push(
            finding(
              'ledger/unbalanced',
              at,
              `its ${currency} lines are off by ${off}`,
              'Balance each currency by itself; post conversions through an exchange account.',
            ),
          );
      }
      const used = new Set(e.lines.map((l) => l.currency));
      if (used.size > 1 && e.conversion === undefined)
        out.push(
          finding('fx/no-conversion', at, `it moves ${[...used].join(' and ')} and names no quote`, 'Record the conversion and its quote.'),
        );
    }
    if (e.conversion !== undefined) {
      out.push(...checkConversion(e, e.conversion, quotes, broken, policy, `${at}.conversion`));
      // Lines that are not money yet are named above; matching them here would only say it twice.
      if (bad.length === 0) out.push(...notPosted(e, e.conversion, `${at}.conversion`));
    }
  }
  return out;
}

function checkConversion(
  e: LedgerEntry,
  c: Conversion,
  quotes: readonly FxQuote[],
  broken: ReadonlySet<string>,
  policy: FxPolicy,
  at: string,
): Finding[] {
  const bad = [...checkMoney(c.from, `${at}.from`), ...checkMoney(c.to, `${at}.to`)],
    quote = quotes.find((q) => q.id === c.quoteId);
  if (quote === undefined)
    return [...bad, finding('fx/no-quote', at, `quote ${c.quoteId} is not on record`, 'Store the quote with the entry.')];
  if (bad.length > 0 || broken.has(quote.id)) return bad;
  const out = checkFreshness(quote, e.atMs, policy, at),
    want = convertMinor(c.from, c.to.currency, quote);
  if (want === null)
    out.push(finding('fx/wrong-pair', at, `quote ${quote.id} is ${quote.base}/${quote.quote}`, 'Use a quote for these two currencies.'));
  else if (want !== BigInt(c.to.amountMinor))
    out.push(
      finding(
        'fx/wrong-amount',
        at,
        `it should give ${want} ${c.to.currency}, not ${c.to.amountMinor}`,
        'Convert with whole numbers and round once, half to even.',
      ),
    );
  return out;
}

/** The two amounts of a conversion must be amounts the entry really moves. */
const notPosted = (e: LedgerEntry, c: Conversion, at: string): Finding[] =>
  [c.from, c.to]
    .filter((side) => !e.lines.some((l) => l.currency === side.currency && Math.abs(l.amountMinor) === Math.abs(side.amountMinor)))
    .map((side) =>
      finding(
        'fx/not-posted',
        at,
        `no line of the entry moves ${side.amountMinor} ${side.currency}`,
        'Post the amounts that were converted.',
      ),
    );
