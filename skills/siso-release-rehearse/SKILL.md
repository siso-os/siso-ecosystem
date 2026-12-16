---
name: siso-release-rehearse
description: Rehearse a release before it moves production - apply pending forward migrations to a restored production-shaped backup, boot the OLD image on the migrated database (the real rollback), check per-site killswitches and dual-API drain, then write a 1-page runbook and pick 1 north-star outcome metric. Use before any release that carries migrations, or any big-batch release.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-release-rehearse

A rollback that was never run is a hope. Forward-only migrations mean the rollback is the OLD image on the
NEW schema; that is what gets rehearsed.

## Walls

- Rehearse on a throwaway box (sandbox or DEV) from an off-box backup. Never on the production host while
  it is frozen; a freeze means read-only looks only.
- The rehearsal database sits on an internal network with no egress. Decrypted copies live on tmpfs and are
  deleted on exit.
- Nothing in this skill sends a message or moves production. The release itself is the owner's order.

## 1. Restore and inventory

```sh
OLD_SHA=<sha running in production>; NEW_SHA=<release candidate sha>
git diff --name-only "$OLD_SHA" "$NEW_SHA" -- ${MIGRATION_DIRS:?pathspecs of the migration folders} | sort > pending.list
wc -l < pending.list                                    # the number of one-way doors in this release
bash "${RESTORE_SCRIPT:?the product's restore-full script}" /dev/shm/<identity> <run-id> "$OLD_SHA"   # on a throwaway box
```

## 2. Rehearse forward, then back

| Step | Pass condition |
|---|---|
| Apply each pending migration at production timeouts, timed | every one completes; none holds `ACCESS EXCLUSIVE` past the timeout; time recorded per file |
| Lint the pending SQL (`squawk` if installed) | no blocking-lock or non-`CONCURRENTLY` index findings left unexplained |
| Boot NEW image on migrated DB, run its smoke | `/healthz` db true; smoke green |
| Boot OLD image on the same migrated DB, run OLD smoke | green: this is the rollback |
| Run the first scheduled jobs (prune, settle) on the migrated DB, timed | finish inside their window |
| Time the flip NEW to OLD | under the rollback budget (target `<45 s`; record the real number) |

A migration that breaks the OLD image is a one-way door with no rollback: split it (add first, drop in a
later release) or get the owner's explicit order.

## 3. Per-site killswitch and drain

- Every site the release touches has a killswitch; flip each off and on in the rehearsal and confirm the
  controller stops pushing to it without restarting the others.
- Dual-API drain: with OLD and NEW API both up behind the proxy, in-flight requests on OLD finish; new
  ones go to NEW; no request errors during the swap. Release between shows, never during one.

## 4. One-page runbook (`RUNBOOK.md`, <= 60 lines)

1. Preconditions (each a command that exits 0).
2. The release command and the expected output line.
3. The walk: one test creator walks the real path; what "pass" looks like.
4. The rollback command, its rehearsed time, and the trigger to use it.
5. Killswitch commands per site.
6. Who watches the first show, and for how long.

## 5. One north-star metric

Pick one production outcome, not a system metric: for a streaming box, "minutes on air per scheduled show
minute" for the first 3 shows. Write the query that reads it and its threshold for rollback.

## Output

`rehearsal.json`: pending migrations with times, OLD-on-NEW smoke result, job times, flip time, killswitch
results; plus `RUNBOOK.md` and the metric query. GO only if every row passed:

```sh
node -e 'const r=require("./rehearsal.json");const bad=r.steps.filter(s=>!s.pass);console.log(bad.length?"NO-GO":"GO",bad.map(s=>s.name));process.exit(bad.length?1:0)'
```
