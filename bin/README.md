# Consumer checks

Run `node bin/siso-canary-trial.ts` for the synthetic app or pass `--manifest consumers.json` (also `SISO_CANARY_MANIFEST`) for local checkouts.

Use `test/fixtures/canary/consumer.json` as a template.
Each consumer has a name, a working directory relative to the manifest, and one or more named checks.
Each command is an argument array executed without a shell. Use only trusted manifests.
Point the command at this checkout with `{bedrock}` or read `BEDROCK_ROOT` from a consumer script.
Checks have two minutes each. The JSON report includes the last 2,048 characters of stdout and failure diagnostics.
Keep manifests and output containing private information local.
Exit codes are 0 for pass, 1 for refused checks and 2 for configuration errors.

Run `node bin/siso.ts verify-routes --url http://127.0.0.1:3000 --config routes.json --json` to check [GET response contracts](../packages/ui-verify/README.md#route-contracts).

## Additional commands

Run these through `node bin/siso.ts` from a full checkout. Each forwards its arguments and exit code to the underlying tool.

- `scar-promote --repo DIR --lessons packages/gates/lessons --deny-file FILE` turns the lessons a repo hands in into [rules of the shared check](../packages/gates/lessons/README.md).
- `edg-compile graph.edg.json --check` proves a graph. Use `--all --out DIR` for contracts and database tests in a fresh directory, adding `--previous old.edg.json` to plan a forward migration.
- `screen-matrix --trace receipt.json --json` checks viewport coverage. `structure-lock verify --json` checks the screen structure fixture.
- `ops-wiring --repo . --json` checks for unreferenced operational scripts with shrink-only baseline support. `wildcard-barrels --repo . --json` blocks new `export * from` barrel re-exports. `browser-faults self-test --json` verifies loopback 503, slow-link, and network-cut fault injection.
- `structural-gates --repo . --config gates.json --json` checks configured migration, schema, service and route rules. `workflow-credentials .` checks workflow permissions.
- `bench-matrix --mode scan --out-dir .out` lists benchmarks. `radar-harvest --plan --limit 5` plans an offline review.
- `ast-grep scan --config sgconfig.yml` runs syntax rules. `warp-test FILE` runs a declared clock test.
- `trace-compile` compiles a JSON `{trace, inputs?}` workflow from stdin into sealed JavaScript. `trace-lock` locks, verifies and replays sealed trace spells.

## Inspect a repository

Run `node bin/siso-bedrock-mcp.ts` or the installed `siso-bedrock-mcp` over stdio.
Send newline-delimited JSON-RPC requests. Each tool requires `repo`, the path to an existing Git worktree root.
Use `tools/list` for the schemas. Status, doctor, wiring, verify, check and inspect only read.
Verify and check run the repository laws. Doctor checks the kit lock and stamped files.
Adopt, ship, release, sync, fix and init default to previews. Pass `dryRun: false` only for a trusted target.
Ship and release run only in the serving Bedrock checkout. Init stamps files and can replace existing kit paths.

Run `node bin/siso.ts audit --help` for the offline checks. For example, `node bin/siso.ts audit kv .`
checks prompt prefixes. `audit sql DIR MANIFEST.json` compares static queries with a release manifest before
`node bin/siso.ts sql-compat --manifest MANIFEST.json --migrations DIR --role ROLE --state-dir STATE` checks PostgreSQL.
Use `node bin/siso.ts ui-provenance DIR --json` to check component sources.
Audit prints JSON and exits 0 on success, 1 for findings or 2 for invalid input or a tool failure.

For example, send these lines from the repository root to inspect code and preview fixes.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"example","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"bedrock_inspect","arguments":{"repo":"."}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bedrock_fix","arguments":{"repo":".","dryRun":true}}}
```

Use `module` to select an adoption graft, `name` to set a kit project name, or `kind` to select a `patch` or `minor` release.
A preview describes the requested action. Only the fix preview scans for edits.

## Offline audit inputs

Run `node bin/siso.ts audit CHECK FILE` with the inputs below. All checks print JSON.
Exit 0 means the check passed, 1 means it found a problem, and 2 means invalid input or a tool failure.
These commands read local evidence. They do not send requests, execute SQL, acquire leases or change disk allocation.

### Concurrency and delivery

- `leases` takes one to five simultaneous requests such as `[{"owner":"a","path":"src"},{"owner":"b","path":"src/app.ts"}]`. It tries every ordering and lists zero-based indexes that could be blocked. Both requests in this example can lose.
- `relay` takes positive `maxBufferedBytes`, `maxStallMs`, `refusalLimit` and a nonempty `events` array. Each event has `kind` and `now` in milliseconds. Use `dial` or `tick`, `accepted`/`refused`/`closed` with `epoch`, `source-bytes` with `bytes`, `drained` with both, or `credentials-rotated` with `version`. Replay starts disconnected and must finish flowing without a destroy action.
- `writes` classifies a nonempty array like `[{"status":200,"challenged":false,"signedOut":false,"shapeOk":true}]`. Use null for a lost response. Every outcome must be `ok`.
- `session` checks the built-in session reducer against its reference model, first exhaustively and then under seeded network faults. Try `{"depth":3,"sessions":100,"seed":7}`. Depth is 1–5, sessions 1–10,000 and seed an unsigned 32-bit integer. Replay a failing seed with one session.

### Database and CI

- `locks` reads a SQL file and flags strong row locks assuming no key columns change. Use it for non-key updates.
- `pg-plan` takes `{"template":"template_app","table":"app.receipts","clone":"t_copy"}`. Run the returned migration in the new template before sealing and cloning it.
- `n1-migrations` takes `{"base":{...},"head":{...}}` SQL maps and enforces [N-1 compatibility](../packages/db/n1-migrations.ts).
- `holdout` runs the [out-of-band holdout gate](../packages/truth/holdout-gate.ts) on relative `reference`, `candidate` and `generator` modules.
- `shadow` compares `baseline` and `candidate` observations. Each has HTTP `status`, `body`, table-to-row-array maps `before` and `after`, and `calls` listing outbound method, path and body.
- `pool` takes `{"key":"new","leases":1,"live":{"socket":"service.sock","snapshotKey":"old","pid":5}}`. Use null for an unknown key or lease count or an absent pool. Exit 1 means use a private pool.
- `loop-room` takes `backingFreeBytes`, `loopAvailBytes` and optional `reserveBytes` and `currentHeldBytes`. Current overcommit fails even when the proposed adjustment would fix it.
- `fragments DIR` combines `DIR/packages/*/pkg.meta.json` contributions to exports, bin, layer and entries. Duplicate registry keys are errors.
- `release-run` checks a [ReleaseRun](../packages/scar-promote/vaccines/business.ts) with exit code `rc`, counts `passed`, `failed`, `skipped`, worker count as a string, suite lists `required` and `executed`, and `planned` and `completed` job pairs. Include ops and vaccines in executed suites.
- `decimals` validates and normalizes a nonempty array of decimal strings without floating-point conversion.
- `seams` accepts a seam-xray JSON report. Explicitly allowed findings are counted separately.

#### Rehearse a release's migrations

`node bin/siso-db-rehearse.ts` runs the new migrations on a private copy of the real database and compares it with a second copy they
never touched. It names every table, column, constraint, policy and row that would be gone or changed, and both copies are deleted
however it ends. The database itself is only read.

```sh
node bin/siso-db-rehearse.ts --sqlite data/app.db --repo ../app --ledger schema_migrations.name
node bin/siso-db-rehearse.ts --postgres-env DATABASE_URL --repo ../app --from 0042_add_city.sql --json
```

- `--ledger table.column` leaves out the migrations the database has had. Otherwise say `--from <file>` or `--all`.
- A loss you mean is named, one `--allow` each: `column:public.users.age`, `rows:public.orders`, `values:public.users.email`. One that
  matches nothing is refused.
- Exit 0 nothing is lost, 1 something is or a file fails, 2 it could not run. A report holds names and counts, never a row's content.
- Run it where the data may be: the copies are as private as the original. They need four times its size in `--tmp`.
- It runs SQL files. `COPY FROM STDIN`, and SQL that reaches outside the database, are refused. Postgres needs the 16 programs.

In code: `rehearseMigrations` from `packages/db/index.ts`.

### Screen evidence

- `plants` checks a [screen map](../packages/screen-check/screen-map/map.core.ts) under `map` and its [fault list](../packages/screen-check/screen-map/plants.ts) under `plants`. It checks coverage without modifying files or walking screens.
- `visual` consumes Bloodshot lint JSON with `passed` and `findings`. Error findings fail even with a pass flag.
- `motion` consumes motion-judge/1 JSON. Every video must have frames and a clean verdict.

### Scheduling and local dry runs

- `waves` takes changes like `[{"id":"a","files":["packages/api/read.ts"]}]`. Exit 1 means split the batch or review a barrier. The proposed waves never authorize a merge.
- `proof-lock` takes changed paths such as `["src/app.ts"]`. A locked path requires cold CI. Run from the repository root to include local proof lockouts.
- `dispatch` compares `requiredPaths` and `requiredBins` with observed `paths` and `bins` arrays. Include `targetHost`, `model`, `briefText`, the recorded capacity command’s `capacityExit` and its `reasons` array. No remote probe runs.
- `cleanup` takes `{"policy":{"root":"/work","leasedPaths":["busy"]},"targets":["cache"]}`. The [cleanup policy](../packages/host/disk-invariants.ts) supports protected paths, tenant roots, minimum age and a walk budget. Every target must pass the dry run.
- `prekeys DIR LIMIT` lists the oldest cache entries that exceed the file count. Exit 1 signals pressure. Neither disk check deletes files.
- `ignores` takes `{"rules":"out/*\n!out/keep","ignored":["out/log"],"tracked":["out/keep"]}`. Git checks both lists against those rules in an isolated temporary repository. Requires Git on Linux or macOS.
- `sandbox` previews a worker, for example `{"project":"demo-lab","name":"worker","size":"8g","subnet":"default"}`. Sizes are 8g, 16g and 32g. Production project names fail.
- `chaos` validates a [fault scenario](../packages/deploy/toxiproxy-chaos.ts) and its target addresses without applying it.
- `media-replay` takes `{"protocol":"rtmp","name":"clip","bytes":4096}` (optional `seed`, `dropEveryNth`, `path`) and replays a checksummed synthetic recording over the loopback-only MediaMTX double.
- `slo` takes `{"spec":{"id":"api","objective":0.999},"samples":[...],"nowMs":...}` for [SLO burn rates](../packages/host/slo-engine.ts).
- `duty` takes `{"nowMs":...,"timeZone":"Europe/Paris","start":"09:00","end":"17:00"}` for [duty hours](../packages/host/duty-hours.ts).
- `incident` scrubs and packs an [incident packet](../packages/host/incident-packet.ts), failing on redacted id/service or extra fields.
- `fault-injection` runs the [chaos gate](../packages/truth/fault-injection.ts) across 6 fault profiles and 4 invariants (`siso.chaos-report/1`).
- `product` runs the [product-integrity gate](../packages/truth/product-integrity.ts) across content-distribution, analytics, localization and regulated-trades (`siso.product-integrity/1`).

### Release, access and recovery

- `receipt SIGNED.json WANT.json` verifies a [signed release](../packages/deploy/release-receipt.ts). Supply a separate trusted policy with `commit`, `now` and `maxAgeMs` in milliseconds, `requiredSteps`, `needsReal`, `services` and `keys` mapping signer IDs to pinned base64 SPKI public keys.
- `ownership` simulates a handoff from legacy ownership at epoch 1. Try `{"resourceId":"stream","steps":[{"epoch":1,"to":"draining-legacy"},{"epoch":2,"to":"both-disabled","drained":"legacy"},{"epoch":3,"to":"target-owned"}]}`. It uses ephemeral keys and checks the plan only.
- `redelivery` models a FIFO key store with `{"deliveries":[{"id":"A","key":"a"},{"id":"B","key":"b"}],"capacity":2,"seed":7,"runs":30}`. Each ID denotes one logical effect. The batch replays after a stop, lost answer or refusal at each write. Seeded properties and guided search try other delivery orders. Set capacity to 1 to reproduce a duplicate effect and see the reduced trace. Limits are 64 deliveries, 1–1000 runs and an unsigned 32-bit seed.
- `access` takes recorded responses like `[{"decision":"deny","status":403,"headers":{},"body":"","forbiddenCanaries":["TEST_MARKER"]}]`. Decisions are allow or deny. Header values are strings. Findings identify row indexes and codes without printing response data.
- `copy` takes `{"fields":{"title":"Published"},"denyTerms":["draft"],"allowDomains":[]}`. Every field is public.
- `oss-fast` takes `{"denyTerms":["draft"],"text":"Published"}` and runs the Blood/TS `oss_gate_fast` pre-publish scan for private terms, keys and tokens.
- `slots` merges capability extensions into a base table. Try `{"base":{},"extensions":{"export":{"cap":"reports.export","description":"Export reports","defaultRoles":["analyst"]}}}`. Replacing a base capability requires an explicit override.
- `actions` checks structural transitions such as `[{"from":"proposed","event":"confirm"}]` against the [action graph](../packages/llm-fence/actions.core.ts). It does not evaluate time windows or run actions.

### Artifact checks

- `trace-key` takes `trace` (ftrace text), `salt` and `expected` (the saved input key). Run from the original workspace root. Changes to file bytes, directory listings or missing inputs invalidate the key.
- `graph` takes a UTC day `asOf` and a nonempty `nodes` array for the [problem graph](../packages/think/problem-graph.core.ts). It reports cycles, missing targets, expired reviews and stored verdicts.
- `brief INDEX.json PLAN.json` tests a compiled knowledge index with `{"question":"replay","bytes":512}`. At least one whole answer with its citation must fit.
- `organ` takes [baseline metrics](../packages/radar/evolve/deflate.ts) under `baseline` and an [organ evaluation](../packages/ui-recipes/organ-bank.ts) under `candidate`. Both accessibility and measured improvement must pass.
- `diet` takes `{"cap":600,"line":120,"exit":0,"handle":"abc123","label":"log","body":"..."}` and trims oversized passing output through `diet_fast` while keeping failing output intact.

For regression promotion run `node bin/siso.ts scar-promote --repo DIR --check --json`. It compares the repository’s SCARS.json with shipped guards and exits 1 for a universal regression awaiting promotion.

## Consumer enforcement

Use `node bin/siso.ts` with the following commands from a checkout.

- `connected-check --census --strict --repo DIR --config FILE` follows production imports. Set `entrypoints` and `maxUnused: 0` to reject dead or tests-only files. Use `--explain FILE` for a chain.
- `screen-calls --repo DIR --config FILE` reads `routeWire.clientRoots` and `routeWire.serverRoots`. Alongside HTTP routes it checks literal `rpc(name)`, `client.rpc(name)` and `api.rpc(name)` against `server.rpc`, `router.rpc`, `rpc.register`, `registerRpc` or manifest entries like `{"method":"RPC","path":"orders.list"}`. Map custom callers with `helpers`. Unresolved calls and prefix-only matches fail. An empty or entirely ignored inventory cannot pass.
- `ui-laws --repo DIR` checks literal spacing and colours outside token files, keyboard activation, labels and alt text, raw HTML, widths over 390px without a responsive cap, empty catches, floating-point money and untranslated code cells. Configure `"alerts":{"kinds":["busy"],"owners":["src/parse.ts"]}` to flag screens that guess server errors from message text. These lexical checks complement `screen-rules --url URL --shots DIR` on rendered pages.
- Run `screen-bless check --dir DIR --ledger FILE` and inspect the changed images. For each replacement pass its printed change hash as `--review HASH` to `screen-bless approve --dir DIR --ledger FILE --by REVIEWER --why REASON`. Use a reason of at least 20 characters. The hash binds the path and both versions. The ledger records a reviewer's declaration, so keep it under code review.
- `health-board --config FILE --repo DIR --json` runs trusted commands with individual `limitMs` deadlines. Timed-out checks turn the board red. A custom `saw` capture must be a positive integer. Incomplete, skipped or empty test runs remain unproven. For runners that report assertion counts, include `# assertions N` in TAP or `assertions` in a stored JSON summary for `node packages/teeth/strict-test-assert.ts --from FILE`. Node's default TAP reports test counts only.
