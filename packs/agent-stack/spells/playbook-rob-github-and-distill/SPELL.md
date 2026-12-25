---
name: playbook-rob-github-and-distill
school: transmutation
tier: T1-ritual
description: Evaluate a mechanism from an external project. Use when deciding whether to depend on a tool, adapt an approach or keep the current implementation.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# playbook-rob-github-and-distill

Describe one local failure, the cost of the current path and the caller that benefits. Search this project for a solution before adding one. Outside research uses a public example or a synthetic reproducer.

## Provenance

Record upstream URL, revision, relevant files and inspection date. Check license and notices for those files, bundled material included, and apply the receiving project's dependency and distribution policy. Unclear permission: leave the material out and flag the question. Unavailable source: state what could be verified independently.

```sh
git clone --depth 1 <upstream-url> "$(mktemp -d)/upstream"
git -C <upstream-dir> rev-parse HEAD
```

## Smallest adequate change

- Local implementation already passes the example: keep it.
- Maintained package with a fitting interface and release process: depend on it.
- Replacement is practical behind a boundary: run it as a separate tool.
- Permitted source only, with required notices and provenance: adapt it.

Read the implementation and its failure cases. Name the assumption that makes it work there and the first case likely to break it here.

## Verify adoption

Run old and proposed paths on the same input in a disposable checkout, with a working case and a failure the new mechanism should catch. Measure added dependencies, setup, run time and recovery after removal. Exercise the real consumer with the new path on. A hypothesis stays local until a second use case justifies sharing.

## Counterspell

Falsifier: the old path already passes the same example, or removing the dependency leaves the consumer broken. Exit 1 on either.

## Done means

Decision names the source, reuse constraints, observed result and removal cost. A rejected option states the reason to revisit it.
