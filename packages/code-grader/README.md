# code-grader · 100 deterministic signals, zero AI

Rates any TypeScript / Postgres / React repo in 100 distinct ways across 7 layers, from one walk of the disk.
No model calls, no network, no npm dependencies (Node 22 stdlib only). Same repo in, same bytes out.

```
node bin/siso-grade.ts --repo DIR                 # scorecard: overall, 7 layers, ceilings, top 10 fixes with file:line
node bin/siso-grade.ts --repo DIR --verbose       # ... plus every signal
node bin/siso-grade.ts --repo DIR --json          # canonical JSON (sorted keys) on stdout
node bin/siso-grade.ts --repo DIR --out GRADE-100-REPORT.json --html grade.html --min-score 90
node bin/siso-grade.ts --repo DIR --agent         # NDJSON punch list for coding agents (top 5 fix groups)
node bin/siso-grade.ts --repo DIR --agent --only L3.03 [--verbose]   # one signal or ceiling; --verbose = every hit
```

`--min-score N` exits 1 below N (CI gate); `--top N` sets how many groups `--agent` prints; bad arguments exit 2.
In code, import from `index.ts` (the package front door): `gradeRepo`, `gradeRepoWithFacts`, `fixGroups`, the renderers.

## Scoring

Each signal returns a score 0..1 and the file:line hits behind it, or `n/a` when the repo has nothing it measures
(no SQL, no UI...). A layer is the mean of its applicable signals (x100); the overall score is the mean of the 7 layers.
Grades: A+ >= 97, A >= 93, A- >= 90, B+ >= 87, B >= 83, B- >= 80, C >= 70, D >= 60, F below.
A fix's gain is the points the raw score rises by when that signal reaches 1.

Hard ceilings, which no amount of good work elsewhere lifts:

| ceiling | trigger |
| --- | --- |
| 55 | SQL built by concatenation, a shell command built from values, or a known-format plaintext secret |
| 65 | a production `bin/` ships a stub-port marker |
| 74 | a skipped or todo test |
| 79 | a `specs/` file imports implementation code (a `pillars` or `apps` folder) |
| 79 | `LOCK.sha256` missing (or a `specs/` folder without one) or not verifying |

Every signal and ceiling has a precision (`high` / `medium` / `low`: how often a hit is a real problem). Only a
`high`-precision ceiling lowers the score; a lower one is listed as advisory. All five built-in ceilings are `high`.

## Agent output (`--agent`, and `groups` in `--json`)

One fix group per failing signal or ceiling, ranked by points per edit. Line 1 of `--agent` is a summary (score,
ceilings, group count, the next command); each following line is one group:

| field | meaning |
| --- | --- |
| `signalId`, `layer`, `precision`, `verifyFirst` | which check; `verifyFirst` is true below `high`: read the samples before editing |
| `pointsGain`, `editCount`, `pointsPerEdit` | points the fix is worth, edits it takes (hits, or 1 for a config/receipt fix), the ratio |
| `why` | one-sentence root cause with the measured value |
| `exactFix`, `fixSafety` | the concrete change; `safe` (apply blind), `review` (mechanical, read the diff), `manual` (needs design) |
| `verifyCmd` | re-grades just this id; prints `"status":"pass"` once it is clean |
| `falsePositiveCmd` | the same with `--verbose`: every hit with its source line, to judge a false positive in one step |
| `samples` | up to 3 `{ file, line, snippet }` real source lines (secrets redacted, <= 160 chars) |
| `beadStub` | `{ title, signalId, files, acceptance }`, ready for an issue tracker |

## The 7 layers

1. Type & data-shape discipline (14): strict flags, `any` / `as` / `!` density, suppressions, branded ids and minor-unit
   money, optional safety caps, exhaustive switches, `satisfies`, enums, validated JSON.parse, exported return types,
   ambient clock in cores, float money.
2. AST, complexity & lint hygiene (15): file and function size, nesting, cyclomatic proxy, import cycles, mutating
   sorts, console.log, swallowed catches, dynamic RegExp, effect fetches, unbounded Promise.all, fetch timeouts,
   Number() arithmetic, symlink-safe main-guards, ast-grep/oxlint receipts.
