---
name: siso-deep-shard-audit
description: Run a deep multi-model audit as read-only JSON shards, red-team them with another model family, distill the survivors into existing canonical homes and gates, then clean scratch. Use for deep audits, research fan-outs and post-audit cleanup.
triggers:
  - deep audit, red team or research fan-out across several agents or models
  - turn audit findings into persistent knowledge, gates and tests, then clean up scratch
  - write dispatch prompts for spawned audit or research workers
---

# Deep shard audit: fan out, red-team, distill, clean

An audit lands when its findings are rows, gates or tests in homes that already exist.
Prose summaries and new folders are how audits rot. Workers follow `siso-audit-worker`.

## Phase 0: zero-collision recon (read-only)

- List active sibling threads and agents. Read them; never interrupt or message them.
- List open PRs with their changed files, checked-out branches and worktrees in each target repo.
- Query existing knowledge first (the knowledge base, the fleet memory index, the repo brain).
  If the answer already exists, cite it and shrink the fan-out.
- Write `_data/scratch/<slug>/PLAN.md`: workstreams, owners, audited git ref, return paths.

## Phase 1: parallel multi-model fan-out (read-only, into scratch)

Split by orthogonal question, not by file. Spread workstreams across model families and hosts.
Each worker returns `<id>-<topic>.json` + `<id>-<topic>.md` into `_data/scratch/<slug>/`.

Fleet routing and anti-stall rules:
- Default deep workers to `effort: "high"` (minutes, full depth). Reserve `"max"` for one
  ultra-hard proof; max-effort fan-outs stall for many minutes in thinking.
- Check free RAM and CPU, and any sibling live-media test, before running a typechecker or a
  full `node --test` locally. Offload heavy suites to a remote build host or stagger builds.
- Watch for gateway 500s and capacity retry loops. Cancel a looping worker and re-route the
  same brief to a healthy seat at once; do not wait it out.
- Any brief that targets a shared (non-worktree) checkout carries a safety gate:
  "verify `git status --short` is empty and the branch is X, else return FAIL".
- Workers read code as `git show origin/main:<path>`, never a stale local tree.

Every brief uses TASK / GOAL / CONSTRAINTS / RETURN / STOP / VERIFY. Templates:

1. **Code and runtime wiring.** TASK: trace <flow> from entry point to side effect on
   `origin/main@<sha>` via `git show`. GOAL: what is wired, dead or stubbed, with file:line.
   CONSTRAINTS: read-only; follow `siso-audit-worker`. RETURN: shard JSON + MD to <path>, first
   line PASS/FAIL. STOP: after <N> tool calls. VERIFY: every claim cites a path:line at the ref.
2. **External platform, API and terms research.** TASK: current limits, APIs and policy for
   <platform>. GOAL: graded facts with `sourceUrl` + `dateRead`. CONSTRAINTS: vendor docs beat
   third-party summaries; a blocked fetch gets an absence receipt, never a guess. RETURN/STOP/VERIFY
   as above; VERIFY: no row above `source-asserted` without independent reproduction.
3. **Testing and test-theater forensics.** TASK: classify each test for <area> as real proof or
   theater. GOAL: kill-rate view, not a green count. CONSTRAINTS: flag mocked transports, dropped
   request bodies, 0-pixel screenshots, skip-on-CI-yet-green, evidence split over branches,
   tests of unwired helpers. VERIFY: each verdict names the assertion line that decides it.
4. **Chaos failure modes and license-verified OSS benchmark.** TASK: enumerate how <system>
   fails physically (network, power, clock, disk, process death) and find OSS that solved each.
   GOAL: TAKE / ADAPT / REJECT per candidate. CONSTRAINTS: read LICENSE at the exact commit; pin
   by sha. VERIFY: each TAKE names license, commit and the failure mode it kills.
5. **Ecosystem docs and governance gate.** TASK: before Wave 2 writes one byte, map every
   finding type to its existing canonical home. GOAL: a destination map plus REJECT for any new
   folder, index or CLI. CONSTRAINTS: read the doc-GC policy, rules and repo map at `origin/main`.
   VERIFY: each destination exists on `origin/main` (path receipt) or is flagged as wrong in the brief.

## Phase 1.5: cross-model red-team sceptic pass

Hand every Wave 1 shard to a different model family than the one that wrote most of them.
It hunts contradictions between shards and resolves each against `origin/main`. It also flags
silent four-truth upgrades (a vendor claim tagged as a record), live-host, PII and personal-path leaks,
test-theater blind spots and briefs that were wrong about where things live. Its verdict on
the audit and its verdict on the product are two separate lines.

## Phase 2: canonical four-layer distillation

Never invent a new doc folder, index file or a fourth query CLI. Use the governance map.

1. **Cold vault.** `research/YYYY-MM-DD/<slug>/` in the vault repo plus a `_data/archive` copy:
   `pack.json` (`siso.research-pack/1`), `rows.jsonl`, `synthesis.json`, `notes/`, `check/`,
   and `MANIFEST.json` (`siso.research-bundle/1`) with SHA-256 per file.
2. **Domain atlas.** `knowledge/*.jsonl` rows each carrying `sourceUrl`, `dateRead` and a
   four-truth level, plus a plain-English deliverable pack compiled and checked by the atlas build.
3. **Client repo hot memory and executable law.** Fleet-memory truths and `falsifiedDeadEnds`;
   scars registered in every scar ledger the repo keeps, with the `owed` ratchet held; `oracles/`
   acceptance tests with planted-fault negative controls; `rules.json`; at most one
   `docs/sop/*.md` within the doc-GC cap with graded numbers; one pointer line in the repo map.
4. **Isolated worktrees.** Branch each implementation PR off `origin/main` in its own worktree.
   Diff your planned files against every open PR; zero collisions before the first edit.

Fix the lowest layer that can stop the mistake: type, test, gate, then rule. Prose is last.

## Phase 3: sanitize, prove, then clean scratch

- Scan every outgoing file before commit: live hosts, real-creator or customer names, tokens,
  cookies, keys, and absolute home or user paths. Prose saying "never write X" still leaks X.
- Prove each new gate bites: plant the defect, watch it fail for the right reason, restore,
  watch it pass. Run with `TZ=UTC`; a skipped test counts as red.
- Verify the vault and `_data/archive` manifests (recompute every SHA-256) before deleting anything.
- Only then delete `_data/scratch/<slug>/` and confirm `git status --short` is clean in every
  touched repo. Archive is reversible; deletion before the manifest verifies is not.

## Anti-patterns

- Spawning before recon, then discovering a sibling already owns the files.
- Same model family writing and red-teaming the shards.
- A synthesis markdown as the final artifact.
- Green counts quoted without the real-proof versus theater split.
- Deleting scratch before the archive manifest verifies.

## Done means

Every surviving finding is a row, test, gate or scar in an existing home. Each new gate was
seen to fail on a planted defect. The vault and archive manifests verify, scratch is gone,
every touched repo is clean, and the report states the audited ref and the limits of the proof.
