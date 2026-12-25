---
name: correct
school: transmutation
tier: T2-high
description: Fix a demonstrated error at its source, check affected copies and prove the original failure cannot recur unnoticed. Use when the error is known.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# correct

Begin with observed versus expected behavior. A question about a decision is not evidence of a defect.

## Establish the facts

1. Pin the revision and the smallest input that shows the failure.
2. Name the contract, caller or primary source that sets the expectation.
3. Reproduce the difference. If the report is mistaken, show the observation that resolves it and leave working behavior alone.

## Find the owner

Use `code-search` to trace the output back to the first incorrect decision. Search the literal wording, variants and every consumer of the same value. Classify each hit as source, generated output, fixture or history.

Fix the source first. Regenerate derived copies with their normal command. Keep immutable history and deliberate counterexamples. List current copies you could not inspect or safely change.

## Proportionate guard

- A one-off typo needs the edit only.
- A derived number should come from the authoritative data.
- A repeated invalid transition needs a constraint or an executable example.
- A retired phrase joins the existing project check when its meaning is stable.
- A judgment call needs a case that shows what separates good from bad.

Several layers could enforce the rule: use `poteto-engineering` to pick one.

## Example

A new skill changed an inventory and a test still expected yesterday's count. Raising the number repeats the failure. Compare discovered names with intended names and derive the count. Remove one real entry from a temporary copy and confirm the missing name is reported. Add an unexpected entry as a second control.

```sh
rg -n -F '<old wording>' .
node --test --test-name-pattern "<case>" test/<file>.test.ts ; echo "exit=$?"
```

## Counterspell

Falsifier: the original failing example still passes after the fix, the nearby valid case turns red, or a search for the old wording leaves an unexplained hit. Exit 1 on any.

## Done means

Corrected behavior, affected consumers, proof and any unresolved copy, short enough for the next agent to rerun without this conversation.
