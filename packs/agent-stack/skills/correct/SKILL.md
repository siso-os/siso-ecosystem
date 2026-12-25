---
name: correct
description: Fix a demonstrated error at its source, check affected copies and prove the original failure cannot recur unnoticed. Use when the error is known.
triggers:
  - a user or reviewer has identified a wrong result or stale claim
  - the same fault has reappeared in a second command, document or consumer
---

# Correct a mistake at its source

Begin with the observed behavior and the expected behavior.
A question about a decision alone is not evidence of a defect.

## Establish the facts

1. Pin the revision and the smallest input that exhibits the failure.
2. Identify the contract, caller or primary source that establishes the expectation.
3. Reproduce the difference. If the report is mistaken, show the observation
   that resolves it and leave working behavior intact.

## Find the owner

Use `code-search` to trace the output back to the first incorrect decision.
Search literal wording, variants and consumers of the same value.
Classify each hit as source, generated output, fixture or historical record.

Correct the source first. Regenerate derived copies using their normal command.
Keep immutable history and intentional counterexamples intact.
List any current copies you could not inspect or safely change.

## Choose a proportionate guard

- A typo with no recurrence pattern usually needs just the edit.
- A derived number should come from the authoritative data.
- A repeated invalid transition needs a constraint or an executable example.
- A retired phrase belongs in the existing project check when its meaning is stable.
- A judgment call needs a case that shows what distinguishes a good decision.

Use `poteto-engineering` when several layers could enforce the same rule.

## Example

Adding a skill changed an inventory. A test still expected yesterday's count.
Increasing the number alone would repeat the failure next time.
Compare the discovered names with the intended names and derive the count.
Remove one real entry from a temporary copy. Check that the missing name is reported.
Add an unexpected entry as a second control. Check the untouched copy too.

## Verify the correction

Run the failing example on the original and revised behavior.
Keep the nearby valid case green. Confirm the failure identified the actual problem.
Re-run the original search and account for each remaining hit.
Where the project keeps a correction log, link the check once.
Remove only instructions the new check fully replaces.

## Done means

Report the corrected behavior, affected consumers, proof and any unresolved copy.
Keep the next agent's path short enough to rerun without the conversation.
