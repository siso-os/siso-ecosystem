---
name: arena
school: conjuration
tier: T2-high
description: Run N isolated candidates against one contract and rubric, cross-judge with another model family, pick the cleanest base and graft winning parts.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# arena

When a single attempt at a non-trivial design risks locking in the wrong shape, compete N isolated candidates under one contract, judge across vendors, and synthesize one coherent base.

## 1. Six phases

1. **Frame:** write one exact artifact contract and a 3-6 criterion gradeable rubric. Candidates see only the task and shared grounding; the rubric stays with the judge and picker. Assign each runner an isolated git worktree or disjoint output directory.
2. **Fan out:** launch N runners in parallel (cross-family for judgment-sensitive designs, same-family N times for generation-bound tasks). Require each candidate to emit the artifact plus a brief rationale of rejected alternatives. If a runner drops out, proceed with N-1 and log the dropout.
3. **Cross-judge:** after all runners finish, spawn one read-only judge from a different model vendor than the coordinator. Pass the rubric and path-labeled candidates (never while candidates are still writing). If no external vendor is available, record that cross-judging was skipped.
4. **Pick a base:** read every candidate end-to-end, score criterion by criterion, and reconcile with the judge verdict. On a tie, select the smaller API and cleaner invariant boundary.
5. **Graft:** extract at most 1-2 superior ideas from losing candidates and integrate them manually under one mental model. Never concatenate fragments blindly. Full convergence means ship consensus without grafting; wild divergence means Phase 1 was underspecified, so reframe.
6. **Verify:** run the real build, test, and behavioral gates on the synthesized artifact. If verification exposes a defect, fix the root cause or re-graft rather than papering over it.

```sh
mkdir -p /tmp/arena-run/candidate-1 /tmp/arena-run/candidate-2 /tmp/arena-run/candidate-3
# Verify synthesized winner against real project gates
git status --short && npm test
```

## 2. Output contract

Deliver one synthesized artifact plus a compact synthesis receipt stating:
- Chosen base and rubric rationale.
- Cross-judge verdict (or explicit skip note).
- Grafted elements with source candidate IDs, and rejected elements with reasons.
- Candidate convergence or dropouts, plus final verification command exit code.
