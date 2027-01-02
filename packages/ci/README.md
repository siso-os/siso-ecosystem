# SISO CI

Start with the question you need answered. The local engine owns scheduling and freshness. Each repository owns its impact rules, test runner and merge policy. A successful focused test is evidence about those tests alone.

## Run the installed tools in another repository

Install a pinned Git revision or packed tarball of `@siso/ecosystem` with Node 22.18 or later. Node cannot strip TypeScript inside `node_modules`. The npm `prepare` script generates the entry points in `.out/speed/` from TypeScript. Allow preparation for Git installs, or install a prepared tarball with scripts disabled.

Commit a `bedrock-ci.json` at the consumer root. Treat this file like an npm script and run it only from a checkout trusted to execute commands.

```json
{
  "checks": [
    { "name": "types", "cmd": ["node_modules/.bin/tsc", "--noEmit"], "cache": true },
    { "name": "lint", "cmd": ["node_modules/.bin/oxlint", "src"], "cache": true }
  ],
  "testGlobs": ["spec/**/*.test.ts"],
  "proofLockout": ["tools/verify"]
}
```

```sh
node_modules/.bin/siso-check --repo . --json
node_modules/.bin/siso-test --repo . --changed --base HEAD --json
node_modules/.bin/siso-diff-mutants --repo . --base HEAD --direct
```

Each check is an argument array executed at the root without a shell. Only mark deterministic, read-only commands as cacheable. Local `siso.static-cache/3` receipts in `.out/static-cache` bind the worktree, command, environment, UTC day and shared Git key. Missing keys, changed inputs and failed checks never earn a pass. The repository profile supplies commands for every preset. Without a profile the original Bedrock checks apply.

Changed runs use the native fact index when available and warn before falling back to TypeScript. To opt into line selection, record coverage on the base commit with `buildSymbolMap` and `writeSymbolMap` from `@siso/ecosystem/testloop` at `.out/symbol-select/symbol-map.json`. Run the suite once to warm local verdicts. Then use `siso-test --select=symbol --base HEAD`. Only previously green pure graph tests with matching recordings can be narrowed. A missing or invalid map leaves graph selection in place. Five percent of symbol exclusions run fresh and every eighth changed run executes the whole selected shard uncached. A failed audit fails the run. Keep `.out/` out of Git.

Each checkout learns costs in `.out/test-cache/test-costs.json`. Copy that table to `test-costs.json` at the standalone root for a stable split across machines. Every shard must use the same committed table. The runner also accepts the original `packages/testloop/test-costs.json` layout. For Node 22, `stripOnceFlag()` from `@siso/ecosystem/testloop/strip-cache` returns the preload flag for other test workers using `NODE_COMPILE_CACHE`.

Use `siso-proof-passport --issue` or `--verify` with `--manifest FILE --signer-pub FILE --commit SHA --tree SHA --repo DIR` in addition to the passport arguments. This verifies the pinned `siso.ci-manifest/2` and current inputs, then binds its exact bytes to the `ciProofDigest` slot of `siso.proof-passport/1`. The issuer still supplies the other proof slots. Existing prototype check receipts remain readable. Pass the checkout root to the legacy verifier to add the configured lockout paths to its mandatory protections.

## Set up a repository with one command

```sh
npx siso-ci init --dry-run   # show both files
npx siso-ci init --write     # write bedrock-ci.json and .github/workflows/ci-fast.yml
```

It reads `package.json`, `pyproject.toml`, `Cargo.toml` and `go.mod`, and a mixed repository gets the checks of each. Force one with
`--profile ts-node|node|python|rust|go`, or take `local-only` or `local-only-pdpl` for a self-hosted runner behind the data fence below.

| Profile | What it adds |
| --- | --- |
| `node` | Node 24.22 in the workflow and in a `doctor` gate, and the tests through `siso-test` when the script is a plain `node --test`. `--passport` also signs a green trunk push and skips a commit that has the proof. |
| `python` | A `doctor` gate for `python3` or `uv`, and pytest shared out by file over four processes, unless the project sets its own `testpaths`, `python_files`, `norecursedirs` or `addopts`. |
| `local-only-pdpl` | For personal data that may not leave your machines: the fence with `noEgress` and a list of files that carry data or keys. |

`node` and `python` also measure `.github/ci-bench.baseline.json`, which the workflow lets only improve. `--shards N` spreads their test files
over N machines. `init` turns on `pgPoolMode: "recycle"` when the project depends on a PostgreSQL client and runs on a hosted runner,
and `sql-safety` with its built-in guard when it finds a migrations folder. A `sandbox` gate needs an entry that only you can name.
A profile says so when it cannot set a part up. `--ref SHA` chooses the pinned commit. A file with other content is never replaced. The same package has these commands, which also run as `siso ci <name>`:

