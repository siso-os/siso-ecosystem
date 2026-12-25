---
name: poteto-engineering
school: abjuration
tier: T2-high
description: Choose the cheapest reliable layer that can prevent a repeated engineering mistake, and prove it with a failing example and a valid control.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# poteto-engineering

Ask what the system can decide without anyone remembering a rule. For one specific defect use `correct` to repair its occurrences. This spell picks the layer that prevents recurrence.

## Pick a layer with enough information

| # | Layer | Useful guarantee |
|---|---|---|
| 1 | Design and types | A finished job carries a result or an explicit failure |
| 2 | Storage | A unique operation key blocks two accepted writes across processes |
| 3 | Static analysis | A forbidden import fails at its source location |
| 4 | Executable examples | A restarted worker resumes the same job on a real store |
| 5 | State models | Exploring event order shows a stale completion after cancellation |
| 6 | Runtime | An expired lease cannot authorize a write |
| 7 | Human judgment | A reader can tell measured from estimated |

Run the cheapest sufficient check near the edit; CI runs the same check on the candidate revision. A hook is a place to run a check, never a replacement for one.

## False success

A worker acknowledges a stop request. A test of the response alone cannot show when output ceased. Observe the last output at the receiver, keep both measurements and include buffered output and a lost acknowledgment.

## Prove a new guard

1. Pick a small failing input and the closest legitimate case.
2. Run both through the real entry point and capture the failure reason.
3. Repair the owner of the invariant, then rerun both.
4. Restore the defect in isolation and confirm the guard catches it.
5. Run affected callers and compare names, omissions and elapsed time.

```sh
node --test --test-name-pattern "<failing case>" test/<file>.test.ts ; echo "exit=$?"
```

A noisy rule is narrowed before it may block work. Keep the expensive check until the cheap one catches the same faults.

## When judgment remains

Give the reader one decision, the evidence and an example that would change it. Compare old and new guidance on the same tasks with a control, measure task success including side effects, and record inconclusive results as inconclusive.

## Counterspell

Falsifier: the known fault passes the guard, or the valid control fails it. Exit 1 on either.

## Done means

The fault fails for the expected reason, the valid case passes, and whoever repairs it gets a precise location and an actionable message.
