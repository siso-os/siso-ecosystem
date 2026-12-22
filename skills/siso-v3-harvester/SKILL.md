---
name: siso-v3-harvester
description: Run a clean-room harvest rebuild - freeze the old system's executable oracles (live DB schema, money ledger and laws, locked UI anchors, real-night bug recordings), build the new version against them, and shadow-diff old vs new responses before any cutover. Never a blind rewrite. Use when rebuilding a module or a whole system from an existing one.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-v3-harvester

The old system's knowledge lives in its data, its tests, its locked anchors and its scars, not in its prose.
Harvest those as executable checks first. The new build passes all of them or it does not ship.

## Hard walls

- LIVE is read-only. Harvest from a backup restored into a throwaway Postgres, or from DEV. Never from LIVE.
- The new build is wire-compatible with the existing database: no data fork, no ETL.
- Real creator ids never enter fixtures; use drill creators.
- A module is rebuilt only after its oracle pack is green on the old code (an oracle the old code fails is a bug report).

## 1. Freeze the oracle pack (read-only on the old tree)

```sh
OLD="${OLD:?set OLD to the old system checkout}"; PACK="oracles/$(date +%Y%m%d)"; mkdir -p "$PACK"
git -C "$OLD" rev-parse HEAD > "$PACK/source-sha"
git -C "$OLD" ls-files ${MIGRATION_GLOBS:?pathspecs of the old tree's migration folders} | sort > "$PACK/migrations.list"
cp "$OLD/${ANCHORS:?path of the UI anchor list in the old tree}" "$PACK/ui-anchors.list"
cp "$OLD/bugs.json" "$PACK/bugs.json"
sha256sum "$PACK"/* > "$PACK/SHA256SUMS"
```

| Oracle | Source | Executable form |
|---|---|---|
| Database contract | restored backup (schema only) | `pg_dump --schema-only` of the restored copy; diff must be empty against v3's migrations applied fresh |
| Money | differential ledger reads + `fast-check` money laws | same laws imported by v3 tests, 10k seeds, on real PG16 |
| UI anchors | the anchor list (`id file:line anchor`) | every anchor present in v3's built UI; ARIA snapshot equal |
| Streaming scars | `bugs.json` + recordings with `live-show`/`rehearsal` provenance | one regression test per bug id, tagged `// Bug #<id>:` |
| Pure core | the pure planner core and its simulated fault matrix | carried forward as is, not rewritten |

## 2. Prove the pack on the old code

```sh
node --test "$PACK"/*.test.ts ; echo "exit=$?"     # must be 0 against the old tree
```

Then prove each oracle can fail: plant one bug per oracle in a scratch copy and confirm RED
(`packages/truth/bin/siso-ach-mutate.ts`). An oracle that cannot fail is removed from the pack, not counted.
To find those without writing a single bug, let `packages/truth/bin/siso-take-out.ts --repo . --pairs '**'` empty each file
that has its own test: `blind` means the test stays green with the code gone. `--features` does the same for a feature list.

## 3. Rebuild one module at a time

Order: contract, then the API, then the runtime, then UI. Each module lands only when its slice of the
oracle pack is green on v3 on real tiers (`pg16`, `browser`, `recording`). Count lines before and after; a
rebuild that is not smaller needs a reason.

## 4. Shadow-diff old vs new

Replay the same recorded requests against old twice (`a`, `b`: the noise baseline) and new once (`c`). Record them into
one trace, `{ "exchanges": [ { route, a, b, c } ] }`, each response `{ status, body }`. Then run the shipped 3-way diff:

```sh
node "$FLEET/bin/siso-shadow-diff.ts" "$PACK/trace.json" --json > shadow.json ; echo "exit=$?"   # 0 equivalent, 1 a finding
node -e 'const r=require("./shadow.json");console.log(r.findings.length,"findings,",r.masked.length,"noise paths masked")'
```

`shadow-diff.ts` is per-system and is written in step 1 when the pack is frozen. Every diff is triaged: v2 bug (keep v3, add test),
v3 bug (fix v3), or intended (written down with the person who asked). Zero untriaged diffs before cutover.

## 5. Cutover gate

Hand to `siso-release-rehearse`. Cutover only after [DERIVED: these are the cutover thresholds, not measurements]: oracle pack 100% on v3, 0 untriaged shadow diffs,
rehearsed migration and OLD-image rollback, and the owner lifting any freeze.

## Do not

- Rewrite from the docs or from memory. If it is not in the pack, it is not a requirement yet; ask.
- Port dead code to keep parity: unwired features and unused adapters are deleted, with the list in the PR.
