---
name: first-principles
description: Decide whether to build, change or remove a component by tracing a user need to a measurable constraint. Use when a design seems inevitable.
triggers:
  - choose between a rewrite, a smaller change and keeping the current design
  - identify a physical or logical lower bound before optimizing a slow path
---

# Decide what needs to exist

Find the smallest real example of the problem. Pin its input and revision.
Separate what the user needs from how the current system provides it.

## Five questions

1. **Who needs the result?** Describe the action that fails for that person.
2. **What can disappear?** Identify a step whose removal is safe to try.
3. **What limits performance?** Compare the physical floor with a measurement.
4. **Which action is a one-way door?** Establish authority and safeguards first.
5. **What would prove the proposal wrong?** Choose a check that observes the outcome.

## Work in order

1. **Question the requirement.** Trace it to an actual consumer, contract or incident.
   Preserve required behavior, including the failure path.
2. **Delete the part** in a reversible experiment. Compare behavior with the baseline.
   Restore it if a real consumer depends on it. There is no deletion quota.
3. **Simplify** the surviving design. Give each fact one owner.
4. **Speed up** the slowest measured step. Check output equivalence first.
5. **Automate last.** Cover failure, interruption and safe replay before repetition.

## Estimate the physical floor

For a transfer, divide required bytes by sustainable bytes per second.
Add delays that must happen in sequence. Overlapping work shares elapsed time.
If inputs are unknown, measure a representative sample and label the uncertainty.

Suppose a local transfer moves 80 MB at 40 MB/s. Its transfer floor is 2 s.
If the operation takes 12 s, time preparation and waiting separately.
If the consumer needs only a digest, test whether the transfer can go away.
Do not trust a cached digest unless it identifies the exact input.

## Simple is not easy

An extra cache is easy to add. Now a write can leave two copies disagreeing.
Try a smaller read from the existing owner before adding an invalidation protocol.

## Protect the irreversible step

A rehearsal must test the failure that matters. For a migration, restore a disposable
copy and compare row counts and key invariants. A successful backup alone is insufficient.
Keep the real operation inside the user's authorization.

## Done means

State the decision, evidence, remaining uncertainty and what would reverse the decision.
Show that the check detects the original fault and passes on the selected change.
