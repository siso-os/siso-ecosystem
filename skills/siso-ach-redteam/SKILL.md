---
name: siso-ach-redteam
description: Measure how many realistic faults a test suite really kills, ACH style - plant risk-guided mutants from human-owned invariants in INVARIANTS.json, drop equivalent mutants with a comment-stripped diff and an executable equivalence test, count kills only on real-tier tests, and have a second model family plant blind. Use on money, auth, on-air and migration code, or when a kill rate is quoted.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-ach-redteam

Based on Meta's mutation-guided LLM test generation (ACH, FSE 2025). Random operator mutants
measure syntax; risk-guided mutants measure whether the business can be hurt.

## Inputs

`INVARIANTS.json`: 10 to 15 rules written by the owner, never by a model. Models are good at code
and poor at inventing the right invariants.

```json
{ "invariants": [{ "id": "contract.integer-cents", "module": "contract", "harm": 3,
   "statement": "money is integer minor units; a refund never exceeds its charge",
   "door": { "kind": "contract", "ref": "packages/contract/money.ts" } }] }
```

## Procedure

1. **Plant.** For each invariant, write 3 to 6 mutants a real engineer could ship: dropped `await`,
   off-by-one cent, inverted capability check, missing `WHERE creator_id`, swapped clock. One mutant per
   row in `mutants.json` (`id`, `invariant`, `file`, `search`, `replace`, `test`): `search` occurs exactly once in `file`.
2. **Equivalence guard, step 1 (textual).** Strip comments and whitespace from original and mutant;
   if equal, discard.
   ```sh
   strip() { sed -E 's://.*$::; s:/\*.*\*/::g' "$1" | tr -d ' \t\n'; }
   [ "$(strip orig.ts)" = "$(strip mutant.ts)" ] && echo EQUIVALENT
   ```
3. **Equivalence guard, step 2 (executable).** A mutant counts only if one input makes original and
   mutant return different outputs. Write that input as a test (`equiv/<INV-id>-<n>.test.ts`). No
   distinguishing input found = equivalent = excluded, and listed. In `mutants.json` the row carries
   `equivalent: true`, `equivalenceTest` (a command that must pass with the mutant applied) and `targetHash`
   (sha256 of the file when you proved it); `siso-ach-mutate` marks it STALE, and scores it as a miss, when
   either is missing or the file has changed since.
4. **Run.** Apply each mutant alone, run the suite, revert.
   ```sh
   node packages/truth/bin/siso-ach-mutate.ts --repo . --invariants INVARIANTS.json --mutants mutants.json --only <MUTANT-ID> ; echo "exit=$?"   # applies in a temp copy, never in the live tree
   ```
5. **Judge a kill honestly.**
   - A kill = a test fails **on an assertion**, re-run **alone**. Timeouts under load are not kills.
   - Tests that fail on any edit (fingerprints, snapshot of source) do not count; drop them and recount.
   - Every mutant row names its test tier (`fake | pglite | pg16 | browser | recording`). Kills from
     `fake`-tier tests are reported separately and `siso-truth-score` never counts them toward an A grade.
   - A suite whose node:test summary shows skipped or todo tests, or no summary at all, is not a green
     baseline: `siso-ach-mutate` refuses it.
6. **Blind second family.** A model of a different family plants its own mutants from the same
   `INVARIANTS.json`, without seeing yours or the tests. Same-family planters read the author's tests as
   the spec and miss the same holes.
7. **Close survivors.** For each survivor, write the test that kills it, prove it:
   ```sh
   node "${FLEET:-$PWD}/packages/truth/bin/siso-ach-mutate.ts" --repo . --invariants INVARIANTS.json --mutants mutants.json --only <MUTANT-ID>
   ```
   A survivor that is a real live bug goes to the owner as a bug, not a test.
   For stateful protocol or concurrency survivors in pure TS reducers, hand off to `skills/siso-formal-audit/SKILL.md` (`siso-formal`) to search interleavings exhaustively.

## Grade (real-tier kills / non-equivalent mutants)

| Grade | Kill rate | Meaning |
|---|---|---|
| AAA | `>=95%` | Gate may block merges for this path |
| A | `>=85%` | Gate may block merges; survivors ticketed |
| B | `>=65%` | Report only |
| C | `<65%` | Tests are weak evidence; say so wherever "tests pass" is claimed |

Recent honest baseline on a production codebase: 56.7% to 67.6% [UNVERIFIED: no receipt in this repo]. Typecheck killed 0 of 18 survivors.

## Output

`ach-report.json`: per invariant, mutants planted, equivalent (with reason), killed by tier,
survivors with file:line, grade. Cap: 1 round, 2 for one-way-door code. No open-ended loops.
