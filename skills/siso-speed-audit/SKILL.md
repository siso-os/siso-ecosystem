---
name: siso-speed-audit
description: Ask why any repo's CI is slow with `siso ci reason` (24 first-principles checks with fixes), then audit its build, verify, and test latency with `node bin/siso.ts speed-audit`, run a zero-RAM static `--scan-suite` X-ray, diagnose why any step or test exceeds 100ms or 1000ms using 16 structural physics killers, rearrange clocks and execution (tsgo --incremental, barrel-pruned siso-test, lazy --service-daemon, tmpfs/APFS DB pools, incremental doctor cache, fail-fast cached mutation gates), and ratchet timings across versions. Use whenever a build, check, or test suite takes seconds or minutes, or before tagging a release on Bedrock or any client repo.
reviewBy: "2027-03-09"
---

# siso-speed-audit
## Start here: ask why before you measure
In any repo run this first. It only reads files and starts no test:
```sh
npx siso-ci reason --repo "$PWD" --json                  # anywhere
node "$FLEET/bin/siso.ts" ci reason --repo "$PWD"        # from a Bedrock checkout
```
Work from the top: findings are sorted by an estimated size, so time the step before and after. For each, answer its `question`, read its `evidence` lines (the scan cannot know intent), apply `fix` with `command`, and hold it to `guard`. Delete the check first; if it must run, move it to a later clock, then cache it, then warm it, and only then rewrite it in Rust.
- Browser (`FP-11`, `FP-13`, `FP-14`): Tier 0 skips a page whose bundle, harness, browser and data hashes are unchanged; Tier 1 mounts pages in `happy-dom` or `linkedom`; Tier 2 keeps one warm `chrome-headless-shell` in `ChromePoolDaemon`. Only Tier 2 signs off layout.
- Rust and hooks (`FP-12`, `FP-19`, `FP-20`, `FP-23`): use the binary that is already here, share one workspace and cache, test each rewrite against the slow tool, bundle tools by domain (checks, agents, machine), and answer the common hook call in a compiled program.
- Database and cache (`FP-02`, `FP-07`, `FP-08`, `FP-15`): one template for each schema hash and a clone for each test; reuse only a pass, keyed on everything it read, and keep trunk a full run.

## Then run the CI benchmarks
Run `node "$FLEET/bin/siso.ts" ci-bench --repo "$PWD" --mode fast` and add `--save .siso/ci-bench.baseline.json` to opt into the consumer ratchet.
Off-laptop, replace fast mode with `--mode full --with-actions` for paired timings and queue evidence.
Repeat the same mode with `--compare previous.json --fail-on-regression` and optionally `--export-eval results.jsonl`.

## 0. Compute hygiene and zero-RAM static X-ray first
Never run a full cold suite, browser E2E, or heavy typecheck on a memory-constrained laptop when a secondary build host or CI box is available. Start with the static `--scan-suite` X-ray (`0` tests executed, sub-second, zero RAM spike):

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --scan-suite --save .out/suite-xray.json
```

## 1. Measure real timings (one command on any repo)
```sh
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --save .out/speed-before.json

# Time specific test files or build commands directly
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --measure-tests "test/a.test.ts,test/b.test.ts" --save .out/tests-before.json
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --cmd "typecheck=node_modules/.bin/tsc -p tsconfig.json --noEmit" --cmd "lint=node_modules/.bin/oxlint ."

# Parse any CI or verify log for an instant Pareto breakdown
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --ci-log .out/verify.log

