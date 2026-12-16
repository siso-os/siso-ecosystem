# Bedrock v2.2 lint pack

MIT. Node 22 stdlib only. Zero runtime dependencies. Zero client data.

Every rule here is a bug class that a frontier-model audit found once, compiled into a deterministic check so
nobody pays model tokens to find it again. Absorbed into `siso-ecosystem` v2.3.0.

**Admission bar (4-gate lint lifecycle, see `corpus/LEVERAGE-LADDER.json`):** the default floor runs 8 of the 12
ast-grep rules. `v3-optional-safety-cap` and `v3-raw-cross-boundary-key` ship opt-in because Layer 1 owns them (required
cap fields; branded ids minted in one contract helper); `v3-unsafe-status-precedence` and `v3-entityless-loop-error-log`
ship opt-in until proven zero-FP (`packages/lint/ast-grep/opt-in/sgconfig.yml`). The two v2.2 oxlint configs
(`packages/lint/oxlint-v22/`) are opt-in too: on this repo they report ~1,100 mostly stylistic findings (nested
ternaries, bitwise, unsafe-any chains), so the default `oxlint.json` / `oxlint.typeaware.json` floor is unchanged.
`v3-dynamic-regex-redos` runs on request-handling paths only (server, routes, api, handlers, middleware).

## What ships

| Part | Files | Proof |
| --- | --- | --- |
| 12 ast-grep rules | `packages/lint/ast-grep/rules/v3-*.yml` (+ `opt-in/rules/`) | `ast-grep test -c sgconfig.yml` (valid + invalid cases + snapshots), `packages/lint/ast-grep/ast-grep-rules.test.ts` (also a real `scan` over planted files) |
| oxlint base config | `packages/lint/oxlint-v22/oxlint.v22.json` (Bedrock v2's 34 rules + 25) | `packages/lint/oxlint-v22/oxlint-config.test.ts`: every rule exists in oxlint, `fixtures/bad.ts` trips every new rule, `fixtures/good.ts` is clean |
| oxlint type-aware config | `packages/lint/oxlint-v22/oxlint.typeaware.v22.json` (Bedrock v2's 17 rules + 16) | same test: every rule exists in oxlint (live binary and pinned `known-rules.json`) |
| 4 structural gates | `gates/*-gate.ts`, CLI `bin/run-gates.ts` | `gates/*.test.ts`: planted-bug FAIL cases and clean PASS cases |
| Drop-in manifest | `DROP-IN-MANIFEST.json` | `kit/drop-in-manifest.test.ts`: every file mapped once, every source exists, destinations stay in `packages/lint/` and `packages/rewrite-gates/` |
| OSS leak check | repo scanner `packages/rewrite-gates/oss-leak-scan.ts` (SHA-256 denylist) | `kit/oss-leak-check.test.ts`: zero denylisted names, domains, emails, secrets, personal paths in any file this pack added |

## The 12 ast-grep rules

| Rule | Bug class |
| --- | --- |
| `v3-symlink-main-guard` | `import.meta.url === pathToFileURL(process.argv[1]).href` without `realpathSync`: a symlinked release entrypoint never runs |
| `v3-prod-null-port-stub` | `() => null` / `async () => undefined` wired as a port/reader in `bin/` entrypoints: the adapter silently reads nothing |
| `v3-optional-safety-cap` | `memoryMb?:`, `maxRssMb?:`, `timeoutMs?:`, `maxConcurrency?:`, `rateLimit?:` optional in pool/worker/sandbox options: the cap is silently off |
| `v3-raw-cross-boundary-key` | `` `tenant_${id}` ``-style keys built by hand outside contract modules: the two sides drift apart |
| `v3-delete-before-await` | `.delete()` / `.clear()` on retry/state maps right before an `await` in unseal/resume/retry code: a transient failure loses the recovery target |
| `v3-unsafe-status-precedence` | `.includes('offline')` / `/offline/.test()` checked before the live/online markers: unrelated text ends a live session |
| `v3-mutating-array-sort` | in-place `.sort()` / `.reverse()`: use `.toSorted()` / `.toReversed()` |
| `v3-entityless-loop-error-log` | a catch logs only `err.name` with no entity/request id |
| `v3-dynamic-regex-redos` | `new RegExp(runtimeInput)`: ReDoS and regex injection |
| `v3-number-money-subtract` | `Number(a.sum) - Number(b.sum)` on money aggregates: loses cents past 2^53; use `BigInt` |
| `v3-hardcoded-export-limit` | `LIMIT 1000` / `.slice(0, 1000)` in export/csv/report modules that also report totals: silent truncation |
| `v3-for-update-without-advisory-lock` | `SELECT ... FOR UPDATE` on submission/week rows without `pg_advisory_xact_lock`: locks nothing when the row does not exist yet |

## The 4 structural gates

| Gate | Fails when |
| --- | --- |
| `orphan-migrations-gate` | a numbered `NNNN_*.sql` lives outside every registered migration root (e.g. an `owed/` folder), or two files in a root share a number |
| `schema-key-align-gate` | runtime SQL in TS uses a table no migration creates (or one later dropped/renamed), or reads `col->>'key'` that is never written to `col` |
| `systemd-deploy-contract-gate` | `OOMPolicy=stop` on a live/show unit; `ReadWritePaths=/var/lib/x` without `StateDirectory=x`; `/var/lib/x` unwritable under `ProtectSystem=strict`; `ExecStart` missing or aimed at a release file not in the repo; a health handler without a `sha`/`commit` field |
| `client-route-wire-gate` | a frontend `fetch('/x')` / `api.post('/x')` has no matching backend route (server registrations, route tables, OpenAPI or route-manifest JSON), or the method differs |

Import everything from `kit/index.ts` (or `gates/index.ts`, the gates slice's door). Each gate is a pure function `(tree, options) -> GateReport` plus an `...At(rootDir, options)` wrapper. `hard`
findings fail; `soft` findings warn.

## Run

```sh
npm run sg                                          # floor rules: ast-grep test + scan
ast-grep test -c packages/lint/ast-grep/opt-in/sgconfig.yml   # opt-in rules
ast-grep scan -c packages/lint/sgconfig.yml <repo>  # read-only scan, floor v3 rules
node --test 'packages/rewrite-gates/v22/**/*.test.ts' 'packages/lint/**/*.test.ts'
node packages/rewrite-gates/v22/bin/run-gates.ts --repo <repo> --config gates.json --report-only
```

`gates.json` sections: `orphanMigrations {roots, allow}`, `schemaKeyAlign {migrationRoots, externalTables}`,
`systemd {liveMarkers, execRoots, healthPaths}`, `routeWire {clientRoots, serverRoots, manifests, ignorePrefixes}`.
A missing section skips that gate.

oxlint is found via `$OXLINT_BIN`, the repo's pinned `node_modules/.bin`, then `PATH` (fails closed when none runs);
`node packages/lint/oxlint-v22/refresh-known-rules.ts` re-pins the
rule list after an oxlint upgrade. Type-aware rules need `oxlint --type-aware` (oxlint-tsgolint).

## License

MIT.
