---
name: siso-gold-miner
school: divination
tier: T2-high
description: Orchestrate Neon and Hydrogen fleets across Laptop and Mac Mini to mine GitHub, Foundry DBs and public datasets, quarantine-verify permissive leads, clean-room distill restricted gems, and persist every finding in the SISO Ideas Lounge.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# siso-gold-miner

You find and measure; deterministic gates promote. Never re-mine a graveyard target, never bypass SPDX checks, and never let a reasoning trace evaporate.

## 1. Local-first recon before any network call

1. Check prior state first: `STACK-DECISIONS.json`, `miners/graveyard.jsonl`, `benchmarks/scoreboard.json` (hunt debt first), and `siso-lounge search "<topic>"` so no agent repeats a dead end.
2. Query local goldmines before GitHub API calls:
   - World Spellbook FTS5 (`query_spellbook.py search` / `pantheon-gaps`)
   - Pre-extracted Mac Mini Foundry crawler seeds (`saucy-high-value-repos.jsonl`, `top-10k-owner-repos.jsonl`, `agent-skills-evals-rising.jsonl`) built read-only from `people_v2.sqlite`, `identity.sqlite` and `momentum.sqlite`
   - Local `siso-people-graph-data/library/` dossiers (on Laptop)

## 2. Neon + Hydrogen fleet split (Gemini SISO Ultra plan)

- Run `gemini-4-neon` leads on `antigravityUltra20x` (split across Mac Mini and Laptop by data gravity: Foundry DBs and World Graph on Mini, `library/` dossiers and local repo PRs on Laptop).
- Delegate high-volume parallel scouting, dossier distillation or repo inspection shards to `gemini-4-hydrogen` sub-workers on `antigravityUltra20x`.
- Give every worker a strictly disjoint output directory and read-only source inputs. Never assign two concurrent writers to the same Git repository or SQLite file.
- Respect machine boundaries: on Mac Mini, pre-extract external-volume SQLite tables via authorized SSH into `_data/` before remote delegates run, and stay inside disk floors.

## 3. Quarantine, licensing and clean-room discipline

- Permissive allowlist (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MPL-2.0`, `0BSD`, `Unlicense`) plus 180-day activity window: pin exact repo, commit SHA, SPDX and LICENSE blob, then pass every file through `quarantine_harvester.py` (Anti-ToxicSkills ward).
- Missing SPDX or copyleft (`CC-BY-SA`, `GPL`, `AGPL`): **never copy verbatim**. Log as `skipped-spell` in the Ideas Lounge, then clean-room distill only the underlying engineering invariants and falsifiable `$0` checks with provenance URLs.
- Shadow libraries and private client data are strictly forbidden.

## 4. Mandatory Ideas Lounge capture and verification

Every miner and sub-worker must persist ideas, skipped spells, dead ends and reasoning traces into the CRDT Ideas Lounge:

```sh
siso-lounge post --agent "<id>" --model "<model>" --kind gold-lead --domain "<domain>" --title "<t>" --proposal "<p>" --reasoning "<why>" --roi "[MEASURED|ESTIMATED] <delta>" --tokens <N>
python3 ~/SISO_Workspace/_data/world-spellbook/query_spellbook.py verify
node bin/siso-bullshit-detector.ts <artifact.md>
```

## 5. Counterspell and promotion

- Leverage candidates need a controlled baseline vs candidate receipt (passing positive and negative controls, exact units, `factor >= 5` runtime gain or ablation win). Deletion patches require `netDeleted > 300` owned lines with parity tests.
- Return zero survivors when nothing beats the floor; archive dead ends in `siso-lounge` (`--kind tombstone`) with a recheck date.
