# Ready-to-Apply `.github/workflows/verify.yml` Fast-Landing Patch

Apply once the active workflow lease on `.github/workflows/verify.yml` clears. Every hunk below is grounded in
`.github/workflows/verify.yml` [PRIMARY: .github/workflows/verify.yml], `.github/workflows/ci-tools-image.yml`
[PRIMARY: .github/workflows/ci-tools-image.yml], and `.github/workflows/proved-cores.yml`
[PRIMARY: .github/workflows/proved-cores.yml].

## Cut 1: Single-Clock `siso.ci-proof/2` Fast-Path Gate & Remote Proof Store (`verify.yml:151-208,274-301,954-957`)

Wire `bin/siso-fast-land.ts` (calling merged `verifyCiProofV2` [PRIMARY: packages/testloop/ci-proof-v2.ts#L201])
with fail-closed `SELF_EDIT_LOCKOUT_RE` (`.github/workflows/**`, `packages/teeth/**`, `packages/gates/**`,
`packages/testloop/{proof-,ci-proof-}*`, `packages/truth/**`, `bin/siso-fast-land.ts`, `kit.lock`,
`gates.config.json`, `INVARIANTS.json`, `mutants.json`) and deterministic `0.02` cold shadow audit sampling.
Back the gate with `packages/testloop/remote-cache.ts`, `packages/testloop/proof-store.ts`, and
`packages/testloop/manifest.ts` (published on `refs/heads/main` only via `siso ci prove-trunk`; `pull_request`
stays strictly read-only per F05 trust separation).

```yaml
- id: fast_land
  name: Check siso.ci-proof/2 receipt (fail-closed)
  if: github.event_name == 'pull_request' || github.event_name == 'merge_group'
  env:
    SISO_CI_SIGNER_FILE: .github/ci-signer.json
    SISO_REMOTE_CACHE_URL: ${{ vars.SISO_REMOTE_CACHE_URL }}
    SISO_REMOTE_CACHE_BUCKET: ${{ vars.SISO_REMOTE_CACHE_BUCKET }}
    SISO_REMOTE_CACHE_ACCESS_KEY_ID: ${{ secrets.SISO_REMOTE_CACHE_ACCESS_KEY_ID }}
    SISO_REMOTE_CACHE_SECRET_ACCESS_KEY: ${{ secrets.SISO_REMOTE_CACHE_SECRET_ACCESS_KEY }}
    SISO_SHADOW_AUDIT_RATE: '0.02'
  run: |
    set -eu
    suite_digest=$(sha256sum package-lock.json | cut -d ' ' -f 1)
    node bin/siso-fast-land.ts \
      --base origin/main \
      --head HEAD \
      --suite-digest "$suite_digest" \
      --runner-profile "${RUNNER_OS}:${RUNNER_ARCH}:node-24.22.3" \
      --pr-ref "$GITHUB_REF" \
      --pr-number "${{ github.event.pull_request.number || 0 }}" \
      --github-output "$GITHUB_OUTPUT" \
      --soft-exit
```

When `steps.fast_land.outputs.skip_cold == 'true'`, emit direct Check-Run handoff in `certified`
(`verify.yml:954-957`) and skip redundant PR `tree-tests` (`verify.yml:274-301`); when `false`, run the full cold
CI matrix unchanged.

## Cut 2: Expand `tests` Matrix (`3 -> 8-10` LPT Shards) (`verify.yml:622-655`)

Currently `tests` runs `shard: [1/3, 2/3, 3/3]` [PRIMARY: .github/workflows/verify.yml#L628]. Expanding to
duration-weighted LPT shards (`1/8`..`8/8` or `1/10`..`10/10`) and updating the shard matrix lock in
`packages/teeth/workflow-and-lint-lock.ts` balances wall time across runners (coordinate any split of
`packages/gates/v2/engine-judge.test.ts` with open PR `#428`).

```diff
--- a/.github/workflows/verify.yml
+++ b/.github/workflows/verify.yml
@@ -625,7 +625,7 @@ jobs:
     timeout-minutes: 15
     strategy:
       fail-fast: false
       matrix:
-        shard: [1/3, 2/3, 3/3]
+        shard: [1/8, 2/8, 3/8, 4/8, 5/8, 6/8, 7/8, 8/8]
```

## Cut 3: Incremental `proofs` by `inputsHash` (`verify.yml:337-380`)

On non-release, non-lockout `merge_group` runs, reuse fresh `siso-prove` receipts whose `inputsHash` matches the
current tree (re-proving only changed features and keeping full cold re-proving on releases and lockout edits)
[PRIMARY: .github/workflows/verify.yml#L337-L380] [PRIMARY: packages/truth/bin/siso-prove.ts#L1-L16].

## Cut 4: Delete Duplicate `verify:ci` & Practice `oss-check` from `heavy` + Wire `siso ci early-red` (`verify.yml:102-125,193-209`)

`heavy` currently invokes `npm run verify:ci` [PRIMARY: .github/workflows/verify.yml#L102], re-running static walls
that `fast` already executes (`old-bugs`, `crater`, `knip`, `oxlint-typeaware`, `every-input`, `knip-production`,
`gates`) plus `oss-check (practice list)` (`bin/siso-check.ts:100-101`) right before the real
`siso-oss-check --require-deny` step (`verify.yml:125`).

1. Restrict `heavy` to its unique steps: `actionlint`, `shellcheck`, `gitleaks`, `bench`, `rehearsal.test.ts`, and
   the real `siso-oss-check --require-deny`.
2. In `fast` (`verify.yml:193-209`), replace the raw `pids=()` shell loop with `siso ci early-red --fail-fast-budget 0`
   so a fast red wall cancels remaining expensive checks immediately while preserving full diagnostics:

```yaml
- name: Parallel PR checks (EIG/ms early-red fail-fast)
  run: |
    set -eu
    printf '%s\n' "$SISO_OSS_DENY" > "$RUNNER_TEMP/oss-deny.txt"
    node bin/siso-ci.ts early-red \
      --concurrency 5 \
      --fail-fast-budget 0 \
      --cmd "npm run typecheck" \
      --cmd "npm run lint" \
      --cmd "npm run gates" \
      --cmd "node bin/siso-check.ts --pr" \
      --cmd "node bin/siso-oss-check.ts --require-deny --accept .github/oss-accept.txt ."
  env:
    SISO_OSS_DENY: ${{ secrets.SISO_OSS_DENY }}
    SISO_OSS_DENY_FILE: ${{ runner.temp }}/oss-deny.txt
    SISO_GATES_CACHE_DIR: .out/siso-v2-cache
    SISO_GATES_NO_CACHE: ${{ github.event_name == 'merge_group' && '1' || '0' }}
```

## Cut 5: Narrow `verify.yml:612-614` Proved-Core Twins, Drop Duplicate `proved-cores.yml` PR Trigger, Drop `needs: [plan]`, Raise `JOBS=16`

1. **Narrow `verify.yml:612-614` twins:** Lines 612-614 currently watch the entire `packages/contract` directory for
   `ledger`, `shard`, and `backoff` [PRIMARY: .github/workflows/verify.yml#L604-L618], firing all three Rattle proofs
   on unrelated contract edits. Narrow each to its actual imports
   [PRIMARY: packages/formal/ledger-proof.test.ts#L10-L11] [PRIMARY: packages/formal/shard-proof.test.ts#L12-L13]
   [PRIMARY: packages/formal/backoff-proof.test.ts#L11-L12]:

```diff
--- a/.github/workflows/verify.yml
+++ b/.github/workflows/verify.yml
@@ -601,19 +601,19 @@ jobs:
           if [ "$GITHUB_EVENT_NAME" = merge_group ] && tip=$(git rev-parse --verify --quiet refs/remotes/origin/main) \
             && [ "$tip" != "$(git rev-parse HEAD)" ] && git merge-base --is-ancestor "$tip" HEAD; then base=$tip; fi
           list=""
-          while read -r core crate twin; do
-            if [ -n "$base" ] && git diff --quiet "$base" HEAD -- "packages/formal/$core-core" "packages/formal/$core-proof.test.ts" "$twin" \
+          while read -r core crate twins; do
+            # shellcheck disable=SC2086
+            if [ -n "$base" ] && git diff --quiet "$base" HEAD -- "packages/formal/$core-core" "packages/formal/$core-proof.test.ts" $twins \
               packages/formal/prove-core.sh packages/formal/wasm-core.sh packages/formal/fixtures/pair-core .github/workflows/proved-cores.yml; then
               echo "$core: nothing of it changed since main at $base, which was proved"
             else
               echo "$core: to be proved"
               list="$list${list:+,}{\"core\":\"$core\",\"crate\":\"$crate\"}"
             fi
           done << 'CORES'
           release gate packages/deploy/release-gate.ts
           release-crash release_crash packages/deploy/release-crash.ts
-          ledger ledger packages/contract
-          shard share packages/contract
-          backoff backoff packages/contract
+          ledger ledger packages/contract/write-guard.ts packages/contract/retry-budget.ts packages/contract/bounded.ts packages/contract/reliability.api.ts packages/contract/contract.api.ts
+          shard share packages/contract/bounded.ts packages/contract/contract.api.ts
+          backoff backoff packages/contract/retry-budget.ts packages/contract/bounded.ts packages/contract/reliability.api.ts
           approvals approvals packages/approvals
           landing landing packages/ci/landing-line.ts
           CORES
```

2. **Eliminate duplicate core proving & plan stall:** Remove the duplicate `pull_request` trigger in
   `.github/workflows/proved-cores.yml` [PRIMARY: .github/workflows/proved-cores.yml#L5-L10], remove `needs: [plan]`
   from `cores` where safe (`verify.yml:399-419`), and raise `JOBS=4` to `JOBS=16` in `packages/formal/prove-core.sh`
   [PRIMARY: packages/formal/prove-core.sh#L57].

## Cut 6: Pull `ghcr.io/siso-os/ci-tools`, Shallow `fetch-depth: 1`, No-Checkout `certified`, & Fork-PR `runs-on` Guards

1. **Pull free public `ghcr.io/siso-os/ci-tools`** (published by `.github/workflows/ci-tools-image.yml`, currently 0
   pulls in `verify.yml` [PRIMARY: .github/workflows/ci-tools-image.yml#L82-L106]):

```yaml
- &tools-cache
  id: tools_cache
  name: Restore pinned CI tools from ghcr.io/siso-os/ci-tools
  run: |
    set -eu
    id=$(bash .github/ci-tools.sh id)
    mkdir -p "$HOME/.cache/siso-ci-tools"
    if docker pull "ghcr.io/siso-os/ci-tools:${id}" 2>/dev/null; then
      cid=$(docker create "ghcr.io/siso-os/ci-tools:${id}" /bin/true)
      trap 'docker rm -f "$cid" >/dev/null 2>&1 || true' EXIT
      docker cp "${cid}:/siso-ci-tools.tar" "$RUNNER_TEMP/siso-ci-tools.tar"
      tar -xf "$RUNNER_TEMP/siso-ci-tools.tar" -C "$HOME/.cache/siso-ci-tools"
      rm -f "$RUNNER_TEMP/siso-ci-tools.tar"
      echo "cache-hit=true" >> "$GITHUB_OUTPUT"
    else
      echo "cache-hit=false" >> "$GITHUB_OUTPUT"
    fi
```

2. **Shallow checkout & zero-checkout aggregator:** Switch `fetch-depth: 0` to `fetch-depth: 1` (or `2` where `HEAD^1`
   is diffed) on non-history-scan jobs and keep `certified` (`verify.yml:954-957`) free of repository checkout.
3. **Guard all 9 `vars.SISO_CI_RUNS_ON` jobs against fork PRs & fix `fast:153` on `merge_group`:**
   Only `fast:153` currently guards `vars.SISO_CI_*_RUNS_ON`, and its expression evaluates false on `merge_group`
   because `github.event.pull_request` is null [PRIMARY: .github/workflows/verify.yml#L153]. Apply the unified guard
   to `heavy:44`, `fast:153`, `queue-mutants:305`, `proofs:339`, `tests:624`, `certify-pass-k:711`,
   `certify-verify:756`, `certify-mutants:792`, `certify-audit:847`, and `certify-assemble:884`:

```diff
--- a/.github/workflows/verify.yml
+++ b/.github/workflows/verify.yml
@@ -41,7 +41,7 @@ jobs:
   heavy:
     if: github.event_name != 'push' && github.event_name != 'pull_request'
     # Its own self-hosted label when SISO_CI_HEAVY_RUNS_ON names one: the longest job, so that runner gets every core.
-    runs-on: ${{ vars.SISO_CI_HEAVY_RUNS_ON || vars.SISO_CI_RUNS_ON || 'ubuntu-24.04' }}
+    runs-on: ${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (vars.SISO_CI_HEAVY_RUNS_ON || vars.SISO_CI_RUNS_ON) || 'ubuntu-24.04' }}
     timeout-minutes: 30
@@ -150,7 +150,7 @@ jobs:
           key: ${{ steps.main_warm.outputs.cache-primary-key }}
   fast:
     if: github.event_name == 'pull_request' || github.event_name == 'merge_group'
-    runs-on: ${{ github.event.pull_request.head.repo.full_name == github.repository && vars.SISO_CI_PR_RUNS_ON || 'ubuntu-24.04' }}
+    runs-on: ${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && vars.SISO_CI_PR_RUNS_ON || 'ubuntu-24.04' }}
     timeout-minutes: 15
```

For the remaining 8 `vars.SISO_CI_RUNS_ON` jobs (`queue-mutants:305`, `proofs:339`, `tests:624`,
`certify-pass-k:711`, `certify-verify:756`, `certify-mutants:792`, `certify-audit:847`, `certify-assemble:884`):

```yaml
runs-on: ${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && vars.SISO_CI_RUNS_ON || 'ubuntu-24.04' }}
```

## Cut 7: Prune Broad Wildcards in `packages/testloop/tree-tests.json`

Once the active lease on `packages/testloop/tree-tests.json` clears, narrow the 14 `["**"]` wildcard entries
(including `packages/gates/v2/engine-judge.test.ts` and `packages/teeth/survivors-and-locks.test.ts`) to explicit
path globs so 1-file documentation PRs no longer trigger heavy compiler/gate judge suites
[PRIMARY: packages/testloop/tree-tests.json#L54] [PRIMARY: packages/testloop/tree-tests.json#L149].

## Audited Notes on `bin/siso-check.ts`

1. **`bin/siso-check.ts:52` (`SISO_LIVE_OFF=1`)**: Verified already opt-out warm mode (`mayAskMemory({}) === true`;
   only sets `SISO_LIVE_OFF=1` when spawned under `NODE_TEST_CONTEXT`, guarded by `bin/siso-check.test.ts:312-313`)
   [PRIMARY: packages/contract/env.ts#L132-L133] [PRIMARY: bin/siso-check.test.ts#L312-L313]. No change needed.
2. **`bin/siso-check.ts:154` (`cacheKey`)**: Fixed in this PR to resolve `<git-common-dir>/siso-cache-key` via
   `git rev-parse --git-common-dir`, sharing HMAC-verified passes across all linked git worktrees of the same
   repository while keeping non-git dirs fail-closed (`null`) and rejecting tampered keys.
