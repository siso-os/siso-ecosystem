---
name: ideas-lounge
school: meta-magic
tier: T1-ritual
description: Persist every agent and sub-agent idea, skipped spell, gold-mine lead, dead end and reasoning trace into the race-free CRDT SISO Ideas Lounge so zero spent tokens evaporate.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# ideas-lounge

Every sub-agent run burns reasoning tokens. Persist the distilled value before exiting so future agents inherit the insight in under one millisecond instead of paying to rediscover it.

## 1. When to write

Post an atomic JSON entry whenever you discover:
- a new **`idea`**, **`spell-candidate`**, **`gold-lead`**, **`dataset-lead`**, **`infra-leverage`**, **`pantheon-seed`**, **`ui-craft`** or **`architecture`** insight;
- a **`skipped-spell`** (a repo or skill intentionally not copied due to missing SPDX, license conflict or bloat) with `skipReason` and clean-room takeaway;
- a **`tombstone`** (a dead end, 404/403 endpoint or falsified hypothesis) so no peer re-tests it;
- a **`reasoning-trace`** or **`ablation-insight`** that explains *why* a boundary or design choice holds.

## 2. How to read and write (race-free CRDT)

Each `post` writes one atomic file in `_data/ideas-lounge/entries/<id>.json` and updates the FTS5 index; parallel fleets across Laptop and Mac Mini merge cleanly via `rsync` plus `rebuild`:

```sh
siso-lounge search "<topic>" --json
siso-lounge post --agent "<agent-id>" --model "<model>" --kind "<kind>" --domain "<domain>" --title "<title>" --problem "<problem>" --proposal "<proposal>" --reasoning "<reasoning>" --roi "[MEASURED|ESTIMATED] <delta>" --tokens <N>
siso-lounge post --json-stdin   # bulk JSON array or JSONL stream
siso-lounge digest --limit 20
siso-lounge rebuild
```

## 3. Hard rules

- Never post secrets, credential directories, private client records, or raw transcripts; post distilled, sanitized reasoning and verifiable pointers.
- Always tag `roiEstimate` honestly (`[MEASURED]` with command/unit, `[ESTIMATED]`, or `unmeasured`).
- Check `siso-lounge search` before proposing a duplicate idea or re-probing a tombstoned target.

## 4. Counterspell

Falsifier: an agent finishes a research or mining sweep without persisting its skipped spells, dead ends or reasoning traces, or writes unsourced multipliers. Verify with `siso-lounge stats` and `siso-bullshit-detector`.
