---
name: playbook-repo-map-and-stack-loop
school: divination
tier: T1-ritual
description: Locate the owner of a behavior in a new repository, verify its real entry point and decide whether the correction belongs in a shared package.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# playbook-repo-map-and-stack-loop

Start in the checkout that will receive the change. Read the applicable agent instructions, then the manifest and the nearest module map. A generated map is a set of leads: verify its commands at the current revision.

## Starting point

Read-only checks in a Git checkout:

```sh
git rev-parse --show-toplevel
git status --short --branch
git rev-parse HEAD
```

Check pending work and local edits before assigning a path. A map that names a missing tool sends you to package scripts, tracked files, sparse settings and the revision that added the reference.

## Trace one action

The SISO installer starts in `bin/siso-install.ts`; its `--check` path calls `runCheck` in `src/check.ts`. A guide loaded from disk can be structurally valid and still unreachable from the hub. In a disposable copy remove one reference and run `node bin/siso-install.ts --check --root <copy>` from the source checkout. The broken reference must fail and the original stack must pass.

## Narrowest owner

| Fault | Owner |
|---|---|
| A broken call site | Its product |
| A repeated invariant with independent consumers | The shared package, with a synthetic example |
| Client names, identifiers, private source, deploy details | Stay local |

Check the adopted package version in each downstream build before claiming a fix. Regenerate a derived map with its real generator when inputs change.

## Counterspell

Falsifier: the named owner is not on the path from the entry point to the symptom, or the broken-reference copy still passes. Exit 1 on either.

## Done means

Owning source, runtime caller, failing example, verified revision and any consumer still waiting to adopt the change.
