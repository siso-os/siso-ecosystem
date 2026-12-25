---
name: pantheon-council
school: divination
tier: T2-high
description: Route a high-stakes question through the Pantheon realm map, World Graph citations and a cross-vendor adversarial council with a strict 2-of-3 file:line majority.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# pantheon-council

One model agrees with itself. This spell forces three vendors to disagree in public, and keeps only the claims that survive with a `file:line` pointer.

## 1. Locate the realm and its blind spots

```sh
python3 ~/Projects/siso-people-graph-data/spellbooks/query_spellbook.py pantheon-lookup "<question>" --json
python3 ~/Projects/siso-people-graph-data/spellbooks/query_spellbook.py pantheon-gaps --json
```

The Pantheon has 16 realms and 320 legends. `pantheon-gaps` lists thin realms (R12 Law 0%, R06 Strategy 10%, R11 Biology 10%, R09 Cognition 15% at last count) [UNVERIFIED]. A claim that rests on a thin realm is tagged `[UNVERIFIED]` and cannot be the deciding vote.

## 2. Pin the sources

```sh
node ~/Projects/siso-world-graph/bin/wg.ts locate "<question>" --sink internal-all --json
node ~/Projects/siso-world-graph/bin/wg.ts cite-check --require-pinned <draft.md>
```

The `siso-library` MCP exposes the same lookup as `library_locate`. A citation without a pinned digest fails `cite-check` and is dropped from the council brief.

## 3. Convene the council

Send the same brief, with no author hints, to three vendors: `claude`, `codex` and `gemini`. Each returns findings as `claim | file:line | severity | confidence`.

Rules:
1. **Majority is 2 of 3.** A finding stands only when at least 2 vendors report the same `file:line` and claim. A single-vendor finding is a lead, not a result.
2. **A finding without `file:line` does not count.** Prose agreement is not evidence.
3. **Verify before voting.** Run the findings through `tf_verify_findings` (MCP tool of the token-factory server); findings that fail to reproduce are removed before the tally.
4. **Same vendor as the author cannot judge its own work.** At most one vote per vendor.

## 4. Empirical gate

Opinion ends at the leaderboard. Where the question has a measurable outcome, run the SASR leaderboard and cite its row:

```sh
python3 ~/Projects/siso-people-graph-data/spellbooks/sasr_leaderboard.py --help
```

Use the installed `--help` for flags. A recommendation that conflicts with a leaderboard row needs a named reason or it is withdrawn.

## 5. Output

Return the surviving findings, the dropped leads with the reason each was dropped, and the one probe that would overturn the majority. Run `node bin/siso-bullshit-detector.ts <report.md>` on the report before sending it.

## 6. Aftercast

A council that missed a defect a later check caught is a scar for the realm map:

```sh
node bin/siso-spell.ts echo --spell pantheon-council --kind scar --evidence "<missed finding>" --delta "<routing fix>" --exit-code 1
```
