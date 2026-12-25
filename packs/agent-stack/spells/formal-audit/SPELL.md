---
name: formal-audit
school: abjuration
tier: T2-high
description: Run fail-closed formal model checking on stateful TypeScript reducers, locks, leases, outboxes and protocol state machines via Bedrock siso-formal (tla-ts or Quint), turning counterexamples into fixes and regression tests.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# formal-audit

Check stateful TypeScript reducers, locks, leases, queues and protocols against real shipped code
before merge. Never use Lean 4 on CRUD backends; pick the cheapest executable model checker that
binds directly to shipped TypeScript.

## 1. Reagents (verify before casting)

- Bedrock checkout in `$FLEET` containing `siso-formal` (`packages/formal/bin/siso-formal.ts`).
- Pure-MIT `tla@0.0.22` (via `--tla-path`, `SISO_TLA_PATH`, or `node_modules`) unless written
  permission for a modified `LICENSE` is archived.
- Target repo with stateful TypeScript reducers or existing `*.tla.ts` / `*.qnt` specs.

## 2. Execution protocol

1. **Self-test the gate:** confirm fail-closed controls bite before trusting any check output.
2. **Scan candidates:** list `*.tla.ts`, `*.qnt`, and direct-import vs `node:*`-coupled TS files.
3. **Write a tight model:** import real production functions, narrow parameter domains with literal
   unions (`'a' | 'b'`, `0 | 1 | 2`), split `async` flows across `await` boundaries, and keep
   deadlock checking enabled unless the model explicitly marks `// @siso-formal-step-capped`.
4. **Prove failure before fixing:** run with `--polarity disproof` to confirm the counterexample
   fires, fix the root cause in production code, add a deterministic unit regression test, then
   re-run with `--polarity proof`.

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/packages/formal/bin/siso-formal.ts" self-test
node "$FLEET/packages/formal/bin/siso-formal.ts" scan --repo . --json
node "$FLEET/packages/formal/bin/siso-formal.ts" check --repo . --json
```

## 3. Exit contract and anti-vacuity rules

| Exit | Meaning | Required action |
|---|---|---|
| `0` | `PROVEN` (or `disproven` under `--polarity disproof`) | Record `sourceSha256`, state counts and `exportCounts` |
| `1` | `COUNTEREXAMPLE` (or missed disproof) | Fix production root cause and add unit test for the exact trace |
| `2` | `UNVERIFIED` / `SOUNDNESS` / `USAGE` | Zero targets, skipped `async`/`any` export, blocked `LICENSE`, or compile error |

Never run raw `npx tla` as a merge gate: raw CLI exits `0` when `async` or `any`-typed exports are
silently skipped and leaves `CHECK_DEADLOCK` disabled by default.
