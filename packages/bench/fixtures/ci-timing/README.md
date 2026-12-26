# CI timing replay

From the repository root, run the example with Node 22.18 or later.

```sh
node bin/siso.ts speed-audit --repo packages/bench/fixtures/ci-timing --scan-suite \
  --actions-json packages/bench/fixtures/ci-timing/actions.json \
  --proof-events packages/bench/fixtures/ci-timing/proof.jsonl --runner-slots 1 --json
```

The example exercises all five detectors. Set `--runner-slots 2` to remove the contention finding.
For live data replace `--actions-json FILE` with `--actions-repo owner/repo`. The live reader
uses `gh api` GET requests. `--actions-limit` counts runs, including all attempts of each selected run.

## Snapshot

`actions.json` contains a repository slug, full revision, UTC observation time `as_of`,
and a `runs` array. Each run is one REST workflow run attempt with `jobs` from all pages
of the corresponding attempt's jobs endpoint. Supply `--as-of` to replay an earlier cutoff.
Use ISO UTC timestamps ending in Z. The optional `runner_hosts` object maps runner IDs to numeric
physical host IDs. Unmapped IDs count separately. Runner labels never create extra slots.

The report scopes job keys `[run_id, run_attempt, job_id]` to the repository. It hashes job names
and uses workflow IDs when present. Times are Unix milliseconds and durations are seconds.
Group statistics use matched wait and compute observations. The assigned runner total can
exceed elapsed time during parallel jobs. A censored interval marks an incomplete observation.
Savings bounds are per finding, may overlap, and have a null upper bound when time is unknown.

## Ordered proof events

Supply a JSON array or JSONL in execution order. Evidence references count events from one.
Use the normalized fields shown in `proof.jsonl`. Omit logs and environment contents.

- `test` requires complete 64-digit hexadecimal input and environment digests to confirm a
  repeated execution. Set `cache` to `no_lookup`, `disabled`, or `recoverable_miss` only when
  observed. Hits and legitimate changes such as `changed_input` do not count. Optional
  `cas_supported`, `traced`, `proof_id`, `manifest_verified`, `fresh`, `flaky` and `purpose`
  describe coverage or mandatory repeats.
- `scan` includes the complete ordered argument vector, paths, binary version, cwd, config,
  rules, environment digest, output contract, purpose and scope. Set `independent` for separate
  gates. Insert `{"kind":"write"}` on intervening writes.
- `worker` describes a fresh process and the sources it actually loaded. Use `preload`,
  `inherited_preload`, `compile_cache`, `inherited_cache`, `shared`, `writable`, `env_reset`
  and `transpiled` to describe effective coverage. The process ID must be unique in its scope.

Static candidates use one-based command positions from literal workflow steps and expanded
package scripts or shell wrappers. Only measured evidence confirms a finding.
