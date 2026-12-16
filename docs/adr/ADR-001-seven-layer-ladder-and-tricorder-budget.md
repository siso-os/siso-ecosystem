# ADR-001: Seven-Layer Ladder and Tricorder Rule Budget
Status: Accepted | Date: 2026-12-10

## Context
A bug class fixed in the wrong layer costs something on every run: prose gets ignored, regex rules collect false positives,
duplicate rules in two engines disagree. An audit of 200 rule entries found 77 to fix or delete, 17 that belong in types
(Layer 1) instead, and one bug class with up to three implementations. Rules with no budget grow until agents suppress them.

## Decision
- Every bug class has exactly ONE home: the lowest rung that can stop it. The order is: 1 compiler flag, 2 L1 type (brand,
  sum type, proof token), 3 import wall, 4 upstream oxlint/tsgolint, 5 authored ast-grep, 6 authored cross-file gate,
  7 taint, 8 L3 test, then L4 spec, L5 runtime invariant, L6 CI gate, L7 eval.
- A row at rung >= 5 must carry `whyNotLower`, a one-line reason naming the rung it cannot use.
- Engine precedence when two engines can do it: tsc > oxlint/tsgolint > ast-grep > TS gate. One class, one engine.
- Budgets (one in, one out at the cap): authored checks <= 50, upstream rules <= 70.
- Admission needs all of: an incident or audit source; a planted-bug fixture that FAILS; a clean twin that PASSES;
  <= 10% effective FP on a 20-finding real-repo sample; a fix or autofix; a run inside the Clock-A budget (ADR-002). [DERIVED: threshold set by this ADR]
- Demotion: 2 confirmed FPs in 30 days moves a rule to soft. A 3rd means delete or rewrite within 14 days.
  A suppression rate > 10% with >= 5 observations also demotes. [DERIVED: threshold set by this ADR]
- Walls for security, money, secrets, migrations and determinism are never reaped for being idle. Only a rule whose class
  is now unrepresentable in L1 can be reaped for idleness (> 90 days).
- When a brand lands, the lint rule it replaces is deleted in the same PR.
- A fix that exists only as prose is not a fix. AGENTS.md plus REPO-MAP.md stay within one byte budget.

## Enforcement
- `rules.json` (schema `siso-rules/2`). Every row names `gate`, `fixture` and `reviewBy` <= 90 days.
  `npm run gates` exits 1 if the gate does not fail on its planted fixture. [exists]
- `packages/gates/rule-hygiene.ts`: suppression > 10% with >= 5 observations means demote; > 90 days idle means reap. [DERIVED: threshold set by this ADR]
  Walls are exempt from reaping. [exists; add the walls exemption]
- `packages/gates/ladder.test.ts`: fails if a `rules.json` row lacks `layer` (L1..L7) or `rung` (1..8), if a row at
  rung >= 5 has no `whyNotLower`, if one bug class appears in two engines, or if authored rows > 50 or upstream > 70. [new (planned): not built yet]
- `packages/teeth/lint-lock.json`: a lint config change that does not match the lock is red. [exists]
- `packages/bench/budgets.json` row `boot-payload`: AGENTS.md + REPO-MAP.md <= 20480 bytes / 5120 tokens.
  `node bin/siso-bench.ts --check` exits 1 when it is over. [exists]
- `*.illegal.ts` fixtures: each must fail tsc and must target a type that has at least one production importer
  (brand-importer gate in `packages/gates/v2/expanded-rules.ts`). [new gate]

## Deletion / Sunset Trigger
- Upstream oxlint or tsgolint ships an equivalent rule: delete the authored ast-grep rule and its fixture in the same PR.
- tsgo gains native nominal or opaque types: delete the hand-written `Brand<>` helpers and the brand-importer gate.
  The parse doors stay.
- An L1 type makes a class unrepresentable and the rule has 0 fires in 90 days: reap the rule and keep the
  `.illegal.ts` fixture.
- A model eval (ADR-003 receipts) shows >= 99% avoidance of a class with no rule present, across 3 vendors: demote that [DERIVED: threshold set by this ADR]
  rule to Clock B. It is never deleted if it is a wall.