# Replay real PR history to measure selector fallback distribution and seeded recall (zero missed full-suite kills)
node "$FLEET/bin/siso.ts" ci pr-bench --repo "$PWD" --replay 15 --seed-recall 5
node "$FLEET/bin/siso.ts" ci preflight --repo "$PWD" --mode plan
```

Default thresholds flag `< 100 ms` as `FAST`, `100..999 ms` as `SLOW`, and `>= 1000 ms` as `HOT`.

## 2. Diagnose with the 16 physics killers
| Root cause | What is wasting time | Structural cut |
|---|---|---|
| `NESTED_META_RUNNER` | Full mutant sweep, prover, or nested `node --test` inside a unit test | Test the engine on synthetic fixtures in `npm test`; run full sweeps on trunk with fail-fast TAP kill and tree-SHA verdict cache |
| `SPAWN_STORM` | Cold `node` or `git` subprocesses in a loop per test case | Import library functions or `main()` in-process (keep 1 CLI smoke test); CoW/hardlink clone 1 pristine fixture |
| `EXTERNAL_INFRA_BOOT` | Booting Docker, Postgres, Quint/JVM, Caddy, or Chromium per test | Share 1 browser with concurrent CDP tabs; lease DBs from a schema-keyed PGDATA snapshot pool (APFS `clonefile` or `/dev/shm`) |
| `RECURSIVE_TREE_COPY` | `cpSync(..., { recursive: true })` copying repo trees into `/tmp` | Use hardlink/APFS CoW `clonefile` or materialize once in `before()` and verify targeted mutations |
| `FULL_REPO_WALK` | Scanning all files or full git history on every edit | Use incremental per-file content cache (`.out/siso-v2-cache.json`), single-pass unified `ast-grep`, and parallel JS workers |
| `COLD_COMPILER_OR_NPM` | Cold JS `tsc` or `npm run` wrappers on hot checks | Switch to TypeScript 7: `tsc --noEmit --incremental --tsBuildInfoFile .out/tsgo.tsbuildinfo`, content-cached parallel builds, and direct bins |
| `UNSIGNED_REPROOF` | Re-running all verifiers locally because witness receipts lack signatures | Sign receipts in CI or run live reproof asynchronously on trunk |
| `SLEEP_OR_SERIAL_WAIT` | Wall-clock sleeps or sequential `await` over independent tasks | Inject fake clocks, bound-parallelise independent gates and proof checks, and shard deterministic sims across `worker_threads` |
| `BARREL_TAINT_ISOLATION` | Pure tests forced into `isolation=process` via mixed barrel re-exports | Run via `siso-test` (barrel-pruned reachability puts pure tests into `isolation=none`) or split pure barrels |
| `UNPOOLED_DB_OR_DISK_TMP` | Unpooled `Cluster.start`/`initdb` per file or `FILE_COPY` on disk `/tmp` | Boot a sharded warm pool via `siso-test --service-daemon` + `pg-pool-daemon.ts`, pin `LC_ALL=C`, set `SISO_PG_TMP=/dev/shm` |
| `IMMUTABLE_REHASH_LOOP` | Repeatedly hashing unchanged git commits or calling full `verifyTree` per test | Memoize hashes once per immutable commit SHA (byte-budgeted), hoist cross-file token hash memos into a `WeakMap`, and skip unused log formatting when tracing is off |
| `SELF_RATE_LIMIT_OR_RETRY_SLEEP` | Route sweepers or tests sleeping on local 429 rate-limiter cooldowns or running serial `scrypt` loops | Assign RFC 2544 (`198.18.0.0/15`) per-op client IPs in sweeps (plus a positive single-IP 429 control) and batch rate-limit `scrypt` probes in parallel |
| `HEAVY_IN_FAST_CLOCK` | Chromium E2E, ffmpeg encoders, multi-hundred-run sims, or full-mount hashes in default `npm test` | Partition into `test:fast` (pure + pooled) and `test:heavy` (browser/sim/compiler/hash on trunk) with a manifest partition test |
| `TYPES_STRIPPED_EVERY_PROCESS` | Node 22 strips every `.ts` file again in each test process; its compile cache does not keep the result | `siso-test` keeps the result; elsewhere set `NODE_OPTIONS` to what `node "$FLEET/packages/testloop/strip-cache.ts"` prints and give `NODE_COMPILE_CACHE` a folder that outlives the job, or move to Node 24 |
| `FAKE_PROGRAM_BOOTS_NODE` | A test's stand-in for `git` or `ssh` starts Node on every call | Answer from a shell `case` or a prepared reply file |
| `PROMISES_TRACKED_BY_TEST_RUNNER` | `node:test` follows every promise on its own thread, so a simulation with many awaits pays for each one | Run the scenarios in a `worker_thread` and assert on what it returns; include a planted failure and a crash in the test |
| `CHATTERBOX_DB_OR_PROCESS_MUTANTS` | Multi-statement read-check-write SQL loops, serial per-route session INSERTs, or 1 OS process per pure mutant | Collapse read-check-write SQL into 1 atomic writable CTE, bulk-insert sessions via `unnest`, and run pure mutants in `worker_threads` + Node 22 `module.registerHooks()` with zero-baseline warm tree-SHA cache (confirming survivors/timeouts via subprocess) |
| `UNTRACED_FS_OR_SHARD_POISON` | Non-Linux `siso-test` falling back to `wholeTree` on `node:fs` tests, or root `before()` hooks poisoning `--experimental-test-isolation=none` shards | Bundle `ftrace.c` fallback on Linux, run pure-JS `--import fs-trace-hook.ts` (`syncBuiltinESMExports`) on macOS, isolate top-level `before()`/`after()` hooks, and use single-pass comment stripping (`//` before `/*`) |

