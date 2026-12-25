---
name: blast-radius
school: divination
tier: T1-ritual
description: Trace non-obvious downstream breakage beyond a diff and prove the load-bearing safety fact by executing real code rather than writing prose.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# blast-radius

Grep lists direct callers in a second; that is not the job. Find what breaks across hidden seams and prove the single fact that makes the change safe by running real code.

## 1. Evidence ladder (climb as far as cheap; state where you stopped)

1. Assertion in prose (zero weight alone).
2. Exact `file:line` citation in app or pinned dependency source.
3. Step-by-step execution trace ruling out the failure path.
4. Executed probe importing the real shipped module and failing loud if wrong.
5. Reproduced behavior inside the running application.

## 2. Execution protocol

1. **Read the full change:** inspect the diff, added/removed/renamed symbols, and implicit behavior shifts.
2. **Isolate the load-bearing safety fact:** most risky-looking diffs hinge on one invariant (e.g., cache eviction only drops expired keys). Spend effort proving or disproving that single fact rather than listing speculative maybes.
3. **Trace past grep:** inspect pinned dependency source, local patches, lifecycle order (microtasks, teardown, hooks), wire/JSON contracts, DB columns, cross-language readers, feature flags, and callers 2-3 hops downstream.
4. **Separate confirmed risks from cleared paths:** every risk needs `file:line`, likelihood, blast impact, and a concrete repro. Cleared checks go in their own section; a zero-hit search still counts as evidence.
5. **Run the proof:** execute a minimal probe against the real code path and capture stdout/exit code. For wide architectural diffs, fan out via `arena` across multiple model families.

```sh
git diff --stat origin/main...HEAD
node --test <minimal-blast-radius-probe.test.ts>
```

## 3. Required output contract

- **Behavioral delta:** what changed, including implicit side effects.
- **Load-bearing safety fact:** exact statement, highest ladder step reached (1-5), and executed command output (or `UNPROVEN`).
- **Confirmed risks:** `file:line`, failure mode, probability/severity, and proof output.
- **Cleared hypotheses:** checked seams and why they hold.
- **Pre-merge gate:** cheapest regression test or probe script to commit.
