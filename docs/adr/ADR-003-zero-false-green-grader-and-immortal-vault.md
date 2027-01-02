# ADR-003: Zero-False-Green Grader and Immortal Vault
Status: Accepted | Date: 2026-12-10

## Context
"Green" shipped an F (26/100) three ways. An ast-grep that failed to spawn was parsed as `[]`. The tier counted only
findings the baseline did not already hold. The drift check compared the running kit with itself. Audit findings were also
paid for again on every rewrite, because they lived in prose or in client copies, not in an inherited check.

## Decision
- K0 ran-or-null: every signal records `{ran, tool, version, platform, exit}`. If a required signal did not run, the
  result is `grade: null` (NO-GRADE) and the exit is 1.
- K1 baseline-blind: the grader never reads a baseline to compute the score. Baselines only decide "regressed?".
- K2 drift: measured against the UPSTREAM kit's newest tag (the stamped daily `kit-freshness` job), never the running one. More than 1 minor behind caps the grade at 89;
  a different major caps it at 59.
- Determinism: the same tree, lockfile, Node version and platform give byte-identical receipts. No clock, network or model.
- Ship floor is A- (>= 90 of 100 signals). There is one step table; any second implementation of a step is deleted.
- Receipts (grade, eval, prove) are produced by a runner and their summaries can be recomputed. A hand-typed summary fails.
- Vault: each paid-for finding becomes exactly one content-addressed entry `{id, invariant, layer, check, fixture,
  sha256}`. Every rewrite (v4..v10) inherits the vault for zero tokens. An entry is removed only by a tombstone that names
  the L1 type or upstream rule that now covers it.

## Enforcement
- `node bin/siso-grade.ts --repo . --min-score N`: a 4-line shim to `packages/code-grader/bin/siso-grade.ts`, the one
  canonical 100-signal, 7-layer grader. [live, v2.4.0] The duplicate `packages/grade/` scorer was deleted in v2.4.0
  (one step table; a second implementation is deleted).
- `packages/code-grader/**/*.test.ts`: 100 planted signals, 5 caps, byte-identical receipts on a re-grade, and a
  false-positive suite on a clean fixture. [live]
- `packages/rewrite-gates/kit-drift-guard.ts`: wired as step `kit-drift` in `bin/siso-check.ts`. A test asserts the step
  exists, and that a lock 2 minors behind upstream caps the grade at <= 89. [wire]
- `packages/agent-kit/receipt.ts`: a hand-typed `{passK, passRate}` without trials failed verification. [live v2.4.0,
  deleted in v3.0.0 with the skill copying it guarded]
- `node bin/siso-vault.ts check` (`packages/scar-promote/vault/`: check, ingest, promote): every vault row resolves to a fixture its
  named gate FAILS on, and every tombstone names a subsuming rule or type that exists. [live, v2.4.0]
- `node bin/siso-promote-gate.ts <dir>`: a client rule enters the kit only when its ast-grep rule flags `bad.*` and
  passes `good.*`, with no private terms. [live, v2.4.0]
- `npm run truth:mutants-on-diff`: a planted mutant in `packages/code-grader/kit/scorer.ts` (drop a cap) must be killed.

## Deletion / Sunset Trigger
- Every signal tool emits SARIF with `invocations[].executionSuccessful`: delete the K0 wrapper plumbing and read SARIF.
- The forge enforces "required check must have run" natively per job: delete the CI-side NO-GRADE shim. K0 stays in
  `siso grade`.
- A vault entry's class becomes unrepresentable in L1: delete its check and fixture, and keep a 1-line tombstone hash.
- A signal shows no correlation with the defect ledger over 180 days: replace it, keeping the count at 100.
