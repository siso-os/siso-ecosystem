---
name: council-loop
school: conjuration
tier: T2-high
description: Run either a 3-provider flagship review council or a bounded single-reviewer Sol iteration loop with a strict finding ledger, minimal diffs, and zero scope creep.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# council-loop

Use cross-family peer review to catch blind spots without letting review cycles inflate scope. Fix known issues and run local checks before invoking any external reviewer.

## 1. Mode A: 3-Provider Council

1. Resolve three distinct flagship providers (for example Claude Opus, GPT Sol, Gemini Pro) via `orchestrator_capabilities` and launch read-only `delegate_task` reviews in parallel. Report any unreachable provider instead of silently substituting.
2. Triage findings as each delegate returns, but never edit files in a checkout while another reviewer is still reading it.
3. Require a score out of 10 per round (`no score` if omitted; never invent scores). Record the round table in the PR description (or final reply when no PR exists).

## 2. Mode B: Bounded Sol Review Loop

1. **Scope and base:** lock one exact base diff command (`git merge-base HEAD origin/main`) and state intent plus out-of-scope boundaries in 1-2 sentences.
2. **Budget:** default 3 rounds (extend to 5 only for auth, security, permissions, data loss, or concurrency with an open blocker/should). Stop early when only nits remain. One reviewer at a time; never poll or start recursive subagents.
3. **Structured brief and ledger:** require `VERDICT: APPROVE | CHANGES` and stable IDs (`S1 [blocker|should|nit] file:line claim`). Track every ID in a ledger as `fixed`, `disagree` (with code/test proof), or `declined` (out-of-scope nit).
4. **Minimal fixes:** prefer deleting or narrowing code over adding locks, flags, or helpers. Re-run checks and `git diff --shortstat` every round; never push until approved and requested.

```sh
BASE=$(git merge-base HEAD origin/main)
git status --short && git diff --shortstat "$BASE"
```

## 3. Completion contract

Ship only on `APPROVE` over the current behavior diff with zero open `blocker` or `should` items. If budget expires or an item stays disputed after two replies, halt and present both sides concisely rather than forcing approval.
