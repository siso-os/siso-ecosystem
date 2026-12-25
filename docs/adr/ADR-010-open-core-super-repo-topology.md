# ADR-010 · Hardened Hybrid Open-Core Super-Repo Topology

Adopted 2026-12-25. Supersedes prior ad-hoc topology proposals across the estate so agents and humans never re-litigate monorepo vs multi-repo.

## Decision

SISO runs a **Hardened Hybrid Open-Core Super-Repo** with four strict tiers and zero copy-paste bridges:

1. **Public Open-Core Super-Repo (`siso-os/siso-ecosystem`, stays in the `siso-os` organization):**
   - **Why it stays in an organization:** GitHub Merge Queue (`merge_group:`) is organization-only and unavailable on personal user accounts (`sisodias`). Keeping `siso-ecosystem` in `siso-os` preserves `HEADGREEN` merge-queue certification and every `uses: siso-os/siso-ecosystem/.github/workflows/...` caller.
   - **One-paid-account runner strategy:** Moving the single `$4/mo` subscription from personal `sisodias` Pro to 1-seat `siso-os` Team unlocks 60 concurrent free 4-vCPU public runners with native Merge Queue on `siso-ecosystem`, plus 20 free concurrent runners on `sisodias` Free and 20 on `sisolabs` Free (100 concurrent free public runners total for `$4/mo`).
   - **Layer 0 (`packages/*`, `bin/*`, `.agents/*`, `skills/*`):** Bedrock physics kernel, Blood `onepass`, Rattle WASM cores, `WarpClock v5`, gates, scars, `siso-kit` stamper, and signed CI receipts.
   - **Layer 1 (`packs/*`):** Standalone MIT OS packs folded in cleanly (`packs/ui-bank`, `packs/agent-stack`, generic `packs/data-os`), each with its own entry point and zero-history export manifest.
   - **Voice, Task OS and Disk OS are not folded in** (amended 2026-12-25). They already have one home, `sisodias/siso` (`apps/voice/app`, `packages/task-os`, `agents/harness/disk-os`), where their tests run and from where their public copies are printed. The aim is one home for each part, not one repo for all of them, and a second move would only change the address.
   - **Business OS is not a layer here.** It stays private in `sisodias/siso` (amended 2026-12-25): its ledger marks it strictly private and 446 of its files came from a partner, so it is never folded into `packs/`, never checked on public runners and never mirrored.
2. **Public Community Showcase Mirrors (`siso-os/*`):**
   - Each public copy is printed from its one home, `packs/*` here or `sisodias/siso`, by one job that runs every hour (`siso-os/siso-ui-bank`, `siso-os/siso-agent-stack`, `siso-os/siso-disk-os`, `siso-os/siso-voice`, `siso-os/siso-task-os`) as a clean, zero-history snapshot (`git archive`) after passing fail-closed `siso-oss-check` (blocking secrets, private terms, non-public hosts, and incompatible licenses).
   - No bot rollout PRs run against auto-exported mirrors (prevents dual-writer races).
3. **Private Company, Machine Ops, and Regulated Data Repos (3 repos):**
   - Private company workspace (`sisodias/siso`): agency ops, brand, private apps, and media stripped to object storage; never flipped public in place because historical commits hold private terms and large assets.
   - Machine & fleet orchestration (`sisodias/siso-omarchy`): host scripts, LaunchAgents, and throttled `siso-kit-rollout`.
   - Private people dataset (`sisodias/siso-people-graph-data`): isolated on dedicated self-hosted CI.
4. **Hard Client Walls (isolated private repos per client):**
   - Clients never clone full super-repo history and never mix data across boundaries.
   - Clients hydrate Bedrock via single-commit `--depth=1` remote fetch (`#423`) or deterministic `siso-kit-runtime-<version>.tar.gz` release assets (`#424`, excluding `packs/`), consume immutable white-label packages via `kit.lock`, keep local overrides in `patches/`, and promote sanitized lessons/scars back upstream.

## Measured Drivers (2026-12-25)

- **Bot churn killed:** Prior to `every_hours` throttling (`siso-omarchy#795`), 219 of 307 merged PRs (`71.3%`) across five consumer repos in seven days were automated version-bump PRs [MEASURED: GitHub PR log 2026-12-18..2026-12-25 across siso-ui-bank, siso-agent-stack, siso-token-factory, siso-world-graph, siso-people-graph-data].
- **Free 10 GiB Actions cache cliff solved:** `#391` and `#420` stopped PR and `merge_group` cache writes on `verify.yml`, dropping active `siso-ecosystem` cache usage from `10.00 GiB` to `0.80 GiB` [MEASURED: `gh api repos/siso-os/siso-ecosystem/actions/cache/usage` 2026-12-25]. Heavy immutable CI tools move to free public `ghcr.io` container images (zero Actions cache bytes).
- **Client hydration decoupled:** `#423` cut remote kit fetches from full history (`98.6 MiB`) to a single `--depth=1` commit (`5.3 MiB`), and `#424` attaches a runtime-only tarball (`3.9 MiB`, excluding `packs/`) to every certified release tag [MEASURED: PRs #423 and #424 local archive/clone verification 2026-12-25].
- **Size laws aligned to GitHub physics:** `#397` and `#410` raised AI-invented repo/blob caps to `128 MiB` / `2 MiB` and unified `siso-oss-check` on the same `LIMITS` constant [PRIMARY: `packages/kit/laws.ts:9` and `bin/siso-oss-check.ts:17`].

## Hard Walls (Never Override)

- Never run private client CI or non-CI workloads on public GitHub-hosted runners.
- Never transfer `siso-os/siso-ecosystem` to a personal user account (personal accounts lack GitHub Merge Queue).
- Never publish dirty private git history directly; always export zero-history trees through `siso-oss-check`.
- Never allow PR or `merge_group` jobs to write Actions caches on 10 GiB free-cap repositories (`test/required-names.test.ts` enforces this).
- Never delete an archived repo or dataset without two verified copies and a catalogue record.
