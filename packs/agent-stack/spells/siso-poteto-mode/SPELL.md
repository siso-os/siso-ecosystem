---
name: siso-poteto-mode
school: transmutation
tier: T2-high
description: Fix one bug or regression end to end. Reproduce on a failing assertion, isolate root cause, apply the smallest fix, and prove on a real artifact tier.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# siso-poteto-mode

One defect per cast. No drive-by refactors, no second bug in the same PR.

## Reagents (check before casting)

- Exact failing reproduction target (file, symbol, or failing CI log).
- Repo root in `$FLEET` with `INVARIANTS.json` and `mutants.json`.
- Missing repro or missing oracle -> stop and exit with evidence; never guess a fix.

## 1. Reproduce red

Write or run the failing case first and observe a non-zero exit on an assertion.

```sh
node --test --test-name-pattern "<case>" <file>.test.ts ; echo "exit=$?"
```

A timeout, missing binary, or skipped test is not a reproduction.

## 2. Isolate root cause

Trace causality to the broken invariant or line, not the surface symptom. Check for repeat fixes inside 30 days:

```sh
git log --oneline -S "<symbol>" -- <path> | head
git log --since=30.days --oneline --grep "<symbol>" | head
```

If this area was patched inside 30 days, state explicitly what symptom the prior fix missed.

## 3. Smallest transmutation

- Fewest lines that remove the root cause.
- Zero suppressions (`@ts-ignore`, `.skip`, `retry:`, test sleeps).
- Inject clocks; never call `Date.now()` or sleep to stabilize timing.
- Third-party site quirks go in their adapter with `// Bug #<id>:` referencing `bugs.json`.

## 4. Counterspell (real artifact proof + pass^3)

Only real tiers count as proof (`fake` stand-ins are loop helpers only):

| Tier | Target | Counts as proof |
|---|---|---|
| `fake` | in-memory mocks, fakeDb | No |
| `pglite` | in-process WASM PG16 | Yes (SQL inner loop) |
| `pg16` | real Postgres 16 | Yes (SQL, triggers, money, release) |
| `browser` | real headless browser | Yes (UI and flows) |
| `recording` | recorded live/rehearsal run | Yes (adapters; synthetic fails) |

Verify mutant kill and pass^3 determinism:

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/packages/truth/bin/siso-ach-mutate.ts" --repo "$FLEET" --invariants INVARIANTS.json --mutants mutants.json --only <MUTANT-ID>
for i in 1 2 3; do node --test <file>.test.ts || exit 1; done
```

## 5. Escalation to Cantrip

If this defect class has occurred twice, encode a deterministic lint/AST wall or regression gate in the same PR so future agents cannot re-introduce it.
