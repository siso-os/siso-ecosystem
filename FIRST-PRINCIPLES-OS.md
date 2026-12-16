# First-Principles OS

Ship compounding leverage fast, prove it on real artifacts, and protect the few walls that cannot be undone.

## 1. Two-way doors ship; one-way doors prove

- **One-way doors** (production LIVE hosts, real customer/staff/payroll data, secrets, money ledgers, auth/capabilities, migrations, external messages, locked UI) require real-environment proof (real Postgres, real browser/wire trace, planted-bug check seen red, and clean rollback) before shipping.
- **Two-way doors** (DEV tooling, local CLIs, agent workflows, sandboxes, fuzzers, merge drivers, browser drivers, context compressors) **spike first and ship on green**. If reverting is a config line, binary uninstall, or single PR, never stall it behind committees or multi-day ablation rituals.
- Never freeze capability expansion when a reversible tool cuts agent tokens, wall time, RAM, or failure rates on active work.

## 2. Steal leverage before writing code (OSS-first)

- Default order: **run a maintained OSS CLI/tool -> wrap/integrate it -> build in-house only for core domain physics or missing glue.**
- Never hand-roll a weak clone of a maintained OSS tool (`agent-browser`, `Bombadil`, `Schemathesis`, `squawk`, `pgfence`, `oasdiff`, `PinchTab`, `Lightpanda`, `rtk`, `mergiraf`, `workerd`, `gondolin`) to satisfy purity dogma.
- **Zero-dependency scope:** `dependencies: {}` protects the MIT enforcement kernel (`packages/contract`, `packages/gates`, `packages/scan`) — never let it ban pinned external CLIs, devDependencies, or isolated daemons (`packages/kit/toolchain.ts`).
- **License boundary:** MIT/Apache-2.0/BSD/ISC enter directly; GPL/AGPL/LGPL/ELv2/BUSL tools run cleanly across a **PROCESS boundary** (`RUN-CLI`: standalone external binary, never copied or linked into MIT source).

## 3. Spike-measure-ship (kill the write-only graveyard)

Every credible OSS lead gets a short live spike in a sandbox on a real task — never parked indefinitely as an unrun JSON row (`npm run radar -- --spike-queue`).

| Signal | Track | Action |
|---|---|---|
| 0-to-1 capability or external OSS CLI with no incumbent | **Track 1 (`spike`)** | Install & run live on loopback/fixture; verify safety wall + real fault catch -> **ADOPT (`SPIKE-PASS`)**. |
| Replacing an already-adopted incumbent or justifying paid spend | **Track 2 (`bench`)** | Run paired interleaved A/B + planted-bug check (`packages/radar`), then promote on measured win. |
| Fails the task, flakes, or adds net upkeep | **Reject** | Record a crisp falsification note so the team never repeats the dead end. |

- Measure on real work, not synthetic theater. Tag numeric claims in canon docs and receipts (`[MEASURED: receipt]`, `[PRIMARY: source]`, `[DERIVED: formula]`, `[VENDOR_CLAIM]`).
- Do not demand statistical timing sweeps for tools that unlock a **new capability** (browser `@e` refs, UI property fuzzing, API fuzzing, SQL lock linting, AST merging, secret isolation).

## 4. Physical floor & bottleneck focus

- Profile before optimizing; attack the term that dominates real wall time, token burn, RAM, or human review minutes.
- Delete genuinely dead code and broken abstractions when they get in the way — **no deletion quotas**, and never block a high-leverage upgrade waiting on unrelated deletions.

## 5. Truth & failure-mode discipline

- **The running system outranks prose.** Tests, receipts, and code on trunk beat summaries, vibes, and unrun hostile opinions.
- **No fake green:** no skips, no `.only`, no lint suppressions, no mock-DB passes gating real Postgres releases.
- **Critiques must propose a runnable test or superior mechanism.** Unrun skepticism never vetoes a working spike.
- Fix recurring bugs at the lowest layer that stops the class (types -> storage/runtime constraints -> static rule -> planted-fault test).

## 6. Hard walls (never move)

1. Production LIVE hosts stay read-only unless explicitly authorized; DEV and loopback are where work ships.
2. No secrets, credentials, transcripts, or client PII in git, logs, fixtures, or third-party prompts.
3. Client data residency is physical and never bypassed.
4. Pause for the owner only on: a physical step, new money/spend, or an external message sent as a person.

## 7. Decision contract

1. **Leverage:** What bottleneck or capability this unlocks, and which OSS tool/mechanism we are wiring.
2. **Door & proof:** Two-way (Track-1 spike receipt + clean rollback) or one-way (real-artifact + planted-bug proof).
3. **Next move:** Ship, spike, or drop — with the exact command or PR.
