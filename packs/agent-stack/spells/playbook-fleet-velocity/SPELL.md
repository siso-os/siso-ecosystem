---
name: playbook-fleet-velocity
school: conjuration
tier: T2-high
description: Coordinate concurrent work on shared projects. Use for resuming interrupted threads, assigning disjoint changes or landing dependent branches.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# playbook-fleet-velocity

Map outcomes to files, migrations, shared services and the integration branch. Split work only where each result verifies independently. One writer per shared contract, release, lockfile and database sequence.

## Check existing work first

Read each relevant thread's status, last observed result, checkout, branch and head. Inspect uncommitted edits and outstanding jobs. A completed run can leave an unmerged branch and an interrupted run can leave a passing commit; compare both with the integration target.

```sh
git worktree list
git status --short --branch
git log --oneline -5 origin/main..HEAD
```

Confirm the requested provider, model and effort exist on the host, read the settings back and verify the actual run after starting it. When a quota stops work, identify the affected account without exposing credentials. Resume in the existing checkout when possible. Never duplicate a running write.

## Bound the slow work

Measure queue time, process startup, free memory, disk and test duration. Quick local checks per edit. Serialize scarce database or build slots when extra concurrency lowers throughput, and protect other users' processes. Measure account usage over the same window as accepted changes.

## Integrate and hand off

1. Keep each worker's base, changed paths, proof and next action together.
2. Check overlapping dependencies, not only overlapping files.
3. Test the combined candidate against preserved cases and recheck a moved base.
4. Follow the repository's release procedure and verify the resulting revision.
5. Keep unfinished changes and record the exact blocker before retiring a checkout.

## Counterspell

Falsifier: two workers hold the same file or contract, or a retired checkout still carries unmerged commits. Exit 1 on either.

## Done means

Every assignment has a verified result or a named open dependency, and a new owner can see what landed and continue without replaying work.
