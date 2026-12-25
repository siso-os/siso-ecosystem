---
name: poteto-engineering
description: Choose the cheapest reliable layer that can prevent a repeated engineering mistake, and prove it with a failing example and a valid control.
triggers:
  - decide whether a rule belongs in types, storage, tests, tooling or runtime
  - replace repeated instructions with a check that observes actual behavior
---

# Put a correction where it can be enforced

Lauren Tan's approach starts with a question. What can the system decide
without relying on someone to remember a rule?

For a specific defect, use `correct` to find and repair its occurrences.
Use this guide to choose the part of the system that can prevent recurrence.

## Pick a layer with enough information

| # | Layer | Example of a useful guarantee |
|---|---|---|
| 1 | Design and types | A finished job must carry a result or an explicit failure. |
| 2 | Storage | A unique operation key prevents two accepted writes across processes. |
| 3 | Static analysis | A forbidden import fails at its source location. |
| 4 | Executable examples | A restarted worker resumes the same job against a real store. |
| 5 | State models | Exploring event order reveals a stale completion after cancellation. |
| 6 | Runtime | An expired lease cannot authorize a write. |
| 7 | Human judgment | A reader can distinguish a measured outcome from an estimate. |

Run the cheapest sufficient check near the edit. CI runs the same check on the
candidate revision. A hook is a place to run a check, not a substitute for one.

## Example of a false success

A worker acknowledges a stop request. A test that checks only the response
cannot show when output ceased. Observe the last output at the receiver.
Keep both measurements and include buffered output and a lost acknowledgment.

## Prove a new guard

1. Pick a small failing input and the closest legitimate case.
2. Run both against the real entry point. Capture the failure reason.
3. Repair the owner of the invariant. Verify both cases again.
4. Restore the original defect in isolation. Confirm the guard catches it.
5. Run the affected callers and compare names, omissions and elapsed time.

If a rule reports noise, narrow it before relying on it to block work.
Keep an expensive check available until the cheaper one catches the same faults.

## When judgment remains

Give the reader one decision, the evidence and an example that would change it.
For guidance edits, compare old and new behavior on the same tasks with a control.
Measure whether the task succeeded, including any unintended side effects.
Record inconclusive results without claiming an improvement.

## Done means

A known fault fails for the expected reason, the valid case passes, and the
person repairing it gets a precise location and an actionable explanation.
