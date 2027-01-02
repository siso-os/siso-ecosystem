# ADR-012 · Bedrock Two Kernels, Three Artifacts, and Token-to-Code Ratchet

Adopted 2026-12-26. Supersedes [ADR-011](ADR-011-where-each-package-lives.md) and aligns [ADR-010](ADR-010-open-core-super-repo-topology.md) on one non-stack taxonomy, three release artifacts, four internal folder tiers, and a deterministic Token-to-Code Ratchet.

## 1. Four-Part Non-Stack Architecture

The four SISO Labs pillars are **not** a vertical runtime stack. A client deployment must keep operating cleanly with both Agent OS and Great Library switched off, so neither may sit as a runtime dependency underneath Agency OS.

| Pillar | Role | Runtime Requirement on Client Production |
|---|---|---|
| **Bedrock** | **The floor** — code verification, zero-dep runtime parts, machine safety, and shared trust contract (keys, signatures, receipts, rollback rules) | Only `bedrock-parts` (hash-locked in app) and `bedrock-machine` (host/release receiver) |
| **Agency OS** | **The standalone product** — business workspaces, domain packs, comms, private data storage, shipped UI components | Runs standalone with Agent OS and Great Library switched off |
| **Agent OS** | **The factory** — agent cockpit, admission/fleet control, agent kit, task orchestration, token meter, evals | **Never** installed on client production boxes |
| **Great Library** | **The shelf** — UI catalogue, software/model indices, public datasets, ideas | Read while building; **never** required at runtime |

**One-question switch-off placement test:** Switch the component off.
1. If a client business stops operating, it belongs in **Agency OS** or **Bedrock**.
2. If only our build/coding agents slow down, it belongs in **Agent OS**.
3. If only discovery or reference lookup degrades, it belongs in **Great Library**.

## 2. One Bedrock, Two Repos, Three Artifacts

Bedrock splits into two kernels across two public MIT repositories and three explicit release artifacts:

| Artifact | Canonical Repo | Scope & Consumer |
|---|---|---|
| `bedrock-check` | `siso-os/siso-ecosystem` | Developer machines and CI checks, gates, scanners, proof engines, and kit tooling |
| `bedrock-parts` | `siso-os/siso-ecosystem` | Zero-dependency runtime primitives copied and hash-locked (`kit.lock`) into apps |
| `bedrock-machine` | `siso-os/siso-disk-os` | Host, disk, memory, backup, and DB-aware release receiver — strictly **zero coding-agent code** |

- **Why two repos:** Keep the TypeScript code kernel in one repo (`siso-ecosystem`) to avoid cross-repo version-bump churn (ADR-010), while isolating the machine kernel (`siso-disk-os`) so host, disk, and release-receiver fixes ship independently of lint/gate churn with their own release cadence and safety gate.
- **No repo renames yet:** GitHub redirects git clones on rename but does **not** redirect GitHub Actions `uses:` workflow calls (`repository not found` [PRIMARY: https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository]). Keep `siso-os/siso-ecosystem` and `siso-os/siso-disk-os` until every Actions caller migrates.

## 3. Four Internal Folder Tiers & Machine-Verified Manifest

Inside `siso-os/siso-ecosystem`, every `packages/*` and `packs/*` folder maps to one target bucket in `artifacts.manifest.json`, enforced alongside `layers.json` by `test/artifacts-manifest.test.ts`:

| Tier / Bucket | Artifact | `shipsToClients` | Import Rule |
|---|---|---|---|
| `parts` (`parts/`) | `bedrock-parts` | `true` | Imports nothing outside `parts/` (Node built-ins and `parts/` only) |
| `check` (`check/`) | `bedrock-check` | `true` | May import `parts/` and `check/`; never new imports from non-shipping buckets |
| `ship` (`ship/`) | `bedrock-check` | `true` | May import `parts/`, `check/`, and `ship/`; never new imports from non-shipping buckets |
| `lab` (`lab/`) | `none` | `false` | Experiments (`blood-*`, `race`, `evolve`, `radar`, corpus); never imported by shipping code, never shipped in client bundles |
| `extract-agent-os` | `none` | `false` | Moves to Agent OS (`agent-kit`, `cockpit`, `fleet`, `flywheel`, `spells`, `think`, `packs/agent-stack`) |
| `extract-ui` | `none` | `false` | Moves to UI / Great Library separation (`ui-recipes`, `packs/ui-bank`) |
| `archive` | `none` | `false` | Retired once last caller migrates (`packs/business-starter`) |

**Deterministic enforcement (`test/artifacts-manifest.test.ts`):**
1. Every directory in `packages/*` and `packs/*` must be classified in `artifacts.manifest.json` (zero unclassified drift, zero phantom entries).
2. Zero entries in `lab`, `extract-agent-os`, `extract-ui`, or `archive` may set `shipsToClients: true`.
3. Static import scan enforces zero imports from `parts` into any non-`parts` bucket (`maxLegacyViolations: 0`) and holds existing `check`/`ship` -> non-shipping edges on a shrink-only ratchet (`maxLegacyShippingViolations`).

## 4. Token-to-Code Ratchet

Verification and repeatable engineering steps must ratchet downward from LLM tokens into deterministic code:

1. **Defect ratchet (`SCARS.json`):** Every recurring defect becomes a deterministic guard row in `SCARS.json` paired with a planted-bug fixture verified by `old-bugs` (`packages/scar-promote/vaccines/bin/siso-scar-guards.ts`), never prose alone.
2. **Workflow ratchet (`packages/trace-compile`):** Repeated green multi-step agent tool-call traces compile into zero-LLM-token sealed Spell manifests (`siso.trace-lock/1` in `packages/trace-compile/trace-lock.ts`) with fail-closed secret scanning, path-glob containment, and SHA-256 source/tree/spell digests.
3. **Unified proof cache (`packages/testloop` lineage):** Converge overlapping verification caches (`siso-check`, gates cache, `testloop`, CI proof store, and `proved-skip` shadow) onto one content-addressed key (command, input content digests, tool versions) and one Ed25519-signed receipt (`siso.ci-proof/1` in `packages/testloop/proof-envelope.ts`), retiring redundant cache formats once parity is proven.
