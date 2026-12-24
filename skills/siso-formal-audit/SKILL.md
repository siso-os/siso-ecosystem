---
name: siso-formal-audit
description: Model-check stateful TypeScript reducers, state machines, locks, leases and protocols with fail-closed tla-ts (direct TS import) or Quint + ITF trace replay, blocking silent skips, deadlocks and vacuous proofs. Use on money, auth, streaming-box, orchestrator, outbox, lock or lease code before shipping.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-formal-audit

Model-check stateful TypeScript reducers, locks, leases, outboxes and protocol state machines
directly against real production code. Keep Lean 4 out of CRUD backends; pick the cheapest
executable formal tool that binds to shipped TypeScript.

## Tool choice

| Target | Tool | When |
|---|---|---|
| Pure TypeScript reducer / state machine (`*.core.ts`, `plan.ts`, lock, lease, queue) | `tla-ts` (`*.tla.ts`) via `$FLEET/packages/formal/bin/siso-formal.ts` | Direct TS import with zero JVM; verifies shipped functions without a manual translation layer |
| Distributed / multi-process protocol with async steps or `node:*` I/O | Quint (`*.qnt`) + ITF trace replay (or split-step `*.tla.ts`) | When `scan` flags `node:*` imports or `async` interleavings that must be split across `await` points |
| CRUD, SQL queries, UI styling, static config | None | Use types, Postgres tests, and `siso-gates` instead |

## Procedure

1. **Self-test the gate.** Prove the fail-closed controls bite before trusting any check output.
   ```sh
   node "$FLEET/packages/formal/bin/siso-formal.ts" self-test
   ```
2. **Scan the target repo.** List existing `*.tla.ts`, `*.qnt`, and stateful TS candidates,
   marking which reducers are direct-import ready vs coupled to `node:*` or `async`.
   ```sh
   node "$FLEET/packages/formal/bin/siso-formal.ts" scan --repo . --json
   ```
3. **Write a tight `*.tla.ts` harness importing the real module.**
   - Import the real exported functions directly (never copy-paste business logic into the model).
   - Keep state domains small with narrow literal union types (`'a' | 'b'`, `0 | 1 | 2`); bare `number`
     only checks `-3..3` and bare `string` only checks `""`, `"a"`, `"b"`, which can hide range bugs.
   - Split any `async` flow into synchronous actions between `await` points so interleavings explore.
   - Export invariants as pure boolean functions (or JSDoc `@always`, `@eventually`, `@leadsTo`).
   - Prefer models with an explicit reset or non-stuttering step so deadlock checking stays enabled.
     Only add `// @siso-formal-step-capped` when a finite step budget intentionally halts exploration.
4. **Run fail-closed checking.** Pin pure-MIT `tla` version `0.0.22` unless written permission for a newer
   modified LICENSE is archived (the runner inspects `LICENSE`, not just `package.json`).
   ```sh
   node "$FLEET/packages/formal/bin/siso-formal.ts" check --repo . --json
   ```
   To prove a planted defect or live bug fails loudly before fixing it, bind `--polarity disproof`:
   ```sh
   node "$FLEET/packages/formal/bin/siso-formal.ts" check --repo . --file path/to/model.tla.ts --polarity disproof --json
   ```
5. **Convert every counterexample into shipped code plus a unit regression test.**
   - Fix the root cause in production code, not by weakening the invariant.
   - Add a deterministic `node:test` (or repo unit test) reproducing the exact counterexample trace.
   - Re-run `siso-formal.ts check --polarity proof` and the repo's full typecheck, gates and tests.

## Three-state exit contract

| Exit | Meaning | Action |
|---|---|---|
| `0` | `PROVEN` (or `disproven` under `--polarity disproof`) | All exports called, zero skips, invariants hold within bounds |
| `1` | `COUNTEREXAMPLE` (or missed disproof) | Real trace found; inspect `violationName` and `trace`, fix code, add unit test |
| `2` | `UNVERIFIED` / `SOUNDNESS` / `USAGE` | Zero targets, skipped `async`/`any` export, blocked `LICENSE`, missing `tla`, or compile/store limit error; never treat as green |

## Anti-vacuity rules

- Never run raw `npx tla` as a merge gate: raw CLI exits `0` even when `async` or `any`-typed
  exports are silently skipped, and defaults `CHECK_DEADLOCK` to `FALSE`.
- Always record the pre-run `sourceSha256`, `exportCounts`, `checkDeadlock`, and state counts from
  the JSON receipt. A run with `0` targets, `0` invariants, or `called < functions` is red (`exit 2`).
- Bind every model to shipped code: a test asks both the same questions and any difference is red
  (see `$FLEET/packages/formal/ledger-proof.test.ts`; for a Quint trace, `$FLEET/packages/formal/release-trace-replay.ts`).