## 3. Rearrange the three clocks with Bedrock primitives
Never let a heavy clock block a fast clock (and offload heavy iterative profiling to disposable Spot VMs on `/dev/shm` so developer laptops and build Minis stay unloaded; destroy Spot VMs immediately after pulling bundles back):

1. **Edit clock (`< 1 s`, local or remote build host):** TypeScript 7 `tsc --incremental` (use a temp `extends` tsconfig when a pinned repo config lacks `rootDir`), incremental `doctor()` (`siso-v2-cache/1`, bypass with `SISO_GATES_NO_CACHE=1`), and barrel-pruned `siso-test` verdict cache with `ftrace` (Linux) or `js-trace` (`fs-trace-hook.ts`, macOS).
2. **PR clock (`< 30 s`):** parallel `doctor`/`verify` (single unified `ast-grep` + parallel JS workers + `oxlint`), `test:fast` routed through `siso-test` with a lazy sharded DB pool daemon (`SISO_PG_TMP=/dev/shm` on Linux CI, APFS `clonefile(2)` + schema-keyed snapshot on macOS) that never boots on a warm cache hit. Keep per-job `TMPDIR` short (`/tmp/hm.XXXXXX/<n>`) so Unix socket paths stay under 104 bytes on macOS / 108 on Linux:

```sh
FLEET="${FLEET:-$PWD}"
# Lazy service daemon: boots once on cache miss, injects socket env, stops on SIGTERM, skipped on warm cache hit
SISO_PG_TMP=/dev/shm node "$FLEET/bin/siso-test.ts" \
  --service-daemon "node $FLEET/packages/db/pg-pool-daemon.ts" \
  --service-env SISO_PG_POOL_SOCK
```

3. **Trunk and release clock (async, parallel):** `test:heavy` (shared-Chrome concurrent tabs, worker-sharded deterministic sims merged in ascending seed order, in-memory worker-thread cached mutation gates), parallel metal-proof runners (longest-pole-first with bounded concurrency and fixed receipt order), content-cached parallel web builds (refresh cache inputs after prep before storing), and signed receipts. Before keeping any new concurrency, compare serial vs parallel per-operation verdicts to surface latent server races.

## 4. Prove the cut and ratchet across versions
After fixing the top Pareto offenders, re-run with `--compare`, verify exact finding/verdict/digest parity (cold vs warm and before vs after), and commit the updated baseline so future versions catch any creep automatically:

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/bin/siso.ts" speed-audit --repo "$PWD" --measure-tests "test/a.test.ts,test/b.test.ts" \
  --compare .out/tests-before.json --save .out/tests-after.json --fail-on-regression