| Command | What it answers |
| --- | --- |
| `lane-gate --base SHA --workflow FILE --job NAME --paths "ios/**"` | Can this job be skipped? One JSON line with `skip` and the reason. Add `--github-output` for a job output. |
| `digest --log FILE --exit-code N` or `digest --receipt FILE` | What failed, in less than 4 KiB, without secrets or machine paths. Exit 0 green, 1 red, 2 proves nothing. |
| `shard --shard 2/4 --files -` | Which files does machine 2 of 4 run? Each file lands on exactly one machine. |
| `fast-env -- COMMAND` | Runs a command in the environment described below. |
| `doctor` | Does this machine have the needed Node, Git and tools? With `--config-path bedrock-ci.json` it checks the contract and what its `doctor` gate asks for. |
| `reason --json` | What makes this CI slow, should the work exist at all, and what fixes it? See [below](#ask-why-the-ci-is-slow). |
| `run --clock edit\|pr` | Runs the contract without the kit: checks, tests, `doctor` and the data fence. |

**`run` without the kit.** `fast-gates` and the other gates need the whole kit, so the published `run` stops before any check when the contract
has one. `--without fast-gates` runs the rest and names it under `notRun`. Tests of a `siso-test` lane run with `node --test` on the same files.
The trunk clock needs the kit.

**Lane gate.** It compares the job's own block, so a pin bump in another job skips this one. It also compares the workflow's `env`,
`defaults` and `permissions`, because the job inherits them, and the local actions the job uses. It runs the job when the base is
missing, any file was deleted, the YAML has anchors or tabs, or the change touches the contract or `proofLockout`. Name lanes in the contract
with `"lanes": [{ "id": "mac", "workflow": ".github/workflows/ci.yml", "job": "mac", "paths": ["ios/**"] }]` and ask with `--lane mac`.
Fetch enough history for the merge base.

**Fast environment.** `siso ci run` gives every check: temporary files in `/dev/shm` when 512 MiB are free (`SISO_CI_TMPFS=0` turns it off),
its own cache, config and state folders, UTC, a Node compile cache, job counts that fit the container's CPU and memory limits, and lld for Rust
when it is installed and neither the environment nor Cargo config chose flags. Go, uv, pip and Playwright keep their warm stores.

**Failure digest.** A failed stage ends with the digest on stderr, as JSON on stdout and in the job summary. Output over 8 KiB goes to
`.out/ci/logs/`, or into a closed group on Actions. `failureFingerprint` stays the same when only times, line numbers or order change.

**Data fence.** `"residency": { "mode": "local_only", "forbiddenPaths": ["**/*.dump"] }` stops the run before any check when a `SISO_R2_*`
setting is present, the runner is hosted by GitHub, a check would receive a secret, or a forbidden file exists, also one that Git ignores.
Such a repository saves no cache and publishes no proof. `"noEgress": true` also refuses a workflow or local action that names a runner other than
`self-hosted`, an upload, codecov or coveralls action, a cache action or a `cache:` setting, and settings of Turborepo, Nx, Bazel or sccache for
a remote cache. It reads names, so a script that uploads by itself is not seen. The
reusable workflow still asks GitHub's cache for a trunk snapshot, which such a repository never saves. `"syntheticOnly": true` states that all fixtures are made up and allows hosted runners.

## Run one contract on three clocks

For the [reusable workflow](../../.github/workflows/ci-fast.yml), add the clock selections and policy to the same
`bedrock-ci.json`. Each clock selects one or more distinct names from `checks`. Existing profiles still work with
`siso-check` and `siso-test`. The versioned profile rejects unknown fields, duplicate keys and invalid selections.

```json
{
  "schema": "siso.bedrock-ci/1",
  "checks": [
    { "name": "types", "cmd": ["npm", "run", "typecheck"], "cache": true },
    { "name": "tests", "cmd": ["npm", "test"] }
  ],
  "clocks": { "edit": ["types"], "pr": ["types", "tests"], "trunk": ["types", "tests"] },
  "runner": { "runsOn": "ubuntu-24.04", "cacheDir": "build", "pgPoolMode": "auto" },
  "gates": { "static": true },
  "cachePolicy": { "edit": "read-only", "pr": "read-only", "trunk": "on-success" }
}
```

Run `node_modules/.bin/siso-ci run --clock edit` locally. Use `--clock pr` for the full PR plan.
For a source checkout use `node /path/to/bedrock/bin/siso.ts ci run --clock pr` from the consumer.
Use `--config-path ci/checks.json` for a different profile. Paths resolve from the consumer root.

Add either or both of these gates to run them on PRs and trunk.

```json
{
  "static": true,
  "wiring-gate": { "config": "wiring-gate.config.json" },
  "speed-audit": { "compare": "ci/baseline.json" }
}
```

[Wiring](../wiring-gate/README.md) runs first. Speed comparison measures fresh checks once, using their timing log.
Generate a baseline from a reviewed run with `siso-check --no-cache > checks.log` followed by
`siso-ci audit --ci-log checks.log --save ci/baseline.json`. A missing, malformed or unrelated baseline fails the job,
as does a regression reported by speed-audit.

### Share the tests out by file

`runner.tests` names one check whose test files `run` gives out itself. The check stays a plain command, so it also works without `run`.

```json
"runner": { "runsOn": "ubuntu-24.04", "cacheDir": "build", "pgPoolMode": "off", "tests": { "check": "test", "with": "siso-test" } }
```

- `"with": "siso-test"` replaces a plain `node --test`. Files that share safely run together and the rest get warm workers
  ([testloop](../testloop/README.md)). `edit` and `pr` serve verdicts of unchanged files, `trunk` runs all. It needs `testGlobs`, and stops when
  `node --test` would also find a file that they leave out.
- `"with": "file-shards", "globs": ["**/test_*.py"], "processes": 4` appends the files to the command and runs it in that many processes, each
  with its own temporary, cache and state folder. Use it for tests that do not share a port or database.

The other checks run first, and a red one ends the run. With `--shard i/N` each machine gets its own test files.

### Bedrock's own contract

[bedrock-ci.json](../../bedrock-ci.json) states Bedrock's checks for the doctor, the coverage report and proof lockout. `siso-check` in this checkout
keeps its own list and refuses to take one from a contract, so `siso ci run` does not run on Bedrock itself. The file names no `testGlobs`,
so the tests are still found through `package.json`.

### Opt in to verification stages

These gates need no extra tool unless stated:

- `"fast-gates": true` runs `doc-links` and `secrets`. `{ "only": ["doc-links", "no-prod-stubs"] }` names others, `{ "only": "all" }` runs all nine.
  The other seven need the native `siso-fast-gates` binary, and the stage fails without it.
- `"sql-safety": { "migrations": "db/migrations", "additive": true, "requireRls": true, "protect": ["accounts"] }` checks migrations. It needs
  pgfence and squawk, or `"staticOnly": true` for the built-in guard alone.
- `"doctor": { "node": "24.22", "tools": ["cargo"], "paths": ["Cargo.lock"] }` stops on a machine that is not ready.
- `"warm-evict": { "maxBytes": "8g", "maxIdleHours": 72 }` holds `~/.cache/siso-ci/warm` to a budget. Only a trusted trunk push removes anything.

`run --shard i/N`, or the workflow input `shard`, runs one machine's share of the checks. The gates run on every machine. A shard never publishes.

Add the stages you need to `gates`. They run on all three clocks. Omitting them preserves the original plan.
This example checks a project whose mutation target contains `export const size = 1;`.

```json
{
  "static": true,
  "fast-gates": true,
  "narrowTsgolint": { "targets": ["use.ts"], "modules": ["save.ts"], "globals": ["types.d.ts"] },
  "mutation-gate": {
    "target": "size.ts",
    "tests": ["size.test.ts"],
    "mutants": [{ "id": "larger", "offset": 20, "from": "1", "to": "2" }]
  },
  "app-checks": { "adapter": "ci/backup.ts" },
  "evidence-ledger": true,
  "action-verification": { "required": ["fast-gates", "narrowTsgolint", "mutation-gate", "app-checks", "static"] }
}
```

The following optional gates also run before static checks. Add individual entries to the same `gates` object.

```json
{
  "static": true,
  "healer": { "targets": ["src/read.ts"] },
  "sandbox": { "entry": "ci/smoke.ts", "required": true },
  "curator-gate": { "base": "ci/base", "head": "ci/head", "item": "ci/item.json" },
  "cost-ledger": { "input": "ci/spend.json" }
}
```

- `healer` reports deterministic fixes without writing. Fixable or broken files fail the clock. Protected files stay untouched.
  Run `node bin/siso.ts heal --check src/read.ts` from Bedrock or `siso-heal --fix src/read.ts` to apply fixes explicitly.
- `sandbox` runs only the named Node entry under Linux Landlock, with read-only checkout and runtime access, a cleared
  environment, network denial and a 60-second deadline. Install `siso-sandbox` on PATH or set `SISO_SANDBOX_BIN`.
  On unsupported hosts or missing binaries the receipt reports `sandbox: "fallback"` and `ran: false`.
  Set `required` to fail in that case. A broken probe or failed confined run fails the gate. The entry never runs unconfined.
- `curator-gate` compares two checkout directories using the [curator item format](../scar-promote/flywheel/bin/siso-curator-gate.ts).
  Supply a trusted base with `.siso/gate.json` and its test command. Only `ACCEPT` passes.
- `cost-ledger` reads a JSON object with a nonempty `events` array of [SpendEvent](../scar-promote/flywheel/cost-ledger.ts) records
  and a `clientCapsCents` map. Each slug needs a cap. Combined shadow spend above it fails the clock.
  The receipt reports only the number of exceeded caps.
- `fast-gates` checks local Markdown links and secrets. Install `siso-fast-gates` and `siso-fast-cas` on the runner PATH
  or build each in its Bedrock crate with `cargo build --locked --release`. Missing binaries use TypeScript.
  A failed native check fails the clock. The clock reports the structural engine and the evidence store separately.
- Install `oxlint-tsgolint` as a locked consumer dev dependency for headless `no-floating-promises`.
  List all project roots across targets, unchanged modules and global scripts or declarations. Only targets are linted.
  Unsupported project shapes use the original headless request.
- Mutation tests run in an isolated copy. List additional text inputs in `support`. Use UTF-16 offsets in the original source.
  Only assertion failures kill mutants. Successful trunk runs can share complete green results through the workflow cache.
- The app adapter exports one or more named objects matching the [app check functions](../gates/app-checks/index.ts).
  For example, export `emptyBackupIsRefused` implementing `BackupApp`. Each check must return `held`. Keep stdout for the worker.
- Action verification requires the exact set of observed stages, including `static`, any applicable wiring or speed gates
  and `pg-pool` when recycling. It verifies the signed observations before admitting their evidence families.
  To check recovery, add `"recovery": "ci/recovery.json", "limitSeconds": 60`. To validate a proposed write without sending it,
  add `"write": "ci/write.json"`. The documents use [RecoveryManifest, WriteRequest and WriteChecks](../teeth/action-verification/index.ts).
  The write document has `request` and `checks` fields. Use reviewed, synthetic inputs.
- Any new stage enables Ed25519 evidence. Set `evidence-ledger` alone to sign the original checks.
  The runner verifies the input ledger again after static checks and emits a `siso.ci-clock/1` receipt with the plan,
  public key, signed ledger and a local copy under `.out/ci/receipts/`.
  Keep build outputs in `.out/` since edits to the input tree invalidate the receipt. Retain the trusted clock output for replay.
  Each key lasts one run and proves integrity within that run. It does not identify the runner across jobs.

### Call the reusable workflow

Pin both references below to the same full commit SHA. The workflow checks out the engine separately and runs
`npm ci --ignore-scripts` if the consumer has a lockfile. The default Node version is 24.22.3. Set `runs-on` to match
`runner.runsOn` if changing the label. Use an isolated runner for untrusted code.

```yaml
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  checks:
    uses: siso-os/siso-ecosystem/.github/workflows/ci-fast.yml@BEDROCK_SHA
    with:
      ref: BEDROCK_SHA
      clock: ${{ github.event_name == 'push' && 'trunk' || 'pr' }}
```

`passport-reuse: true` skips the checks when this exact commit already has a proof from a green push to the default branch, as on a
scheduled or repeated run. A pull request has a new commit and tree, so it runs in full. The job looks for an artifact
`passport-<commit>` with `passport.json`, `passport.pub`, `manifest-trunk` and `signer.json`, and checks it with
`siso-proof-passport --verify --strict`. Forks, a change to the checks themselves, a missing file and any error end in the full run.
To publish passports, give the workflow the secret `passport-signing-key`: an Ed25519 private key in PEM form, for example the
`ci-signing-key.pem` that `siso ci proof keygen --out DIR` writes. After a green trunk push it runs the Node tests named by
`testGlobs` once more under a trace, signs the result and uploads it as `passport-<commit>`. A pull request or fork never reaches
that step. When a proof cannot be made the job warns and stays green, and the next run checks everything. Tests of other runners
cannot be proven this way yet. A private repository also needs the secret `passport-token`, which may read Actions.

The job restores a private copy under `.out/bedrock-trunk` beside the consumer checkout. `cacheDir` names a relative directory
inside that copy. Local runs use `.out/ci/<clock>/<cacheDir>`. Checks can read `SISO_CI_TRUNK_CAS_DIR`,
`SISO_TSBUILDINFO_DIR` and `SISO_PG_SNAP_DIR`. `pgPoolMode` sets `SISO_PG_PROXY_MODE` to `off`, `auto` or `on`.
With `pgPoolMode: "recycle"`, install PostgreSQL 16 on the runner. The clock starts a temporary pool, supplies
`SISO_PG_POOL_SOCK` and auto proxy mode to checks, then stops the daemon even on failure. Use `PgPoolClient.open()`
and release clone leases for clean reuse. Off mode emits a structured skip and never starts PostgreSQL.
Checks receive no signing key. Use only synthetic database fixtures and public cache data.
Only a successful default-branch push on the trunk clock can save the copy. Set `trunk` to `read-only` to disable saves.

## Use a trusted checkout

From the Bedrock root, use the current CLI. A client with a compatible pinned kit can use the kit's CI route instead.

```sh
node bin/siso.ts ci local --repo "$repo" --mode graph > "$scratch/graph.json"
node bin/siso.ts ci local --repo "$repo" --base origin/main --mode plan
node bin/siso.ts ci local --repo "$repo" --mode focus
node bin/siso.ts ci local --repo "$repo" --mode audit
node bin/siso.ts ci local --repo "$repo" --mode pr
```

Keep output outside the checkout or in an ignored directory. Git sees an untracked report as an input, including when shell redirection creates it before planning.

| Mode | Work and evidence |
| --- | --- |
| graph | Export files, tests and directed consumer-to-input pairs. |
| plan | List selected files, audit sample and fallback reasons. The default base is HEAD, so a committed branch needs an explicit base. |
| focus | Run affected tests. A broad change can select the whole suite. |
| audit | Run the union of selected tests and the deterministic sample of other tests. |
| pr | Require a clean checkout and resolve the base, defaulting to origin/main. The native command is the Bedrock push check. An adapter can enforce a speculative merge. Inspect its receipt for the actual scope. |

Diagnostics go to stderr and the local report goes to stdout. Check mode, status and executed together. A plan or graph has no test verdict. Empty focus, changed state during execution, superseded work, invalid input and deadlines never pass. The deadline covers the child command and accounts for time already spent queueing and planning. Git reads have separate timeouts. No mode publishes a status or authorizes a merge.

## Share work

```sh
node bin/siso.ts ci local --repo "$repo" --mode focus --serve --watch
# Another process can request the same check on the socket from the startup line.
node bin/siso.ts ci local --connect "$socket"
```

The foreground service binds a private Unix socket to a fixed checkout, adapter, mode and base. It accepts no client commands. Watch mode starts work on visible edits, including the initial dirty state. Use plan mode to watch without starting tests. Stop with an interrupt and let the active run drain.

The graph is retained in memory for the same Git snapshot. A new snapshot rebuilds it. Identical concurrent callers share a job. While it runs, a newer edit replaces queued work. Completed verdicts are never memoized by the scheduler. Group reports by runId to count the job once. The shared flag marks followers. wallMs measures each caller's elapsed time. queueMs measures waiting, prepareMs covers other overhead including final validation, and run.ms is the shared child's duration. Sum workMs to count that duration only once. Focus checks the worktree bytes even for paths also staged in the index. Summing elapsed times across concurrent checks does not measure CPU usage or cost.

Only use the service with trusted code on an isolated development account. The adapter is executable code loaded at startup. Restart after changing tooling, dependencies, adapter code or environment. Git-visible snapshots cannot observe ignored inputs or a transient edit restored before the final read. Keep authoritative execution on immutable inputs. Use a separate isolated worker for untrusted changes.

## Map concurrent work

Pass a JSON array in priority order to `--lanes "$scratch/changes.json"`. Use the same adapter as the planner.

```json
[
  {"id":"library","files":["packages/lib/index.ts"]},
  {"id":"consumer","files":["packages/app/api.ts"],"registries":["routes"]},
  {"id":"documentation","files":["README.md"]}
]
```

Each inner list is a proposed parallel wave. The planner reports shared consumers and tests, path and registry collisions, missing endpoints and manifest barriers. Declared unresolved inputs remain visible as edges. Editing one is an unknown-path barrier. An existing graph can miss dependencies introduced by a different branch. Always verify the cumulative tree and recheck refs before landing. The proposal has no merge authority.

## Reuse map

- Start at [the CLI](cli.ts) and [adapter contract](engine.api.ts).
  Pass `--trust-adapter` with an absolute path outside the checkout. The module supplies createPlanner and command.
- [Native selection](native.ts) uses [testloop](../testloop/index.ts) for discovery, dependency closures, volatility and cached test execution. It widens on unknown inputs and resolution changes. Its edges represent transitive test inputs. A repository adapter can supply direct import edges instead.
- [The suite](../testloop/suite.ts) already validates eligible signed proofs when a trusted store and signer are configured. [Proof storage](proof-store.ts) owns signatures. A graph hit alone cannot replace execution. This service does not issue proofs.
- [The scheduler](engine.ts) and [lane planner](lanes.ts) handle local demand. The existing train command owns landing mechanics. [PR replay](pr-bench.ts) and the CI physics and audit commands measure selection and workflow behavior independently.

## Experiments to earn a faster merge

| Opportunity | Evidence required before promotion |
| --- | --- |
| Speculate during editing and coalesce concurrent agents | Measure edit-to-feedback, unique jobs and work thrown away on stale edits. Bound pending work and retain capacity for the current head. |
| Reuse signed action results across worktrees | Bind declared and observed inputs, toolchain, platform, policy, command and relevant merge context. Change each input independently and require a miss. Reject forged, partial or volatile evidence. |
| Narrow high-fanout imports with symbol and filesystem traces | Run cold comparisons and seeded regressions on changed barrels, dynamic reads, deletes and generated files. Widen on uncertainty. Keep independent shadow audits and deterministic simulations. |
| Keep compilers and database fixtures warm | Compare cold diagnostics with warm results across branch switches and changed configuration. Measure memory, cleanup, leaks and cold-start cost. Isolate mutable test state. |
| Verify a speculative train once | Build the combined tree, check failure bisection and head drift, and preserve fairness for old or repairing changes. Never infer combined success from separate passes. |
| Retire duplicate hosted work | Inventory every required check, compare failures and coverage on identical trees, and prove the replacement can report and recover before changing protection. Measure queue delay, first failure, complete verdict, worker time and billed cost separately. |

Design references include [Bazel's dependency model](https://github.com/bazelbuild/bazel/blob/master/docs/reference/skyframe.mdx), [Google's speculative testing](https://research.google/pubs/speculative-testing-at-google-with-transition-prediction/) and [Uber's CI scheduling work](https://www.uber.com/us/en/blog/slashing-ci-costs-at-uber/). Their results are hypotheses to test locally.

## Traced trunk proofs

Run the publisher from trusted Linux trunk with a private key outside the checkout. Use a pinned public signer file from
`siso ci proof keygen` on workers. Set `SISO_CI_TRUNK_SHA` to the trusted base commit on the verifier. It defaults to HEAD in the CLI.

```sh
node bin/siso.ts ci prove-trunk --manifest "$batch" --signing-key-file "$key" --service-digest "$digest" -- "$@"
node bin/siso.ts ci verify --manifest "$batch" --signer-pub "$pub" --today "$day" --service-digest "$digest" -- "$@"
```

Pass the requested test paths after `--` to count absent actions as misses. Without paths, verify reports the signed table.
A rejected manifest returns a nonzero status. Run every requested action on rejection and every miss on success.
The signature binds the platform, Node version, policy, UTC day, trunk commit and observed inputs for at most 24 hours.

For a Unix-socket pool, add `--service-daemon PATH --service-env NAME` when proving. Supply the same SHA-256 digest on both sides.
Derive it from the database major version, ordered migration names and bytes, and any other state that influences results.
Shared caches use per-test proofs by default. Set `SISO_CI_TRUNK_SHA` to use a v2 manifest. Its ID defaults to `trunk` and can be set with `SISO_CI_MANIFEST_ID`. An ID alone selects the legacy batch format.
The test runner reads `manifest-trunk` from `SISO_CI_TRUNK_CAS_DIR` with `SISO_CI_SIGNER_PUB_FILE` and `SISO_CI_TRUNK_SHA` set.

Use `siso-kit init DIR --name NAME --ci-mode any-device` to run CI identically on any developer or agent device (stamps a manual `verify.yml` dispatch without a centralized daemon). Use `--ci-mode local-daemon` only when a host runs a dedicated container daemon.

## Adopt the warm parts in another repository

Each part works alone. Install the package as in [the first section](#run-the-installed-tools-in-another-repository). From a source checkout, `siso ci` is `node <bedrock>/bin/siso-ci.ts`.

| Your CI is slow because | Take | Start with |
| --- | --- | --- |
| every UI test starts a browser | [`ChromePoolDaemon`](../testloop/chrome-pool-daemon.ts) | `const pool = new ChromePoolDaemon({ ... })`, `await pool.ensureWarm()` once, then `await pool.acquire()` for each test |
| every database test starts Postgres | [`pg-pool-daemon`](../db/pg-pool-daemon.ts) | run `node <bedrock>/packages/db/pg-pool-daemon.ts`, export the `env` it prints, then use `PgPoolClient` from `@siso/ecosystem/db` |
| suites start `node` hundreds of times | [`WarmPool`](warm-spawn.ts) | `const pool = new WarmPool(2, env)`, then `pool.run(file, args, { cwd, env })` where you had `spawnSync(process.execPath, ...)` |
| changes wait for each other to land | [`ooo-queue`](ooo-queue.ts) | `runTomasuloQueue(changes, gitDriver({ repo, heads, verify }), { slots: 4 })` |
| the same tree is proved again elsewhere | [`proof-passport`](proof-passport.ts) | `siso-proof-passport --issue`, then `--verify` where it is needed |
| warm folders fill the disk | [`warm-evict`](warm-evict.ts) | `siso ci warm-evict --root <dir> --max-bytes 8g`, then again with `--apply` |
| a kit update empties the static cache | [`static-cache`](static-cache.ts) | `auditedKitHeads: 'kit.lock'` in the `ReaderPin` |

The warm pool pays where the start of Node is most of the time. A program's own work gains nothing, and one that changes how Node loads modules gets a real process.

### Keep warm folders within a budget

Run this before each job, or from a timer, on every machine that keeps a folder for each pull request or runner slot:

```sh
siso ci warm-evict --root ~/.cache/ci --entries 'pr/*' --max-bytes 8g --max-idle-hours 72          # says what would go
siso ci warm-evict --root ~/.cache/ci --entries 'pr/*' --max-bytes 8g --max-idle-hours 72 --apply  # removes it
```

The least recently used go first, only until the rest fits. Use `--entries 'slot-*/pr/*'` when each slot has its own. These always stay, even over the budget:

- An entry with a `*.lock`, `*.pid` or `lock` file whose process is alive, is on another host, or cannot be told. Write `{"pid":123,"host":"name"}` in it. In a container the host tells its processes from those of others.
- An entry that was written to in the last ten minutes (`--grace-minutes`). A job that only reads calls `touchWarmEntry(dir)`.
- An entry named with `--keep pr/12`.

A job takes its lock before it uses the folder and looks afterwards whether the folder is still there. Eviction renames a folder, reads its locks again, and gives it back when a job came in between. Exit 1 means that something could not be removed, or that what has to stay is over the budget by itself.

### Do not write the kit commit by hand

A `ReaderPin` with a list of commits in `auditedKitHeads` stops hitting at every kit update until somebody edits it, and nothing turns red. With `'kit.lock'` the commit is read from the `bedrockRef` of the checkout. The first run after an update is fresh, the next ones hit. A kit at another commit than `kit.lock` names, or a `kit.lock` that cannot be read, never replays a pass. The digests in `auditedDigests` still guard the reader's own source.

## Any-device primitives

- `siso ci doctor`: fail-closed device precheck (Node major.minor, git >= 2.38, required PATH tools, pinned Bedrock ref, required paths) with canonical `envHash`.
- `siso ci parallel`: shell-free concurrent gate runner (refuses unquoted shell operators).
- `siso ci barrels`: AST-verified `export *` ratchet (`--changed <base>` for fast PR checks).
- `siso ci migrations`: pre-merge SQL migration sequence collision detector (`pr-vs-trunk`, `pr-vs-pr`, `pr-internal`).
- `siso ci land`: cross-seat fail-closed PR merge gate requiring exact-head green checks or a verified fresh `siso.ci-local-proof/1` over speculative `merge-tree`, refusing any failed remote check on the head. A required check counts only when it ran and succeeded (`skipped` and `neutral` are refused); with no `--require`, every reported check must succeed.
- Exported library modules: `merge-tree.ts`, `warm.ts`, `bisect.ts` (O(log N) culprit isolation + verified surgical revert).

## Ask why the CI is slow

```sh
npx siso-ci reason                 # in any repository: a table and a checklist
npx siso-ci reason --repo . --json # siso.ci-reason/1, largest estimate first
node bin/siso.ts ci reason --repo "$repo"  # from a Bedrock checkout
```

It reads workflows, manifests, tests, shell scripts and agent hooks. It runs no test, starts no process and calls no network. Each finding is a
question with the file and line, a rough size of the win, the primitive, a command and the guard that keeps the fix honest. The size is an estimate
for that one step and not a measurement of your repository, so measure before and after with `siso-ci audit`. It always exits 0: it advises and
does not gate. `clear` in the JSON means nothing was found, which includes parts that the repository does not have.
`ci-bench` and `speed-audit --scan-suite` count and time what is there. `reason` comes first and asks whether it has to be there.

**Delete and question the requirement**

| Check | Question |
| --- | --- |
| `FP-01` `HEAVY_IN_FAST_CLOCK` | Must every pull request wait for this heavy check, or only the merge or the nightly run? |
| `FP-02` `REDUNDANT_CLOCK_DUPLICATION` | Why test the same tree again on the queue, the push and the release when it was already green? |
| `FP-03` `CHECKS_IN_DEPLOY` | Why does a deploy repeat checks that the merge already passed? It also makes a rollback slow. |
| `FP-04` `COLD_CLONE_OR_INSTALL` | Why fetch the whole history, or install everything again, in every job? |
| `FP-05` `GENERATED_MERGE_MAGNET` | Why is a file in git that a command can write, when every branch changes it? |
| `FP-06` `ZERO_SIGNAL_TESTS` | What change to the product would turn this test red? If none would, why run it? |

**Skip work before speeding it up**

| Check | Question |
| --- | --- |
| `FP-07` `COLD_TYPECHECK` | Why check the types of files that did not change? |
| `FP-08` `NO_VERDICT_CACHE` | Why run a test again when nothing it reads has changed? |
| `FP-09` `NO_LANE_GATE` | Which of these jobs can this change break? Why start the others? |
| `FP-10` `MEGA_BARREL` | Why does a pure unit test load the database and the browser through one index file? |
| `FP-11` `NO_ROUTE_CLOSURE_CACHE` | Which pages did this change touch? Why open the others in a browser? |
| `FP-12` `UNCACHED_RUST_OR_PROVER` | Why compile dependencies that did not change, or check a proof that already holds? |

**Parallelize and reuse warm processes**

| Check | Question |
| --- | --- |
| `FP-13` `SLEEP_OR_SERIAL_BROWSER` | What is the test waiting for? Why wait for a clock, or for one page after another? |
| `FP-14` `BROWSER_PER_TEST_FILE` | Why start a whole browser for each test file, when a fresh context gives the same isolation? |
| `FP-15` `COLD_DATABASE_PER_FILE` | Why build the same empty database again for each test file? |
| `FP-16` `COLD_PYTHON_PER_FILE` | Why import the same Python modules again for each test file? |
| `FP-17` `COLD_NODE_PER_FILE` | Why start Node for each test file, when most of them share nothing? |
| `FP-18` `STARVED_SHARDS` | Why do free runners wait while one machine works through every test? |

**Native hot paths and the agent loop**

| Check | Question |
| --- | --- |
| `FP-19` `NATIVE_BYPASSED` | The compiled tool is already here. Why does the contract not use it? |
| `FP-20` `COLD_AGENT_HOOK` | Why start an interpreter before and after every tool call of an agent? |
| `FP-21` `POLLING_SCHEDULER` | Why ask the API again and again for something it can tell you once? |
| `FP-22` `MUTANTS_BY_TREE_COPY` | Why copy the whole repository to change one line? |
| `FP-23` `NO_DIFFERENTIAL_ORACLE` | How do you know that the fast rewrite gives the same answers as the slow tool? |
| `FP-24` `NO_SPEED_RATCHET` | What stops this from getting slow again next month? |

### Ask which failures keep coming back

```sh
siso-ci lessons --ledger ~/.local/state/ci-lessons.json --repos you/app,you/site   # read the last two days, then answer
siso-ci lessons --ledger ~/.local/state/ci-lessons.json --json --fail-on standing  # exit 1 while a main branch stays red
siso-ci lessons --ledger ~/.local/state/ci-lessons.json --guard KEY --by "the rule that stops it"
```

A red run tells you what failed once. This tells you what fails again, which is what is worth fixing:

- **standing**: red on the main branch in two or more runs in a row, with the first bad commit and the last one that did not fail this way.
- **came-back**: failed again after somebody recorded a guard for it.
- **common**: hit three or more different changes in one repository. A check belongs earlier, or the test is unreliable.
- **shared**: one cause in more than one repository, so the fix belongs in the shared package.
- **flaky**: passed only on a retry of the same commit.
- **machine**: the runner died, never started, or the job was cancelled. It counts neither for nor against the code.

A red run whose log is lost, or whose job was cancelled, does not say whether a test failed, so it neither ends a streak nor counts in one. Each lesson shows when it was last seen: one last seen before its fix landed needs nobody.

It needs `gh`, signed in. Each run is read once and kept for 30 days in the ledger, a file only you can read. A red run costs about four calls of the 5,000 an hour that GitHub gives a login, shared by everything signed in to it. So one call reads at most 150 red runs (`--max-runs`), the newest first, and stops when GitHub refuses. It then says what is left and exits 2; the next call goes on from there. Until nothing is left, a first bad commit may be too late a one. The ledger names repositories and tests, so keep it out of public ones. For a repository whose logs may not leave it, use `--no-logs you/shop`: only job and step names are read.

### The browser pyramid

Do the cheap tier first and send up only what it cannot decide.

| Tier | What it does | What it may sign off |
| --- | --- | --- |
| 0 | Hash the JavaScript, CSS and data that a page loads. The same hash with the same harness, browser and seed data reuses a signed receipt. | A page that did not change |
| 1 | Mount every page in `happy-dom` or `linkedom` inside Node (both external and permissive). | Crashes, console errors, empty pages, missing labels |
| 2 | One warm `chrome-headless-shell` in `ChromePoolDaemon`, a context for each test, virtual time and `FREEZE_CSS`. | Layout, overlap, contrast and tap size |

A page with the same picture still gets its empty-page and console checks. Bedrock ships Tier 2; Tiers 0 and 1 are yours to add.

### Three native programs, one for each domain

Many small Rust programs each carry the same libraries and each need a download. Put the tools of one domain in one program that picks the tool
by its first argument. Keep one program for each domain (checks, agents, machine), so that a server which only runs checks never carries agent code. Build all of
them in one Cargo workspace with one pinned toolchain, and keep the slow tool as the reference that the fast one is compared with. This is a design rule:
Bedrock's own crates are still separate programs.

## Why a CI is slow, and what fixed it

Measured on 22 Dec 2026 on a product repository with 1,165 test files, on Node 22, and on this one. Each pair ran the same tests
or gave the same findings. Times are processor seconds on one arm64 laptop, so compare within a row only.

| What was wasted | Before | After | Where the fix lives |
| --- | --- | --- | --- |
| Node 22 strips every `.ts` file again in every process. Loading one test's 27 files: | 0.300 | 0.023 | [strip-cache.ts](../testloop/strip-cache.ts), used by `siso-test` |
| The same, over 35 of Bedrock's own test files | 43 | 35 | the same |
| Stand-ins for `git` and `ssh` that start Node on every call, 22 tests | 167 | 47 | `siso speed-audit --scan-suite` names them |
| `node:test` follows every promise, so a simulator with many awaits pays for each | 28.5 | 14.8 | the same; run the scenarios in a `worker_thread` |
| `tsc` where `tsgo` writes the same JavaScript (143 files compared) | 19.4 | 3.4 | the same |
| A scanner parses every file to find a few | 14.5 | 2.5 | search the text for the words the rule needs, then parse only the hits |

Start on a slow repository with `node bin/siso.ts speed-audit --repo "$repo" --scan-suite`: it runs no tests and names these.

Five lessons no static check can see:

- **Count jobs against cores.** On one six-core runner machine, 8 jobs at once got 2.08 cores of work done and 6 got 3.04. A longer queue
  is the cost, so first take checks that run for half an hour off the runners that quick ones wait for.
- **Processor time inside a virtual machine is not work.** When the host is short, the guest's clock still counts. Compare two versions back to back on a quiet machine.
- **Skipping is worth more than speeding up.** Replaying 90 landings on main, rerunning only tests whose imports changed needed 412 of
  3,610 processor minutes. `siso-test` does that from what each test really read. Make tests cheaper for the ones that remain.
- **A stopped run must keep what it proved.** Jobs are cut off by time limits and cancelled by newer commits. `siso-test` saves each pass as its
  job ends, so the next run starts from there; until 3.7.0 it saved them all at the end, and a stopped run started over.
- **Cap the file cache of a runner's virtual machine.** Left alone, one 8 GB guest filled with cached files while its 16 GB host swapped. With
  `MemoryHigh=4G` on the jobs and `vm.swappiness=60`, the guest got 2.6 cores of work instead of 2.0 (ten four-minute slots, taking turns).

## Basics for any repository

One workflow file in a repo that does not use the kit. Nothing is copied and nothing is installed.

```yaml
name: basics
on:
  pull_request:
permissions:
  contents: read
jobs:
  basics:
    uses: siso-os/siso-ecosystem/.github/workflows/basics.yml@<40-char-sha>
    with:
      runs-on: ubuntu-24.04 # optional
      blob-cap: 2097152     # optional: most bytes one pull request may add to one file
      mode: block           # block or report
```

It checks only what the pull request adds:

- secrets, with the pinned `gitleaks`; values are never printed
- new test files that nothing runs (JS, TS, Python, Go, Swift, shell)
- test lines that hold elapsed time to under 20 seconds (JS, TS, Python): a busy machine fails them, whatever the code does
- workflow lines it touches: actions pinned to a commit, `timeout-minutes`, read-only permissions, no `pull_request_target`
- merge-conflict markers, and more than the size cap (2 MiB) added to one file
- eleven mistakes we have already paid for (JS, TS, Postgres migrations). Two stop the pull request, because every time they were found
  they were wrong: a file that does nothing when it is started through a link, and still says it passed; and a migration that locks a live
  table. The others are warnings: a request with no time limit, every header written into the log, an address that lets everybody in while its
  key is not set, and a check that refuses real names, mail addresses or postcodes. Five more were right too seldom to interrupt anybody
  with, and only a run on the whole project shows them: one request for every item of a list at once, a body read without a size limit, a
  timer that starts again while it is still busy, an address from a link that is followed to any site, and formulas in a CSV export

A repository with checks of its own takes only the mistakes: `uses: siso-os/siso-ecosystem/.github/workflows/mistakes.yml@<commit> # <tag>`. It reads
the change from git and checks nothing out, so it takes seconds in a repository of any size.

Is a workflow red for days, or silent, and nobody noticed? `workflow-health.yml` looks every day and keeps one issue with what it found: a
scheduled run that did not pass or never came, three red pushes in a row on the default branch, a workflow that never ran in the 48 hours
after it landed, one that GitHub switched off, and one that ran this week but has not passed in 7 days. A Mac job that GitHub gave no machine
counts only after a week without a green run. A new fault is a comment, and a look without any closes the issue. To switch it on, add this file:

```yaml
name: workflow-health
on:
  schedule: [{ cron: '37 6 * * *' }]
  push: { branches: [main], paths: ['.github/workflows/**'] } # tells you when the schedule itself is dead
jobs:
  health:
    permissions: { actions: read, contents: read, issues: write }
    uses: siso-os/siso-ecosystem/.github/workflows/workflow-health.yml@<commit> # <tag>
```

`with: { except: 'a.yml b.yml' }` leaves files out. By hand: `node bin/siso-workflow-health.ts --repo . --branch main`.

And it tries to get in, on the running program: when the change touches a sign-in, it installs the packages (`npm ci`), starts the program,
finds its pages by trying them, and attacks 23 things that a sign-in gets wrong (`siso drills`). What it did wrong is red, with what it
answered and how to mend it. A program that cannot be started there (it needs a database, or another package manager) is a warning, never red:
say in `drills/sign-in.mjs` how it starts, and it is tried. It does not run for a pull request from a fork.

Those eleven on a whole project, in any git repo: `node bin/siso-mistakes.ts <folder>`. Put it in `npm test` and it stops them for good.
Before a new one is added, it is tried on the fixes that paid for it: `node bin/siso-mistakes.ts --rule never-starts --caught <folder>@<commit>`
passes only when it finds the mistake in what that commit mended, and no longer after it.

To waive an intentionally manual test, add `manual-tools.json`: `[{"path":"tests/manual.py","owner":"qa","reason":"needs hardware"}]`.

Run locally with Node >= 22.18: `node bin/siso-basics.ts --repo . --base origin/main` (exit `0` clean, `1` findings, `2` could not check).
