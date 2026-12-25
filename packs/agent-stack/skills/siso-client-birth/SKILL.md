---
name: siso-client-birth
description: Bring up a new client project in isolation and document what actually passed, from its brand profile through a working database transaction.
triggers:
  - start a new client project or adapt an existing domain template
  - verify that a project can be handed to its next maintainer
---

# First working client flow

Define one useful action, the expected persisted result and a denied case.
Use the client's approved environment, anonymous roles and drill data.
The target is a verified handoff. A time estimate is a planning input.

## Phase 1 — Establish ownership

Identify the repository, deployment boundary and owner of each data source.
Keep customer, staff and payroll records on the owner's authorized machines.
Choose a generic slug. Use the approved brand profile and validate both themes.
For profiles in the SISO checkout, run `node bin/siso-install.ts --check`.
A brand check says nothing about the application database.

## Phase 2 — Confirm the starting point

Pin the chosen bedrock version and the client revision.
Read the initializer's usage and the generated project's own verification command.
Run that check before adding the domain flow. Keep its output as a baseline.
If tooling is missing, report the missing prerequisite and continue independent work.

## Phase 3 — Exercise one action

Use one wire contract. Test both the authorized and unauthorized caller.
Connect the real entry point to the storage adapter in an isolated environment.
Verify the response and independently read the resulting state.
On refusal, verify that the stored state did not change.

## Phase 4 — Rehearse failure and recovery

Use disposable Postgres 16 when that is the target engine.
Apply migrations in order. Preserve historical files.
Use one writer per table and test capability grants through the actual role.
Verify integer minor units for money and idempotency on retry.
Interrupt a write and repeat the request. Confirm exactly one intended result.
Restore a disposable backup and compare the observable invariants.
Run the project's full verification on the named candidate revision.

## Phase 5 — Make the handoff reproducible

Use the project's receipt format. If it uses `birth-receipt.json`, include
the anonymous client slug, UTC date, revision, actual tier and dependency count.
For each required gate record the command, exit status and evidence location.
Distinguish failed, skipped and unrun. Include leak scan results and exclusions.
Never manufacture an omission to fill a field or declare T3 with a missing gate.

Keep the receipt private until the project's sharing checks pass.
A test environment gives no authority to publish or deploy.

## Done means

A fresh maintainer can reproduce the working action, denied case and recovery
from the reported revision and see every remaining barrier to release.
