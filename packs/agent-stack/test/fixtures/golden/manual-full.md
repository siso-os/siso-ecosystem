# SISO Supercharged Agent Field Manual

> Auto-generated on-demand reference (deterministic) · Regenerate: `siso-field-manual` · Not preloaded into agent context.

## 1. First-Principles Operating Loop

- **Observe live state first:** inspect git status/branch, open PRs, runner status, disk space, and failing logs before theorizing.
- Don't sit idle. Never merge on red; if main is red, fix main first. Green means GitHub's required checks passed on the exact head. A downed CI box, queued runner or missing `PATH` entry is a problem to solve, not a reason to stop.
- **Prove locally on your own device:** run the repo's local verifier/tests on bare metal or your local VM before concluding anything about CI.
- **Fix root causes, not symptoms:** if trunk is red for every PR, heal trunk first. If a runner VM is thrashing/starved, diagnose CPU/RAM/disk/concurrency instead of blindly retrying.
- **Pause ONLY on the 4 UADP walls:** (1) money/billing, (2) a physical, credential, or secret step, (3) an outward message or public publish sent as the owner, or (4) irreversible deletion or crossing a client wall (frozen LIVE targets & secret/privacy walls). Decide all reversible engineering tradeoffs end-to-end (fewer repos -> open-core/private split -> lower net LOC -> 1-command rollback -> fewer deps -> cheaper verify) and never end in a question unless ⛔.

## 2. This Machine — Live Local CI Capabilities

- <host line>
- <disk line>
- **PostgreSQL 16+ (`PG_BIN`):** `<HOME>/pg` (export `PG_BIN=<HOME>/pg` for local DB tests)
- **Detected tools:** `git`, `gh`, `node`, `python3`, `ast-grep`, `caddy`, `ffmpeg`, `limactl`, `docker`, `colima`
- **Cached Bedrock kit pins (`~/.cache/siso-kit`):** `abcdef0`, `abcdef012345`
- **Agent-kit releases (`~/.local/share/siso/agent-kit/releases`):** `333333333333`, `444444444444`, `555555555555`, `666666666666`, `777777777777`
- **Local Lima VMs:** `vm-a`, `vm-b` (`limactl list`, `limactl shell --workdir / <vm> ...`)
- **Installed SISO CLIs (`~/.local/bin`):** `app-ci-keep`, `ci-run`, `factory`, `quiet-pass`, `siso-link`, `siso-z`, `tf`, `wg`

## 3. Ecosystem & Bedrock Map

- **Bedrock (`siso-ecosystem`):** `~/Projects/siso-ecosystem` (v4.5.6) — deterministic pass/fail gates, kit doctor, ast-grep, strict-test-assert, speed-audit, mutation gate.
  - Fix loop: `npm run check:fast -- <files>` -> commit -> `node bin/siso.ts ship` -> push. Latency audit: `node bin/siso.ts speed-audit`. Client kit sync: `node .agents/siso-kit.ts doctor .` / `sync .`.
- **Agent Stack (`siso-agent-stack`):** `~/stack` (v9.8.7) — judgment layer, skills (2), spells (3), T0 cantrips, familiar, profile sync.
  - CLIs: `siso-able`, `siso-zed`
  - Core skills: `alpha`, `beta`
- **SISO OS (`siso-os`):** `~/Projects/siso-os` — machine/factory control plane, `siso-orient`, `siso-map --brief`, `siso-find`, `quiet-pass`, `factory pr`, `siso-codegraph`, `tf`.
  - Canonical narrow-waist owners (`capabilities.json` — reuse, never reinvent):
    - `cap-10` -> `own-10`
    - `cap-11` -> `own-11`
    - `cap-12` -> `own-12`
    - `cap-13` -> `own-13`
    - `cap-14` -> `own-14`
    - `cap-15` -> `own-15`
    - `cap-16` -> `own-16`
    - `cap-17` -> `own-17`
    - `cap-18` -> `own-18`
    - `cap-19` -> `own-19`
    - `cap-20` -> `own-20`
    - `cap-21` -> `own-21`
    - `cap-22` -> `own-22`
    - `cap-23` -> `own-23`

## 4. Run CI Locally on Any Device

Verify locally on the device you run on while remote CI is down or queued. A local pass is evidence, not green: merge only when GitHub's required checks pass on the exact head.

- **Any SISO-kit stamped repo:** `TZ=UTC quiet-pass -- npm run verify` (typecheck + kit doctor + gates + ast-grep + strict-test-assert).
- **Repos with clean-checkout PR verifier (`ops/ci/local-verify.ts`):** `node ops/ci/local-verify.ts --verify-only` (or post local commit status without `--verify-only`; checks `siso-disk capacity` first).
- **Repos with local warm-CI launcher (`ops/warm-ci/<launcher>`):**
  - Focused check: `PG_BIN=<HOME>/pg ops/warm-ci/<launcher> --mode focus`
  - Full local PR suite (speculative merge vs `origin/main`): `PG_BIN=<HOME>/pg ops/warm-ci/<launcher> --mode pr`
  - Direct affected-module verifier: `PG_BIN=<HOME>/pg TZ=UTC node ops/ci-v3/verify-all.ts --mode pr-fast --base origin/main`
