---
name: siso-audit-to-bedrock
description: Turn every audit finding into code, not commentary - a type invariant, a runtime or boundary proof, a scar, a minimal deterministic fix with a planted-fault test, or (last) one high-precision lint rule. Keeps the static lint surface lean (about 40-60 rules with near-zero false positives) and pushes work down the inverse pyramid to architecture, types and black-box runtime proofs. Use when reading an audit, review or postmortem, or before adding any new lint rule.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-audit-to-bedrock

An audit that ends in prose has not landed. Each finding leaves the repo as an artifact a machine re-checks on
every run, or it is dropped with a reason. Two sources set the shape:

- Google Tricorder (Sadowski et al., "Lessons from Building Static Analysis Tools at Google", CACM 2018): a check
  ships only if developers act on it; a noisy analyzer is disabled, not tolerated. Noise trains people to ignore
  every check, including the good ones.
- Lauren Tan, source S33 in `$FLEET/corpus/SOURCES.json`: the inverse pyramid - codebase shape first, then static
  analysis, then verification, then prose. The widest, cheapest layer is the one that makes the bug unwritable.

## 1. Pick the lowest layer that kills the bug

Walk the layers in order and stop at the first one that removes the whole class:

| Layer | What it is | Prefer when |
| --- | --- | --- |
| 0-1 | Architecture and types: illegal states unrepresentable (branded ids, discriminated unions, parse-don't-validate) | the bad value can be refused at construction |
| 2-3 | Static lint or AST rule | types cannot express it and the pattern is purely syntactic |
| 4-7 | Runtime and black-box boundary proofs: planted-fault tests, contract checks at the edge, gates that exec the real CLI | the bug lives in I/O, time, config or process boundaries |

Layers 0-1 and 4-7 come before 2-3. A lint rule is the fallback, not the default.

## 2. The three-part bar for a new lint rule

Promote a static rule only when all three hold, written in the PR:

1. Types or architecture cannot eliminate it (say which type you tried and why it fails).
2. It caught a real historical bug (commit, scar id or incident link).
3. Near-zero false positives on the real tree today: run it, count hits, read every one.

Miss one and the rule does not ship. Keep the active set lean, about 40 to 60 rules; a 500-rule config is noise.
When a rule fires wrongly once on real code, fix it the same day or delete it.

```sh
FLEET="${FLEET:-$PWD}"
# Count the active rule surface before and after; the number should not creep.
node -e 'const c=require(process.argv[1]);console.log(Object.keys(c.rules||{}).length,"oxlint rules")' "$FLEET/packages/lint/oxlint.json"
# Every hit of a candidate rule on the real tree, read by a person before promotion.
git -C "$FLEET" grep -n -e "${PATTERN:?candidate pattern}" -- '*.ts' ':!**/fixtures/**' | wc -l
```

## 3. Every finding emits an artifact

For each audit finding write one row: finding, layer, artifact, check that proves it. Allowed artifacts:

- **Type invariant**: a type change that makes the bad state fail `npm run typecheck`.
- **Minimal deterministic fix + planted-fault test**: the test plants the original bug and must go red without
  the fix, green with it. A test that passes on the buggy code proves nothing.
- **Scar**: an entry in `$FLEET/SCARS.json` with the pattern, the incident and its `safeToDeleteWhen` condition.
- **Boundary proof**: a gate or test that runs the real binary or contract and checks the output.
- **Formal model** (`.tla.ts` or `.qnt`): for pure state machines, leases, locks or retry protocols, hand off to `skills/siso-formal-audit/SKILL.md` (`siso-formal`).
- **Lint rule**: only after section 2.

A finding with no row is not done. "Consider", "should", "be careful to" with no artifact is rejected at review.

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/packages/gates/bin/siso-gates.ts" --repo "$FLEET" --fail-below T3
node "$FLEET/evals/verify-skills.ts" "$FLEET"
```

## 4. Prune on every pass

Each audit also looks down: list the rules that fired in the last window, the ones that never fired, and the
ones people suppressed. A suppressed rule is a false-positive report; a rule that never fired and guards no scar
is a deletion candidate. Record before and after counts in the PR.

## 5. Verify the artifact bites

Revert the fix locally and rerun the artifact's check. It must fail for the right reason, then pass again with
the fix restored. Paste both outputs.

## Do not

- Answer a finding with prose alone, or a lint rule where a type would do.
- Add a rule with no historical bug behind it, or keep one that people suppress.
- Count rules added as progress; count bug classes made unwritable and checks still green.
