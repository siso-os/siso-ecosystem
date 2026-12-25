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
- <pg line>
- <tool lines>

## 3. Ecosystem & Bedrock Map

- **Bedrock (`siso-ecosystem`):** deterministic pass/fail gates, kit doctor, strict-test-assert, speed-audit. Run `TZ=UTC npm run verify` in any stamped repo.
- **Agent Stack (`siso-agent-stack`):** `<STACK>` — judgment layer, skills (0), spells (0), T0 cantrips, familiar, profile sync.

## 4. Run CI Locally on Any Device

Verify locally on the device you run on while remote CI is down or queued. A local pass is evidence, not green: merge only when GitHub's required checks pass on the exact head.

- **Any SISO-kit stamped repo:** `TZ=UTC quiet-pass -- npm run verify` (typecheck + kit doctor + gates + ast-grep + strict-test-assert).
- **Repos with clean-checkout PR verifier (`ops/ci/local-verify.ts`):** `node ops/ci/local-verify.ts --verify-only` (or post local commit status without `--verify-only`; checks `siso-disk capacity` first).
- **Repos with local warm-CI launcher (`ops/warm-ci/<launcher>`):**
  - Focused check: `ops/warm-ci/<launcher> --mode focus`
  - Full local PR suite (speculative merge vs `origin/main`): `ops/warm-ci/<launcher> --mode pr`
  - Direct affected-module verifier: `TZ=UTC node ops/ci-v3/verify-all.ts --mode pr-fast --base origin/main`
- **SISO OS repo:** `bin/ci-run --changed` (or `bin/ci-run --inventory`).
- **Bedrock (`siso-ecosystem`):** `npm run check:fast -- <files>` or `TZ=UTC npm run verify`.
- **Agent Stack (`siso-agent-stack`):** `npm test && npm run check && npm run spells:verify`.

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
