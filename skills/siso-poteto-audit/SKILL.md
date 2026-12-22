---
name: siso-poteto-audit
description: Run the bundled poteto audit gate (the poteto-audit gate in packages/gates) on a repo, fix findings in gate order, and push every repeated correction down the inverse pyramid (lint rule with fix guidance, clean-up, verification, then automation) instead of writing a prose rule. Use before scaling agents on a repo, when a tier drops, or when the same correction is given twice.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-poteto-audit

The gates grade a repo T0 to T3. Tier decides how many agents may work it:
below T2, one agent per area and a human reads diffs; T3 allows fleet scale.

## Setup

```sh
FLEET="${FLEET:-$PWD}"                                     # this repo's root
GATES="$FLEET/packages/gates/bin/siso-gates.ts"
node "$GATES" --repo . --fail-below T3                     # exit 1 below T3; zero deps, offline
node "$GATES" --repo . --only poteto-audit --json > gates.json
node -e 'const r=require("./gates.json");console.log(r.tier,r.hard,r.soft);for(const f of r.regressions)console.log(f.rule,f.file+":"+f.line)'
```

## What the poteto-audit gate checks (`$FLEET/packages/gates/gates/poteto-audit.ts`)

| Rule family | Hard | Soft |
|---|---|---|
| `suppress/*` | `ts-ignore`, `ts-nocheck`, lint-disable, bare `ts-expect-error`, `as any`, focused, skipped and todo tests | none |
| `flaky/*` | a retry option in a test; a fixed sleep over the limit without a fake clock | none |
| `audit/factory-ratio` | tooling code over factory plus product code above the limit | none |
| `teeth/*` | a doctrine rule with no gate, no planted-bug fixture, or a `reviewBy` expired or past the maximum | none |

The other gates in `$FLEET/packages/gates/gates/` (layout, money, capability, migrations, retired claims, doc links, secret
scan) feed the same tier. English words are never banned: a comment that explains a site quirk is the program's theory.

## Procedure

1. Run the audit. Record tier, reason and the per-gate counts.
2. Write the baseline once, then gate CI on it:
   ```sh
   node "$GATES" --repo . --write-baseline --baseline .gates-baseline.json
   node "$GATES" --repo . --fail-below T3 --baseline .gates-baseline.json   # exit 1 = regression
   ```
3. Fix findings family by family (suppress, flaky, factory ratio, teeth). Each finding prints `file:line` and a fix recipe.
   One commit per family so a revert is one family.
4. Re-run. A fix that lowers one gate and raises another is not a fix.
5. Rewrite the baseline only downward. Raising it needs a written reason in the same commit.

## Build order for a repeated correction

The source talk's stated order (corpus S33, 15:11-15:46), applied in this order and no other:

1. **Lint rule**, with the fix guidance inside the error message, so it stops new occurrences.
2. **Clean up the old patterns**, so agents stop copying them as the established pattern.
3. **Verification**: tests with a planted bug, specs, recorded runs.
4. **Automation** last: automating a loop that produces slop only produces more slop.

When the same correction appears twice, ask in order and stop at the first yes:

1. Can a **type** make the wrong state unrepresentable? (branded `Cents`, `Capability`, `ActorId`)
2. Can a **lint or AST rule** ban it, with the fix in its message? (`ast-grep`, audit gate, `import-walls`)
3. Can a **deterministic test** catch it, proven by a planted bug?
   ```sh
   node "$FLEET/packages/truth/bin/siso-ach-mutate.ts" --repo . --invariants INVARIANTS.json --mutants mutants.json --only <MUTANT-ID>
   ```
   For pure TS state machines, leases or protocol reducers, hand off to the `siso-formal-audit` skill for bounded exhaustive checking.
4. Can a **CI ratchet** hold the count at today's number and let it only fall?
5. Only then **prose**: one line, the reason the layers above could not do it, and `reviewBy` 90 days out.

Source notes: the "70% of tokens on verification" figure is a third party's, quoted in the talk at 12:05 and
said to track with the speaker's own use; it is not the speaker's number [PRIMARY: $FLEET/corpus/SOURCES.json S33]. The talk's figures: "ban 99% of comments"
(slide: 65,824 on Jul 31 to 1,227), reverts steady at about 0.5%. Sources S33 and S34 in `$FLEET/corpus/SOURCES.json` [PRIMARY: $FLEET/corpus/SOURCES.json S33, S34].

## Do not

- Add a prose rule when a gate already enforces the thing. Delete the prose line instead.
- Add a guard that fires on safe work; a guard whose blocks are mostly harmless gets routed around.
- Blanket-ignore a directory to reach T3. Baselines name each finding.
- Shred a cohesive state machine to satisfy a line cap.

## Done when

- `node "$GATES" --repo . --fail-below T3 --baseline .gates-baseline.json` exits 0 in CI.
- Each repeat mistake from this pass has a type, rule, test or ratchet; the commit says which layer.
- No new `.md` rule lines without a `reviewBy` date.
