# finops-os: budgets, ledgers and bank days, checked

Money is whole minor units with a currency beside it, and sums use whole-number arithmetic with no float anywhere. The same input
gives the same answer. No network, model or account.

```
node bin/siso.ts finops budget --config budget.json [--now 2026-01-01T00:00:00Z]
node bin/siso.ts finops ledger --config ledger.json
node bin/siso.ts finops reconcile --config day.json
node bin/siso.ts finops harness --config harness.json
node bin/siso.ts finops tax --config tax.json
node bin/siso.ts finops close --config close.json
node bin/siso.ts finops daily --config calls.json
```

Exit 0 is clean (`WARN` included), 1 has findings, or a budget at `THROTTLE` or `HARD_STOP`, 2 is bad usage. `--json` prints
`siso.finops/1`, `siso.money-harness/1` (`harness`), `siso.tax-einvoice/1` (`tax`), or `siso.revenue-close/1` (`close`).

In code: `import { evaluateBudget, dailyBudget, checkLedger, reconcileDay, runAdversarialMoneyHarness, evaluateIdiotIndex, evaluateTaxEinvoiceBatch, evaluateRevenueClose } from '../finops-os/index.ts'`.

## budget

`evaluateBudget(policy, readings, nowMs, { previous, reservedMinor })` answers `OK`, `WARN`, `THROTTLE` or `HARD_STOP` with reasons.

- It stops **before** the cap: spend that would land within `reactionMs` at the current rate counts as spent.
- It warns on the share of the cap, on the burn rate, and on `egress_pct`, the share of spend that is data leaving.
- Pass the last level as `previous`: a `HARD_STOP` holds until a person or a new period clears it.
- A bad reading or policy is a `HARD_STOP`, and an old meter is a `THROTTLE`. Neither reads as zero spend.

It decides; it does not switch anything off. Call it from the job that can.

## The breaker inside a running app

The app library (`foundation.js`) ships this as the plug `spend-breaker`. It needs `ports.sql` and the tables from `schema()`.

```ts
setBudget(ports, { scope: 'tenant-7', capMinor: 50_000, currency: 'USD', startsAt, endsAt, setBy: owner });

// Before the call, in a transaction: the most it can cost. Throws `Refused` when it may not run.
app.run('spend', { phase: 'before', id, scope: 'tenant-7', kind: 'model', amountMinor: 120, currency: 'USD', wallet });
// After it, in the transaction that debits the wallet: what it did cost. 0 gives the money back.
app.run('spend', { phase: 'after', id, amountMinor: 87 });
```

- A scope needs a budget, a prepaid `wallet: () => ({ availableMinor, currency })`, or both. With neither, nothing may be spent.
- What was allowed counts as spent until it is settled, so calls running at once cannot spend the same money twice. A job that died
  keeps its money held until you settle it with 0; the app's record lists those after an hour.
- No store, no budget, a budget for another time, another currency, or a wallet that cannot be read all stop the call.
- `budgetReport(ports, scope)` gives the level, for a screen or for choosing a cheaper model at `THROTTLE`.

An app that does not want it: `createFoundation(ports, { off: ['spend-breaker'] })`. Its record then says that it is switched off.

## daily provider ceiling

`dailyBudget({ limit, what, code })` is the backstop in front of a metered provider (voice, ID checks, model calls, SMS). Call
`admit(units, key?)` **before** the paid request: past today's `limit` it throws `BudgetExceeded` (`status` 429, your `code`), so a
retry loop or stuck queue is refused before it costs anything. A `key` admitted today is free (the provider's own idempotent
session), a refusal counts nothing, and the count starts again at 00:00 UTC. The ceiling is per process: run one per host.

Before you set a limit, replay a call log through it: `siso finops daily --config calls.json`, where `calls.json` is
`{ "limit", "what", "code", "calls": [{ "atMs", "units", "key"? }] }`. It prints what each UTC day admitted and every call it
would have refused, and exits 1 when it refuses any.

## ledger

Every amount needs an ISO 4217 code and a whole number of minor units. Each entry balances in each currency by itself. A rate is text
(`"1.0842"`) with a time and a source; one older than `maxAgeSeconds`, or from after the conversion, is refused. Conversions are worked
out again exactly, rounded once, half to even, and must agree to the last unit. `convertMinor` does the same sum for your code.

## reconcile

One bank day against the ledger, joined by settlement id and never by guess. It names a drift of one unit, a settlement that appears
twice on either side, a line on one side only, a closing balance that does not add up, and an opening balance that is not yesterday's
closing one. A booked payment may wait `maxDaysInTransit` days for the bank and is then a finding. `invoices` must count on from
`invoicesAfter` with no gap and no repeat; a cancelled invoice keeps its number.

## tax (`siso.tax-einvoice/1`)

`evaluateTaxEinvoiceBatch(input)` checks indirect-tax and e-invoicing invariants in exact integer minor units across public regimes (`VN` MST, `UK` GB VAT, `EU` VAT, `SG` GST/UEN, `US` EIN, or custom patterns):

- Exact integer line totals and statutory tax rounding (`roundTaxMinor`, `half-even` or `half-up`, line- or invoice-level), with subtotal/tax/gross conservation.
- Gap-free, duplicate-free sequential numbering per series (`seriesAfter`).
- Immutability of previously issued documents (`priorIssued`): forbids in-place edits, deletions, or status voids without a linked `credit_note` referencing `creditNoteOf`, and caps total credits at the original invoice gross.
- Mandatory e-invoice proofs (`authorityCode`, `signedXmlHash`, `submissionReceiptId`) under mandatory e-invoice regimes such as `VN` or when `policy.mandatoryEinvoice` is enabled.

## close (`siso.revenue-close/1`)

`evaluateRevenueClose(input)` verifies period-close and revenue-recognition integrity deterministically:

- Balanced trial balance per currency independently (exact `BigInt` sums) and explicit detection of cross-currency balance mixing.
- Zero-delta bank-statement vs cash-ledger reconciliation with per-item age SLA enforcement.
- Closed-period immutability: rejects direct postings into locked periods and backdated entries unless booked as an adjustment journal (`isAdjustment`, `adjustsPeriodId`) in an open period.
- Deferred-revenue and accrual schedule sum conservation (`sum(recognizedMinor) === contractTotalMinor`), running deferred-balance conservation, and zero premature upfront recognition on multi-period subscriptions.

## Test

`TZ=UTC node --test packages/finops-os/*.test.ts` runs each check on clean inputs and planted faults.