```

Never weaken assertions, drop test cases, or disable gates to win speed. Delete redundant execution, preserve real-time invariants, and verify identical pass counts and verdict digests before and after.

## Diagnose full-suite latency with real dependencies
Measure hook-inclusive file duration, worker occupancy, acquisition and teardown separately. In Vitest JSON, startTime can begin at the first test body. Reconcile with a hook-inclusive reporter before blaming idle workers. Time a file with slow beforeAll and afterAll to calibrate. Keep setupFiles dependency-free. Trace transitive imports to catch barrels loading the database driver or application core into every DOM, shell and pure unit worker.

### Lease real PostgreSQL 16 databases
Measure acquisition, reset, fingerprint and wall time separately. Keep real SQL and isolation.

1. Start a loopback node:http broker, lazy-opening PostgreSQL on first acquire. A database-free run does zero database work. Stub global fetch to throw and prove lease traffic still works.
2. Replace per-file CREATE DATABASE ... TEMPLATE ... STRATEGY FILE_COPY and DROP with reusable slots. Hold a session advisory lock on a dedicated control connection for the entire lease. Read the pg_database comment under lock. Only reuse an exact `clean v2 tpl=<hash> fp=<fpHash>` for the expected baseline. Mark dirty durably before handing out a slot. On disconnect quarantine it, drain orphan connections and rebuild.
3. Disable autovacuum once on each disposable slot's test tables only. After draining clients, empty tables, reset sequences and restore baseline fixtures. Schedule deterministic VACUUM on emptied tables outside transactions and finish before reuse. Background autoanalyze can race LOCK TABLE ... NOWAIT with SQLSTATE 55P03.
4. In one round trip hash stable ordered catalog definitions (relations, columns, defaults, constraints, indexes, functions, triggers, policies, privileges and extensions), migration records in schema_migrations and pg_db_role_setting. Resolve object names before hashing, normalizing only the slot schema identifier to __slot__. Compare with the trusted template fingerprint. Drop and reclone on any drift, missing evidence or cleanup failure. Publish clean last, then unlock. Plant a migration, ALTER ROLE setting and index independently.
5. During sweep(), acquire the same template advisory lock as builders and verify zero pg_stat_activity sessions for a *_build database before dropping it. Skip busy builds. Race two builders and kill a lease holder to test recovery.

### Browser and process costs
Scope Playwright form locators to the mounted demo container. A header search can unmount the demo before interaction. Assert each expected form was exercised and stayed mounted.
Serialize database writers on lane 0. Parallelize read-only journeys in isolated browser contexts with stable data and an advisory lock around shared template creation.

Cache shell fixture snapshots across files by hashing every source script, fixture, path, mode and relevant input including uncommitted edits. HEAD alone misses changes. Elect a builder with atomic mkdir, record owner PID and start time, reclaim only a confirmed dead owner under a recovery lock, then publish by atomic rename. Copy into private scratch with APFS cp -cRp or fs.cpSync fallback. Use direct exec unless signal detachment is explicitly requested. Restrict shorter polling and timeout overrides to tests and verify unchanged production defaults. Test concurrent cache misses, a killed builder and a dirty fixture.

### Guard the fast path
- Compare discovery with an independent suite manifest. Positional directory filters can drop ops or vaccine tests. Require positive integer workers, exit zero, executed suites, positive passes and explicit completion for every workflow and viewport.
- After each await, synchronously recheck ready leases and active resets before parking. Close initialized coordinator and seed pools on failure. Include pg_sequence, pg_rewrite and pg_db_role_setting in the DDL fingerprint and hash the serialized reset plan into the marker.
- Serialize publishers. Invalidate the stamp before writing any output, then atomically publish the complete SHA-256 manifest. Verify every file before reuse, including after an interrupted rebuild or revert.
