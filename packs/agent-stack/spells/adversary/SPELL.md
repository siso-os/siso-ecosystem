---
name: adversary
school: abjuration
tier: T2-high
description: Flip models from confirm-mode to adversarial bug-hunting with escalating premises, then filter every candidate finding through an independent default-refuted majority vote or runnable repro.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# adversary

Asking whether code looks good triggers confirmation bias. Assume defects exist, hunt with an escalating ladder, and keep only findings proven by a failing run or an independent majority vote.

## 1. Protocol invariants

1. **Ceiling anchor:** grade against the flaw-free upper bound rather than "acceptable", stopping early exit after 2-3 surface nits.
2. **Dual personas:** run **Architect** (top-down seams, scaling limits, unnecessary complexity) and **Skeptic** (bottom-up races, data loss, edge cases, exact code paths).
3. **Escalation ladder:** start at `mid` ("find concrete failures"). An empty pass is never accepted immediately; step up the ladder (`mid` -> `high` -> `max`) until confirmed defects surface or the top rung returns empty-with-checked-evidence.
4. **Default-refuted confirmation:** every finding begins `REFUTED`. Reproduce it with an executable test whenever possible; a failing repro outweighs any vote. For design or plan findings no run can execute, dispatch 3 independent read-only confirmers without the finder's chain of thought and retain only findings winning a strict majority (2/3 or 3/3) with cited `file:line` and trigger input.

## 2. Review lenses

| Lens | Focus |
| --- | --- |
| `bugs` | Races, edge cases, silent data loss, auth or state corruption |
| `architecture` | Wrong boundaries, unscalable state, special-case sprawl |
| `efficiency` | N+1 queries, redundant I/O, dead abstraction layers |
| `legibility` | Missing repo maps or opaque entrypoints slowing agent navigation |
| `ui-craft` | Generic layout drift verified against the active product brief |

```sh
# Run an adversarial diff sweep and gate on zero confirmed blockers
git diff origin/main...HEAD > /tmp/adversary-target.diff
siso-bullshit-detector /tmp/adversary-target.diff --diff
```

## 3. Merge gate contract

A diff passes only when `bugs` and `efficiency` (plus `architecture` for structural changes) return either all confirmed findings fixed or top-rung empty-with-evidence. Report rung reached, raw vs confirmed counts, severity ranking, and proof pointers.
