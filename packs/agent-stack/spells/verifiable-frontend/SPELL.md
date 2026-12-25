---
name: verifiable-frontend
school: abjuration
tier: T2-high
description: Add data-verify-* contracts and window.__verify handles to React UI, then read live PASS/FAIL/BLOCKED/SKIP verdicts over CDP or T3 preview.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# verifiable-frontend

Done means observed on the running artifact, not guessed from source code. Emit one machine-readable DOM contract so CI (`matrix.test.ts`), humans, and agents (`window.__verify`) read identical truth.

## 1. Five contract invariants

1. **DOM surface over internals:** components emit `data-verify-*` attributes (unit name, counts, consistency booleans) on root nodes so verifiers survive refactors without touching React internals.
2. **Registered verifiable units:** every unit registers a Zod `propsSchema`, at least 3 normal fixtures, at least 1 adversarial `probe: true` fixture (empty, overflow, or invalid state), and DOM invariants.
3. **Single runtime handle:** `window.__verify` exposes `manifest()`, `current()`, and `runAll()`, and mirrors JSON into `#verify-result-json` for DOM-only readers.
4. **Strict verdict taxonomy (`PASS | FAIL | BLOCKED | SKIP`):** `BLOCKED` (unable to observe) is never `PASS`. Uncaught verifier exceptions become `FAIL` with diagnostics.
5. **Planted-lie negative control:** reject any unit with zero probe fixtures and mark at least one business-rule violation as `EXPECTED_FAIL` to prove the harness catches real bugs.

## 2. Instrument and observe workflow

1. Add `verifyAttrs({...})` to target component roots exposing critical state truths.
2. Author `<Unit>.verify.ts` with schema `.refine()` rules, fixtures, probes, and DOM predicates; register in CI (`vitest` jsdom `matrix.test.ts`).
3. Boot the live app with a Chromium debug port (or open in T3 `preview_open` and call `preview_evaluate("JSON.stringify(await window.__verify.runAll())")`).
4. Run the zero-dependency CDP surface runner and confirm a planted defect flips the target unit to `FAIL` before trusting green results.

```sh
chromium --headless=new --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" http://localhost:5173 &
node runner/run-verify.mjs --cdp http://127.0.0.1:9222 --json
```

## 3. Exit code contract

- `0` — All units `PASS` (observed clean).
- `1` — One or more `FAIL` verdicts (fix diagnosed invariant and re-run).
- `2` — One or more `BLOCKED` verdicts (harness or mount broken; never treat as pass).
- `3` — Harness absent or CDP unreachable (instrument app or enable debug port).