- **SISO OS repo:** `bin/ci-run --changed` (or `bin/ci-run --inventory`).
- **Bedrock (`siso-ecosystem`):** `npm run check:fast -- <files>` or `TZ=UTC npm run verify`.
- **Agent Stack (`siso-agent-stack`):** `npm test && npm run check && npm run spells:verify`.

### Discovered Local Repos & CI Commands
- `a-all` (`~/Projects/a-all`): `node ops/ci/local-verify.ts --verify-only` · `node ops/ci/local-verify.ts` · `ops/warm-ci/c-run --mode focus` · `ops/warm-ci/c-run --mode pr` · `node ops/ci-v3/verify-all.ts --mode pr-fast` · `bin/ci-run --changed` · `bin/ci-run --inventory` · `TZ=UTC npm run verify` · `npm run check:fast -- <files>` · `npm run gates` · `npm run typecheck`
- `b-test-only` (`~/Projects/b-test-only`): `npm test`
- `m-00` (`~/Projects/m-00`): `npm run gates`
- `m-01` (`~/Projects/m-01`): `npm run gates`
- `m-02` (`~/Projects/m-02`): `npm run gates`
- `m-03` (`~/Projects/m-03`): `npm run gates`
- `m-04` (`~/Projects/m-04`): `npm run gates`
- `m-05` (`~/Projects/m-05`): `npm run gates`
- `m-06` (`~/Projects/m-06`): `npm run gates`
- `m-07` (`~/Projects/m-07`): `npm run gates`
- `m-08` (`~/Projects/m-08`): `npm run gates`
- `m-09` (`~/Projects/m-09`): `npm run gates`
- `m-10` (`~/Projects/m-10`): `npm run gates`
- `m-11` (`~/Projects/m-11`): `npm run gates`

## 5. Scenario Playbooks (How to Act When Shit Breaks)

### A. Remote CI Box Down, Offline, Thrashing, or Queued > 5 min
1. **Never sit idle polling.** Check runner state: `gh api repos/<owner>/<repo>/actions/runners` and workflow variables `gh variable list -R <owner>/<repo>`.
2. **Check local VM / keeper on build hosts:** `limactl list`, `limactl shell --workdir / <vm> uptime`, `siso-warm-ci-ctl`. Look for CPU starvation (too many concurrent runners on a small VM), missing runner labels (variable pointing at a label with 0 online runners), or OOM/poweroff.
3. **Verify locally RIGHT NOW** using Section 4 on your current device so you hold a real green/red receipt immediately.
4. **Fix reversible infra bugs and keep working:** never merge on red; stay inside $0/zero-spend and frozen-LIVE walls.

### B. Your PR Fails Because `main` Trunk Is Already Red
1. Never stop with "unrelated failure on main." Check `gh pr list` for an existing trunk-heal PR.
2. Verify and land the trunk-heal PR first (or open a surgical fix for the exact `oxlint`/`knip`/test regression on `main`).
3. Rebase/merge `origin/main` into your branch, re-verify locally, and land once the required checks are green on the exact head.

### C. Missing Binary, Keg-Only Postgres, or Missing Kit Cache Pin
1. Check Homebrew keg-only paths (`/opt/homebrew/opt/postgresql@16/bin`), `~/.local/bin`, and `~/.cache/siso-kit`.
2. If local warm CI asks for a clean SISO CI checkout at `<pin>`, seed it from your local Bedrock repo: `git clone --no-checkout ~/Projects/siso-ecosystem ~/.cache/siso-kit/<pin> && git -C ~/.cache/siso-kit/<pin> checkout --detach <pin>`.
3. Run `siso-bin-sync --apply` if canonical Agent Stack shims are missing from `~/.local/bin`.

### D. Disk Space Low (< 40 GiB) or Local CI Reports `disk-full`
1. Inspect `df -h /` and `du -sh ~/tmp/* ~/.cache/* | sort -rh | head -n 20`.
2. Clean only clearly abandoned temp/mutant scratch dirs you own — never touch active worktrees, vaults, or another agent's live directory.

### E. Slow / Timing-Out Tests or Starved VM
1. Read the verify digest for `timeout, budget=...` vs real assertion failure.
2. If fast checks (`typecheck`/`knip`/`gates`) hit timeout budgets on a runner, check VM load average and runner concurrency first.
3. For real slow tests, run `node bin/siso.ts speed-audit` (or narrow `--mode focus`), kill the structural physics bottleneck, and re-measure.

### F. Multiple Agents Active / Shared Checkout / Partial Blocker
1. Check `lease_list` / `lease_check` and `siso-overlap` before editing shared repos. Commit only your own paths; never force-push, `reset --hard`, `stash`, or kill another agent's process.
2. When one sub-task blocks on a hard wall, finish every other unblocked reversible step first and leave exact evidence + next command.

### G. Repo-Wide Jam ("Steamroll & Unfuck" Protocol)
1. Triage the real bottleneck in 60 seconds: runners (`gh api .../runners`), trunk (`gh run list --branch main`), open PRs (`gh pr list`), disk (`df -h`).
2. Fix trunk + runner/VM starvation FIRST (one trunk break poisons every PR).
3. Verify highest-leverage unblocker PRs locally (lint/knip fixes, PG16/tmpfs OOM/flake fixes, CI speed fixes), land green ones, and fix real code regressions on the rest.
