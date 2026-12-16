# siso-bedrock v1.8.0: rewrite-hardening gates (contribution pack)

MIT. Zero dependencies (Node >= 22.18 built-ins, type stripping, no build). Client-agnostic: no client names, hosts,
paths or data. This folder is self-checking: `bedrock-feedback.test.ts` runs the OSS leak scanner over every file here.

## 1. Why this exists

A rewrite of a ~800K-LOC production monorepo reached **Bedrock T3 with 0 hard / 0 soft findings** while it still:
served stubs, left adapters and jobs unwired, ran every DB test as a superuser, carried rules that no tool ran, and
pinned a kit four minors old. T3 measures *how the code looks*. It did not measure *whether the rewrite does what the
incumbent does*, or *whether production is wired to the code that was tested*. Each failure class below became a gate.

## 2. Failure classes (sanitized root causes)

| # | Failure class | Root cause | Caught by |
|---|---|---|---|
| FC1 | Mounted is not working | Route count measured mounted handlers; many answered an honest 503 | `feature-parity` (STUB_503) |
| FC2 | Built, not wired | Real adapters and jobs written and unit-tested, never imported by a production binary | `wire-reachability` |
| FC3 | Jobs outside the harvest | Parity scope covered routes only; background jobs (including money pollers) were never counted | `feature-parity` (kind=job) |
| FC4 | Silent behaviour drift | Routes answered 200 with a different formula or response shape from the incumbent | **open**, see section 6 |
| FC5 | Null ports in the prod root | The production composition root wired `NO_*` null adapters; tests hit fakes so stayed green | `wire-reachability` + `feature-parity` stub heuristic |
| FC6 | Superuser tests | Every test cluster connected as the bootstrap superuser; the sandbox ran `initdb` with trust auth | `non-superuser-pg` |
| FC7 | No least-privilege role | One service process had no role in the grants matrix and connected as owner | `non-superuser-pg` (runtime) |
| FC8 | Vacuous parity | An empty or shrunken harvest still produced a clean percentage | `feature-parity` (VACUOUS_HARVEST, HARVEST_BELOW_FLOOR) |
| FC9 | Prose-only rules | Rules lived in a JSON corpus with no gate; the two lint tools that should run them could not start on the client host and reported nothing | `elite-rules-coverage` |
| FC10 | Kit drift | `kit.lock` pinned 4 minors behind upstream, listed no gates, and held a machine-specific absolute path | `kit-drift` |

FC0, packaging these lessons upstream, is guarded by `oss-leak-scan`.

## 3. Trial metrics (one real rewrite, counts only)

| Measure | Value | What T3 said |
|---|---|---|
| Capabilities harvested (routes, jobs, screens, sites, CLI verbs) | 1,137 | not measured |
| WIRED_REAL / METAL_BUILT_UNWIRED / STUB_503 / MISSING | 943 / 48 / 20 / 126 | green |
| Route claim vs. harvest | "652/652 served" vs. 609 of 664 actually wired and real | green |
| Background jobs wired | 6 of 27 (15 missing, 6 built but never started) | green |
| Second service's routes missing | 93 of 240 | green |
| Null `NO_*` ports in the production root | 8 (about 25 external ports had no production adapter) | green |
| Green tests | 2,460: about 12% real I/O, about 31% fake-backed, about 11% source-text greps [MEASURED: private per-file test-tier classifier, file-level, about 5% error] | green |
| DB role in tests | bootstrap superuser, trust auth | green |
| Lint tools that ran on the client host | 0 of 2 (native binding missing, ENOEXEC); 23 rules re-implemented in plain TS found 249 violations across 7 rules | green |
| Kit lock | 1.2.0 pinned vs. 1.6.0 upstream, no gate list, absolute path | green |

Every row above is a hard finding from one of the five gates. Raw ledgers stay in the private repo; only counts leave.

## 4. The five modules

All are pure functions returning `GateReport { gate, ok, findings[], stats }`. A report is `ok` when it has zero
`hard` findings. I/O sits behind injected ports (`exists`, `PgQuery`, `flags`) or one disk reader (`fs-walk.ts`).

### 4.1 `wire-reachability-gate.ts`
- Builds the static import graph (static, re-export, side-effect, dynamic `import()`, `require`) from declared
  production roots. Resolves `.js` to `.ts` and bare folders to `index.*`.
- Every non-test module under a guarded folder (`metal/`, `adapters/`, `jobs/` by default) must be reached.
- Fails closed on: zero roots, a missing root, a test file as root, a waiver with no reason, a stale waiver.
- A module reached only from its own test is an orphan.

### 4.2 `feature-parity-gate.ts`
- One `ParityHarvester` contract for the incumbent; the rewrite side reports `RewriteObservation`
  `{ implemented, reachable, stub }`, classified into `WIRED_REAL | METAL_BUILT_UNWIRED | STUB_503 | MISSING | RETIRED`.
- `verifyLedger` re-checks a committed ledger against a fresh harvest: gaps, duplicates, phantoms, RETIRED with no
  reason, per-kind harvest floors, and an empty harvest are all findings.
- `looksLikeStub` flags 501/503 bodies, "not implemented", TODO throws and `NO_*` null ports.

### 4.3 `non-superuser-pg-gate.ts`
- Runtime: through any `PgQuery` port it reads `current_user`, `is_superuser` and `pg_roles` flags, then refuses
  `rolsuper`, `rolbypassrls`, `rolcreatedb`, `rolcreaterole` and `rolreplication`, plus bootstrap role names.
  A flag can be allowed only with a written reason; `rolsuper` never can. An empty catalog answer throws.
