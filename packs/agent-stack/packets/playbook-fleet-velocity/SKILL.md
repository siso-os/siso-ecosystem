---
name: playbook-fleet-velocity
description: Coordinate concurrent work on shared projects. Use for resuming interrupted threads, assigning disjoint changes or landing dependent branches.
disable-model-invocation: true
triggers:
  - resume long-running work after a provider or account interruption
  - divide implementation across agents without conflicting edits
  - combine independently verified changes on a shared branch
---

# Give every change one owner

Map outcomes to files, migrations, shared services and the integration branch.
Separate work only when each result can be verified independently.
Name one writer for each shared contract, release, lockfile and database sequence.

## Check existing work before starting more

Read each relevant thread's current status, last observed result, checkout,
branch and head. Inspect uncommitted edits and outstanding jobs.
A completed run can leave an unmerged branch. An interrupted run can leave
a passing commit. Check both against the intended integration target.

Confirm the requested provider, model and effort are available on the host.
Read back the settings and verify the actual run after starting it.
If a quota stops work, identify the affected account without exposing credentials.
Resume in the existing checkout when possible. Never duplicate a running write.

## Keep the slow work bounded

Measure queue time, process startup, free memory, disk and test duration.
Use quick local checks for each edit. Serialize scarce database or build slots
when extra concurrency reduces throughput. Protect other users' processes.
Measure account usage over the same time window as accepted changes.

## Integrate and hand off

1. Keep each worker's base, changed paths, proof and next action together.
2. Check overlapping dependencies as well as overlapping files.
3. Test the combined candidate against the preserved cases. Recheck a moved base.
4. Follow the repository's release procedure. Verify the resulting revision.
5. Retain unfinished changes and record the exact blocker before retiring a checkout.

## Done means

Every assignment has a verified result or a specific open dependency.
A new owner can identify what landed and continue the rest without replaying work.
