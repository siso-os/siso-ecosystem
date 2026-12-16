---
name: siso-poteto-mode
description: Fix one bug or task end to end - reproduce it, find the root cause, make the smallest clean fix, and prove it on a real artifact (Postgres 16, a real browser, or a recorded real night), never on a fake-tier pass. Use for any single bug, regression, flaky test or red check.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-poteto-mode

One task. No drive-by refactors, no second bug in the same PR.

## 1. Reproduce

Write the failing case first and watch it go red for the reported reason.

```sh
node --test --test-name-pattern "<case>" <file>.test.ts ; echo "exit=$?"   # must be non-zero, on an assertion
```

A timeout, a missing command or a skipped test is not a repro. If it will not reproduce,
record what you ran and stop; do not fix a guess.

## 2. Root cause

Ask "why" until the answer is a line of code or a missing invariant, not a symptom.
Check whether it was fixed before:

```sh
git log --oneline -S "<symbol>" -- <path> | head
git log --since=30.days --oneline --grep "<symbol>" | head      # the same area fixed again inside 30 days
```

If it was, the earlier fix treated a symptom. Say so in the PR.

## 3. Smallest clean fix

- Fewest lines that remove the cause. No suppression (`@ts-ignore`, `.skip`, `retry:`, test sleeps).
- A third-party site quirk is fixed in its adapter with `// Bug #<id>:` naming the `bugs.json` entry.
- Inject the clock; never add `Date.now()` or a sleep to make timing pass.

## 4. Prove on a real artifact

Every test declares a tier. Only real tiers count as proof.

| Tier | What it runs against | Counts as proof |
|---|---|---|
| `fake` | in-memory stand-ins, `fakeDb`, mocked fetch | **No.** Useful as a loop, never as the proof |
| `pglite` | PGlite (WASM Postgres 16) in-process | Yes, for SQL logic in the inner loop |
| `pg16` | real Postgres 16 | Yes, for SQL, triggers, money; the release proof |
| `browser` | a real browser on the built app (Playwright, agent-browser) | Yes, for UI and flows |
| `recording` | a recorded real night, provenance `live-show` or `rehearsal` | Yes, for site adapters; `synthetic` does not count |

`packages/truth/bin/siso-truth-score.ts` enforces the first row: a `fake`-tier kill never counts.
Then show the test can fail and does not flake:

```sh
FLEET="${FLEET:-$PWD}"     # this repo's root
node "$FLEET/packages/truth/bin/siso-ach-mutate.ts" --repo "$FLEET" --invariants INVARIANTS.json --mutants mutants.json --only <MUTANT-ID>
for i in 1 2 3; do node --test <file>.test.ts || exit 1; done     # pass^3: every run green
```

Planted-bug bar: with the fix reverted (or disarmed) the test is RED; with it, GREEN twice.
`pass^k`: all 3 runs pass, and each run's node:test summary shows 0 skipped, 0 todo and every test passing. `pass@k` (any one passes) is never a gate.

## 5. Hand back

One PR, one cause. The body says:

- the repro command and its red output (one line),
- the root cause in one sentence,
- the tier the proof ran on and the planted-bug result,
- what was not checked.

## Stop and ask only for

A physical step, money, or a message sent as a person. Everything else: decide, write it down, keep it reversible.