- Static: flags harness sources that log in as the bootstrap user, use `-U` with it, use trust auth or promote a role.
  `pg-guard-ok: <reason>` exempts one line.

### 4.4 `elite-rules-coverage-gate.ts`
- Each corpus rule maps to exactly one active gate and one fixture pair (`badFixture`, `goodFixture`); 1-to-1 both ways.
- Refuses prose layers (`prose`, `doc`, `review`, `manual`, ...), unmapped rules, orphan mappings, shared gates,
  inactive gates, missing files, and identical fixtures.
- With a `flags` runner it proves each gate: red on the planted bug, green on the clean twin. A tool that cannot
  start fails here as `FIXTURE_NOT_CAUGHT` instead of passing silently (FC9).

### 4.5 `kit-drift-guard.ts`
- Compares `kit.lock` (`kitVersion`, `bedrockRef`, `enabledGates`/`gates`, `waivedGates`) to the local upstream.
- Hard on: invalid lock, major mismatch, more than `maxMinorBehind` (default 1) minors behind, a lock ahead of
  upstream, an absolute path anywhere in the lock, and every graduated gate the client neither runs nor waives
  with a reason. Soft on: same version but different commit, no commit pinned.

### 4.6 `oss-leak-scan.ts` (guards the contribution path itself)
- Personal home paths, emails, non-reserved URLs and domains, routable IPv4, private keys, provider token shapes, JWTs
  and secret assignments. Reserved hosts (RFC 2606/6761), loopback and documentation IP ranges are allowed.
- Private names ship as SHA-256 digests of lowercased tokens (camelCase split, diacritics folded); the plain names
  are never in the open-source file. Findings never echo the leaked value.

## 5. How `siso-kit verify` should distribute them

1. Copy this folder to `packages/rewrite-gates/` and export it from the gates barrel. No new dependencies.
2. Register five gate ids in the engine. Severity hard, tier impact: any hard finding caps the repo below T3.
3. Order inside `siso-kit verify`:
   1. `kit-drift` first: a stale client must not pass on an old rulebook.
   2. `wire-reachability` with `rewrite.reachability.roots` from config. **Required for every client**; an empty
      root list is a hard finding, so new clients must declare their binaries.
   3. `non-superuser-pg` static pass in verify. The kit-stamped PG harness calls `assertLeastPrivilege` in its
      `before()` hook, so the runtime check runs inside every DB suite.
   4. `feature-parity` only when `kit.lock` `params.role` is `rewrite`. Its ledger is committed and re-verified on
      every run against a fresh incumbent harvest, with per-kind floors stamped from the first harvest.
   5. `elite-rules-coverage` in upstream CI on every corpus change, and in clients against their own `rules.json`.
4. Add the five ids to the graduation list at `1.8.0` (see manifest). `kit-drift` then makes every client either run
   them or write a waiver with a reason. A client that has not re-stamped fails at its next verify.
5. `kit.lock` v3: drop absolute `kitRoot`, add `enabledGates` and `waivedGates`. Stamp writes relative paths only.
6. Upstream intake: run `oss-leak-scan` over every contribution pack. Clients extend the denylist with digests only.

## 6. Open items for upstream (not solved by this pack)

- **FC4 behaviour drift.** Presence parity cannot see a route that answers 200 with the wrong formula. Proposal:
  a `recorded-diff` gate that replays recorded incumbent request/response pairs (redacted at capture) against the
  rewrite and diffs status, shape and money fields. Its ledger plugs into `feature-parity` as a fourth flag
  (`behaviourMatches`).
- **Test-tier honesty.** Report the share of real-I/O, fake-backed and source-grep tests next to the green count, and
  make a release tier require a real-I/O floor per pillar.
- **Grants matrix completeness.** Every process in a deploy manifest needs a role row; feed that list into
  `non-superuser-pg` as `expectedRoles`.

## 7. Deterministic rewrite checklist (zero-AI judgment at the gate)

Before the first line of the rewrite:
- [ ] `kit.lock` is current (`kit-drift` green), role set to `rewrite`, relative paths only.
- [ ] Incumbent harvested for **every** capability kind (routes, jobs, screens, site adapters, CLI verbs, webhooks).
      Floors stamped per kind. Ledger committed.
- [ ] Production roots declared; guarded folders agreed.
- [ ] Least-privilege role per process in the grants matrix; the test harness connects as those roles.

On every change:
- [ ] `wire-reachability` green: nothing built goes unwired.
- [ ] `feature-parity` ledger re-verified; the count of `WIRED_REAL` only goes up; no `STUB_503` in the prod root.
- [ ] DB suites pass `assertLeastPrivilege`; no `42501` in any run.
- [ ] Every new rule lands with its gate and a planted-bug fixture, or it does not land.

Before calling it done:
- [ ] Every ledger row is `WIRED_REAL`, or `RETIRED` with a written reason; harvest at or above its floors.
- [ ] Recorded-diff replay (FC4) clean on money and auth routes.
- [ ] Real-I/O test floor met per pillar; green count reported with its tier split.
- [ ] T3 **and** all five gates green on the same commit. T3 alone is not a finish line.

## 8. Verification of this pack

- `node --test "*.test.ts"` in this folder: all pass, 0 skipped, no sleeps; run 3 times in a row.
- Strict `tsc --noEmit` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`): 0 errors.
- Pack hygiene test: every `.ts` <= 250 lines; no `any`, non-null `!`, `as` casts, skipped tests or timers.
- Leak self-test: 0 findings across every file here, including this one and the manifest.