3. Architecture & reachability (14): entrypoint reachability, orphans, deep imports, dead exports, stubs, slice
   cycles, core purity, AGENTS.md size, kernel deps, secrets, live-host/email leaks, kit.lock drift, manifests, budgets.
4. Schema, migrations & wire (15): migration numbering, orphan SQL, table alignment, privileged roles, role-name
   branches, Idempotency-Key, integer money columns, one contract package, client/server route wiring, /health sha,
   systemd units, FOR UPDATE safety, export LIMIT traps, route manifest freshness, one error envelope.
5. Property, concurrency & simulation (14): DST seeds, pass rate and invariants, property tests, conservation,
   idempotency replay, crash recovery, races, clock injection, sleeps in tests, parser fuzz, boundaries,
   delete-before-await, deterministic JSON, teardown.
6. Proof quality (14): mutation score, skip/todo/only, tautologies, real-I/O share, runner hygiene, test/prod ratio,
   scar regressions, non-vacuous parity, distinct PIDs, three-run repeat receipt, CI zero-cancel, affected graph, migration
   guard, PITR drill.
7. Spec vault & security (14): specs boundary, LOCK.sha256 coverage, conformance, FLOW-MAP.json DAG, pixel oracle,
   UI anchor lock, attack-class crucible, telemetry redaction, secrets in logs/fixtures, CSV formula guard, security
   headers, WAL encryption, scar-ledger freshness, cross-vendor audit.

## Receipts

Signals that grade a run (mutation, DST, pixels, conformance, crucible, PITR, repeat, lint, audit) read any committed
JSON whose name says it is a run record (`*receipt*`, `*report*`, `*result*`, `*audit*`, `*drill*`...). They look for
`passed`/`total`, `passed`/`failed`, `ok`, or `status: "pass"`, plus kind-specific keys (`mutationScore`, `seeds`,
`rpoSeconds`, `runs`, `vendors`) and ISO dates for freshness (30 days behind the newest of HEAD and all receipts).

## Configuration (optional `grade.config.json` at the repo root)

`exclude` (path prefixes), `liveHosts`, `sliceRoots` (default packages, pillars, apps, services, libs, modules),
`sliceBudgetLoc` (default 12000), `frontDoors` (basename globs a slice may be imported through; default
`["index.ts", "mod.ts", "*.api.ts"]`, also read from `gates.config.json`). A slice with no `package.json` but a front
door at `<sliceRoot>/<name>/` still counts as a package for the one-contract-package check.

## Wire graph census (`--census`)

`siso-connected-check --census [--strict] [--explain FILE] --repo DIR --config FILE` sorts every code file: loaded by
production, by another group you name, by tools, types only, tests only, named only in text, or by nothing (deletable).
Config: `{ "entrypoints": ["src/server.ts", "bin/*.mjs"], "groups": [{ "name": "off", "entrypoints": [] }],
"tools": ["ops"], "scope": ["src"], "maxUnused": 0 }`. `entrypoints` may be an HTML page. `--strict` fails on a missing
entrypoint, a broken relative import, or more unused files than `maxUnused`. Nothing counted means NOT MEASURED (exit 2).
A graph cannot follow `import(name)` or `import.meta.glob`; those are listed so you check them before deleting.

## Proof

`node --test "**/*.test.ts"`: a clean fixture repo scores 100.00 A+ with all 100 signals applicable; one planted
defect per signal lowers exactly that signal; each ceiling pins a planted repo at its cap; the CLI's JSON is
byte-identical across runs; a generated 2,400-file repo grades in under 5 seconds; the host repo's
`bin/siso-oss-check.ts` proves the pack holds no client names, domains, emails, secrets or personal paths. `signals/false-positives.test.ts` pins the
false positives found on a real monorepo: `{ todo: 1 }` data is not a skipped test, ARIA `role === 'button'` is not a
role branch, a `*.api.ts` front door is not a deep import.
