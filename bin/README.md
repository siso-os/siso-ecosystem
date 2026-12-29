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
