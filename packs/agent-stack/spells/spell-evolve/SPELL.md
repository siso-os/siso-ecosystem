---
name: spell-evolve
school: meta-magic
tier: T1-ritual
description: Turn real cast friction, scars or sharper principles into compressed, ablation-checked Spell upgrades, run by a separate sub-agent after a cast.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# spell-evolve

Every time a Spell is cast and reveals a real gap, scar, dead path, or sharper law, spin off an isolated Spell-Evolver sub-agent off the main critical path so Spells self-iterate with usage without ever bloating.

## 1. Trigger Gate (Prevent Fork-Bombs & Trivial Churn)

Trigger `spell-evolve` ONLY when a cast produced at least ONE concrete observation:
- **Broken reagent or stale path** (command failed, file moved, API changed).
- **Repeated friction or scar** (agent wasted turns or hit a hidden trap not covered by the Spell).
- **Higher-density law or shortcut** (found a deterministic CLI/AST check or sharper heuristic that cuts tokens `>= 15%` or prevents a failure class).
- **Cross-realm discovery** (a principle from a third domain transfers directly into this Spell or `superintelligence`).

Hard fuse: `recursionDepth === 0`. A `spell-evolve` sub-agent may NEVER spawn another `spell-evolve` sub-agent.

## 2. Emit Structured Observation (Main Agent — `< 2 Seconds`)

Append one evidence-only echo (never interrupt the primary task). A scalar proof pointer is mandatory: prose-only echoes exit 1 and are dropped by the steward.

```sh
node bin/siso-spell.ts echo --spell "<spell-id>" --kind "<scar|shortcut|reagent|compression|cross-realm>" \
  --evidence "<cmd/log>" --delta "<1-line change>" --exit-code <1..255>   # or --trace-sha | --correction-sha256 | --metric-delta
node bin/siso-spell.ts steward-check "<spell-id>" --json                  # wake gate: a scar wakes now, else 3 echoes per day
node bin/siso-spell.ts steward-check "<spell-id>" --record-wake           # steward only: advance the wake cursor
node bin/siso-spell.ts coalesce                                           # one pending batch per spell for the single steward run
```

Dispatch ONE async sub-agent (or dedicated Spell-Owner thread) scoped strictly to `<spell-id>` in an isolated branch/worktree. Coalesce multiple queued observations for the same `<spell-id>` into one owner run.

## 3. Anti-Bloat Evolution Law (Information Density Must Strictly Increase)

The Spell-Evolver sub-agent MUST obey all four constraints:
1. **Subtract-or-Compress Ceiling (`<= 120` lines):** Never blindly append. To add N lines, delete or tighten >= N weaker lines, or move reference tables into `references/`.
2. **Compile Downward First:** If the improvement is deterministic (path check, lint rule, regex, CLI flag, schema check), move it into `cast.ts` / `reagents` / a `$0` T0 Cantrip (zero model tokens) rather than adding prose.
3. **Zero Unverified Claims:** Run `node bin/siso-spell.ts verify .` (anti-hype, valid frontmatter, valid `spell.json` SHA-256), then `node bin/siso-spell.ts seal <spell-id>` after the reviewed edit.
4. **Update Lineage & Changelog:** Bump `version` (`patch` for reagent/clarity fixes, `minor` for behavioral/cantrip upgrades) and record observation provenance.

## 4. Direct Promotion vs Ablation Gate

- **Tier-Safe Patch (broken reagent, typo, dead path, deterministic fix):** Pass `node bin/siso-spell.ts verify .` + spell unit test -> open PR / auto-merge on green CI.
- **Heuristic or Workflow Rewrite:** Run blinded A/B ablation against the prior spell revision (run both revisions inside the kernel membrane with `siso-familiar exec`):
  - Record the A/B as a `siso.eval-receipt/1` signed by a different vendor than the author, then gate it with `siso-familiar guard-check <repo> --snapshot <snapshot.json> --receipt <receipt.json> --author <v> --judge <v>`.
  - **Promote directly** only if the receipt clears the `bestOfNPassRate` hurdle: strictly higher pass rate, or equal pass rate with `tokenDeltaPct < 0`.
  - **Reject & Tombstone** otherwise: write the rejected mutation to `spells/<id>/tombstones.jsonl` so future evolvers never repeat the failed edit.

## 5. Cross-Spell Rule-of-Three Harvest

If the same structural discovery appears across 3 distinct Spells, file a promotion candidate into the `superintelligence` universal kernel or a shared Bedrock lint wall.
