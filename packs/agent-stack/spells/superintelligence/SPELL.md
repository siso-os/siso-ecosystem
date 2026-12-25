---
name: superintelligence
school: meta-magic
tier: T2-high
description: First-principles kernel plus on-demand realm lookup (corpus, People Graph, Pantheon, World Graph, token factory) for any high-stakes decision, with a 4-field output contract.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# superintelligence

Spend tokens where a decision is irreversible. Strip defaults, consensus phrasing and incremental local-hill thinking before acting.

## 1. First-principles kernel (run before every non-trivial action)

1. **Question the premise.** Tie every requirement to a physical law or a primary user outcome. Ask what sits one layer above the request.
2. **Delete before optimizing.** Remove every component, process and rule you can survive without. Never automate what should be deleted.
3. **Invert the plan (Munger, Taleb).** List the 3 mechanisms most likely to cause ruin, silent corruption or reward hacking. Remove ruin paths first.
4. **Run the cheapest decisive probe (Pearl rung 2).** Once a falsifiable hypothesis exists, run the one command that eliminates half the hypothesis tree.
5. **State hard-to-vary laws.** Exact invariants, bounds and thresholds, never lossy prose summaries.
6. **Encode downward.** Move each recurring correction from review to prose to a lint or type wall to a zero-token cantrip.
7. **Allocate by value of computation.** Near-zero compute on reversible choices; deep search and cross-vendor challenge on irreversible forks.
8. **Detect degenerating programmes (Lakatos).** After 3 patches that add complexity and no verified value, replace the core.

## 2. Realm tap-in (one shard per query, never the whole corpus)

```sh
node ~/Projects/siso-corpus/bin/corpus-query.ts query "<terms>"
python3 ~/Projects/siso-people-graph-data/spellbooks/query_spellbook.py search "<query>" --kind spell --limit 5
python3 ~/Projects/siso-people-graph-data/spellbooks/query_spellbook.py pantheon-lookup "<query>" --json
python3 ~/Projects/siso-people-graph-data/spellbooks/query_spellbook.py pantheon-gaps --json
node ~/Projects/siso-world-graph/bin/wg.ts locate "<query>" --sink internal-all --json
node ~/Projects/siso-ecosystem/bin/siso.ts spell gq-lookup GQ-023
tf agency <keywords> && tf tests <changed-paths> && tf pool
```

- `tf_route`, `tf_verify_findings` and `tf_slice` are MCP tools of the token-factory server, not `tf` CLI verbs.
- The `siso-library` MCP exposes `library_locate` and `people_ask`; the `siso-spells` MCP exposes `spell_query` and `spell_exec`.
- Pantheon blind spots to treat as unmeasured: R12 Law 0%, R06 Strategy 10%, R11 Biology 10%, R09 Cognition 15% [UNVERIFIED]. Tag claims there `[UNVERIFIED]`.

Routing: verification physics and compute go to corpus strata plus `tf`; UI taste goes to `siso-ui-bank`; strategy goes to the People Graph packs; multi-agent topology goes to the Pantheon and `pantheon-council`.

## 3. Output contract (all four fields, in this order)

| Field | Content |
| --- | --- |
| `DELETED` | What you removed or refused to build, and why it was dead weight. |
| `PHYSICS_FLOOR` | The measured or derived bound that limits any answer (tag `[MEASURED: cmd]` or `[DERIVED: eq]`). |
| `KILLS_IT` | The strongest counter-proof that would falsify the recommendation. |
| `DECISIVE_PROBE` | One runnable command whose result decides between the live hypotheses. |

Run the counterspell on the artifact before finalizing:

```sh
node bin/siso-bullshit-detector.ts <artifact.md>
```

Exit 1 means an unsourced multiplier, slop, a stop-word or a fake-tier proof claim: fix the artifact, then rerun.

## 4. Aftercast

A cast that reveals a dead path, a sharper law or a token saving files a scalar-proof echo for `spell-evolve` (depth 0, never blocking):

```sh
node bin/siso-spell.ts echo --spell superintelligence --kind reagent --evidence "<cmd>" --delta "<change>" --exit-code 1
```
