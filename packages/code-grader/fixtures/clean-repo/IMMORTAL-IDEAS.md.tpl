# Immortal ideas and scar ledger

## 2026-11-20 SCAR-1: CSV export ran a formula
A cell starting with = ran as a formula in a spreadsheet. Guarded in export-csv; regression test names SCAR-1.

## 2026-12-01 SCAR-2: replayed POST created two orders
A retried POST without an Idempotency-Key created a duplicate. Writes now require the key; test names SCAR-2.
