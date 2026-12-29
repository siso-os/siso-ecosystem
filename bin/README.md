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

- `edg-compile graph.edg.json --check` proves a graph. Use `--all --out DIR` for contracts and database tests in a fresh directory, adding `--previous old.edg.json` to plan a forward migration.
- `screen-matrix --trace receipt.json --json` checks viewport coverage. `structure-lock verify --json` checks the screen structure fixture.
- `structural-gates --repo . --config gates.json --json` checks configured migration, schema, service and route rules. `workflow-credentials .` checks workflow permissions.
- `bench-matrix --mode scan --out-dir .out` lists benchmarks. `radar-harvest --plan --limit 5` plans an offline review.
- `ast-grep scan --config sgconfig.yml` runs syntax rules. `warp-test FILE` runs a declared clock test. `proved-worlds STORE -- COMMAND` checks whether a passing command can be cached.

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
