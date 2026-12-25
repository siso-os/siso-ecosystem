---
name: playbook-repo-map-and-stack-loop
description: Locate the owner of a behavior in a new repository, verify its real entry point and decide whether the correction belongs in a shared package.
disable-model-invocation: true
triggers:
  - resume a change from a map or handoff that might be stale
  - decide whether to repair a local caller or a shared dependency
---

# Find the owner and verify the route

Start in the checkout that will receive the change. Read the applicable agent
instructions, then locate the manifest and the nearest module map.
Read a generated map as a set of leads. Verify its commands at the current revision.

## Establish the starting point

Run these read-only checks in a Git checkout.

```sh
git rev-parse --show-toplevel
git status --short --branch
git rev-parse HEAD
```

Check pending work and local edits before assigning a path.
If a map mentions a missing tool, check the package scripts, tracked files,
sparse settings and the revision that introduced the reference.

## Trace one action

For example, the SISO installer starts in `bin/siso-install.ts`.
Its `--check` path calls `runCheck` in `src/check.ts`.
A guide loaded from disk can be structurally valid yet unreachable from the hub.
Test this in a disposable copy by removing one reference and running
`node bin/siso-install.ts --check --root <copy>` from the source checkout.
Confirm that the wrong reference fails and the original stack still passes.

## Pick the narrowest owner

A broken call site belongs in its product. A repeated invariant with independent
consumers may belong in the shared package. Use a synthetic example there.
Keep client names, identifiers, private source and deployment details local.
Check the adopted package version in each downstream build before claiming a fix.
Regenerate a derived map using its actual generator when its inputs change.

## Done means

The next maintainer knows the owning source, runtime caller, failing example,
verified revision and any consumer still waiting to adopt the change.
