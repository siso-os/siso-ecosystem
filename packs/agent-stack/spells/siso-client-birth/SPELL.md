---
name: siso-client-birth
school: conjuration
tier: T3-mythic
description: Bring up a new client project in isolation and document what actually passed, from its brand profile through a working database transaction.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# siso-client-birth

Define one useful action, its persisted result and a denied case. Use the client approved environment, anonymous roles and drill data. The target is a verified handoff; a time estimate is a planning input only.

## 1. Ownership

Identify the repository, deployment boundary and owner of each data source. Customer, staff and payroll records stay on the owner's authorized machines. Pick a generic slug, use the approved brand profile and validate both themes.

```sh
node bin/siso-install.ts --check
```

A brand check says nothing about the application database.

## 2. Starting point

Pin the bedrock version and the client revision. Read the initializer usage and the generated project's own verify command, run it before adding the domain flow and keep the output as baseline. Missing tooling: report the prerequisite and continue independent work.

## 3. One action

One wire contract, tested as an authorized and an unauthorized caller. Connect the real entry point to the storage adapter in isolation. Check the response, then read the state independently. On refusal, confirm stored state did not change.

## 4. Failure and recovery

- Disposable Postgres 16 when that is the target engine; migrations in order, history preserved.
- One writer per table; capability grants tested through the actual role.
- Money as integer minor units; retries idempotent.
- Interrupt a write and repeat the request: exactly one intended result.
- Restore a disposable backup and compare observable invariants.
- Run the project's full verification on the named candidate revision.

## 5. Reproducible handoff

Use the project receipt format. With `birth-receipt.json` record anonymous client slug, UTC date, revision, actual tier and dependency count. Per required gate: command, exit status and evidence location. Failed, skipped and unrun stay distinct. Include leak scan results and exclusions. Never invent an omission to fill a field and never declare T3 with a gate missing.

Keep the receipt private until sharing checks pass. A test environment grants no authority to publish or deploy.

## Counterspell

Falsifier: the maintainer cannot reproduce the action, the denied case or recovery from the stated revision, or the receipt claims a tier with a missing gate. Exit 1 on either.

## Done means

A fresh maintainer reproduces the action, the denial and recovery from the reported revision and sees every remaining release barrier.
