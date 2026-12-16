# ADR-002: Two-Clock Millisecond Loop and Bench Ratchet
Status: Accepted | Date: 2026-12-10

## Context
`siso check` runs 26 steps on every verify. Four of them are never cached, and the run hashes about 2.7 MB of docs and
corpus prose. When the loop is slow, agents batch their edits, skip checks, or work against stale signals. A timing with
no ratchet drifts upward a little at a time and no single change ever looks guilty.

## Decision
- Clock A, the inner loop (per edit and per PR): tsgo incremental, oxlint and ast-grep on changed files, the affected
  gates, and the affected tests. Each per-file tool runs at p50 <= 250 ms. Inner `siso verify` p95 <= 5 s. [DERIVED: threshold set by this ADR]
- Clock B, trunk and nightly (`siso verify --full`): radar, skill evals, god-questions, flywheel-fresh, doc-gc,
  unsourced-numbers, stack, repo-map, mutants, DST explore and crucible. Nothing that ignores the changed code runs on Clock A.
- The Clock-A tree key excludes `docs/`, `corpus/`, `.out/` and `scratch/`.
- Every Clock-A step is cacheable by (tree, step inputs). `NEVER_CACHED` is limited to steps that judge enforcement
  itself, and those run on Clock B.
- A tool that is missing, on the wrong platform, or exits non-zero with empty output is red. A missing tool never counts
  as a skipped pass.
- `packages/bench/budgets.json` only ratchets down. A raise in any `max*` field must be paired with an ADR amendment.
  If 3 consecutive trunk runs land >= 20% under a budget, `--write` tightens it. [DERIVED: threshold set by this ADR]
- Output bytes and tokens are budgets too. An agent-facing command's stdout is part of the loop latency.
- The ledger is append-only and keyed by (tree sha, platform, arch, host class). Loaded hosts use a declared `--multiplier`.

## Measured baseline (Apple M4, v2.4.0, `node bin/siso-bench.ts --runs N`, p50)
| Bench id | p50 | Budget (p50) |
|---|---|---|
| `ast-grep-1f` | 11.3 ms | 105 ms (v2.8.0) [DERIVED: ~3x the v2.7.0 p50 34.5 ms, BEDROCK-STATUS.json] |
| `oxlint-1f` | 33.3 ms | 125 ms (v2.8.0) [DERIVED: ~3x the v2.7.0 p50 40.4 ms, BEDROCK-STATUS.json] |
| `unit-test-1f` | 83.0 ms | see `budgets.json` |
| `tsgo-warm` | 90.4 ms | see `budgets.json` |

The inner loop ships as `node bin/siso-check.ts --inner` (typecheck, oxlint, ast-grep-scan, gates) and
`--fast <files>`; typecheck runs `tsgo --incremental --tsBuildInfoFile .out/tsgo.tsbuildinfo`. With the cache off
(`--fast`, `--no-cache`) the whole-tree hash is skipped entirely. `--full` (the default) keeps all 26 steps.

## Enforcement
- `node bin/siso-bench.ts --check` (also `siso bench`): exits 1 on any p50/p95/bytes/tokens breach or a non-zero command exit. It is a
  required CI job on trunk. [exists]
- `packages/bench/ratchet.test.ts`: diffs `budgets.json` against the merge-base. Any raised `max*` fails unless the same
  diff touches `docs/adr/`. [new (planned): not built yet]
- `bin/siso-check.test.ts`: asserts the default step list is the FAST allowlist, `FAST ∩ NEVER_CACHED = ∅`, and that the
  tree key ignores a planted change under `docs/` or `corpus/`. [extend]
- Fail-closed fixture: a 0-byte placeholder for `node_modules/.bin/ast-grep` must make `siso check` exit 1 with
  `wrong-platform binary?`. [extend `bin/siso-check.test.ts`]
- New bench rows: `verify-inner` (p95 <= 5000 ms) and `ctx-slice` (`npm run ctx <slice>`, <= 1024 tokens). [new rows (planned)] [DERIVED: threshold set by this ADR]

## Deletion / Sunset Trigger
- tsgo or oxlint ship a resident daemon or LSP mode that is natively under budget: delete `.out/gate-cache.json` and
  the custom affected-file mapper.
- `node --test` or the forge ships native affected-test selection: delete the warm-suite selection in `packages/testloop`.
- A Clock-B step catches 0 unique defects in 90 days (ledger shows no red that another step missed): delete the step.
- The host fleet becomes uniform, with one host class: delete `--multiplier` and keep one set of absolute budgets.
