# ADR-010 · Hardened Hybrid Open-Core Super-Repo Topology

Adopted 2026-12-25 (amended 2026-12-26 alongside ADR-012). Supersedes prior ad-hoc topology proposals so agents and humans never re-litigate monorepo vs multi-repo.

## Decision

SISO runs a **Hardened Hybrid Open-Core Topology** with direct public authoring and zero two-writer mirrors:

1. **Public Open-Core Bedrock Kernel (`siso-os/siso-ecosystem`, stays in the `siso-os` organization):**
   - **Why it stays in an organization:** GitHub Merge Queue (`merge_group:`) is organization-only and unavailable on personal user accounts (`sisodias`) [PRIMARY: https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue]. Keeping `siso-ecosystem` in `siso-os` preserves `HEADGREEN` merge-queue certification and every `uses: siso-os/siso-ecosystem/.github/workflows/...` caller.
   - **Runner and ruleset plan strategy (amended 2026-12-26):** Keep paid GitHub Pro on the private personal account (`sisodias`) so branch-protection rulesets stay active on private repositories (private-repo rulesets require a paid plan [PRIMARY: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets]). Add a paid Team seat on the public `siso-os` organization (unlocking 60 concurrent public runner slots vs 20 on Free [PRIMARY: https://docs.github.com/en/actions/reference/limits]) when 7-day p95 runner queue wait exceeds `60 s`.
   - **Code kernel (`packages/*`, `bin/*`, `.agents/*`, `skills/*`):** Bedrock checks (`bedrock-check`) and zero-dep runtime parts (`bedrock-parts`), governed by the four internal folder tiers and `artifacts.manifest.json` in ADR-012.
   - **Legacy `packs/*` folders:** Existing `packs/*` directories are classified for extraction or archival in `artifacts.manifest.json` (ADR-012). Standalone private application workspaces stay in private repos and are never folded into `packs/` or checked on public runners.
2. **Direct Public Authoring (`siso-os/*`, zero two-writer mirrors; amended 2026-12-26):**
   - Public open-source code is authored directly in its canonical `siso-os/*` repository (including the two Bedrock kernel repos `siso-os/siso-ecosystem` and `siso-os/siso-disk-os`; see ADR-012).
   - Zero mirror-on-green bots and zero two-writer mirrors: every public package has exactly one authoritative git repository.
   - A one-way cleared export is permitted only where an application originates inside a private monorepo, exported as a clean zero-history tree only after passing fail-closed `siso-oss-check` (blocking secrets, private terms, non-public hosts, and incompatible licenses).
3. **Private Company, Operator, and Regulated Data Repos:**
   - Private company workspace (`sisodias/siso`): internal operations, brand, and private apps; never flipped public in place because historical commits hold private terms and large assets.
   - Private operator scripts (`sisodias/siso-omarchy`): private host automation and throttled rollout tooling (portable machine-kernel primitives live directly in `siso-os/siso-disk-os`, ADR-012).
   - Private datasets (`sisodias/siso-people-graph-data`): isolated on private self-hosted CI.
4. **Hard Client Walls (isolated private repos per client deployment):**
   - Client deployments never clone full super-repo history and never mix data across boundaries.
   - Client repos hydrate Bedrock via single-commit `--depth=1` remote fetch (`#423`) or deterministic `siso-kit-runtime-<version>.tar.gz` release assets (`#424`, excluding `packs/`), consume immutable hash-locked parts via `kit.lock`, keep local overrides in `patches/`, and promote sanitized lessons/scars back upstream.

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
