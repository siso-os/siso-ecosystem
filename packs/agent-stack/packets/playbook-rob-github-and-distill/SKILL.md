---
name: playbook-rob-github-and-distill
description: Evaluate a mechanism from an external project. Use when deciding whether to depend on a tool, adapt an approach or keep the current implementation.
disable-model-invocation: true
triggers:
  - examine a public project for a solution to a specific engineering problem
  - weigh a dependency against an existing local mechanism
---

# Test the mechanism in context

Describe one local failure, the cost of the current path and the caller that
would benefit. Search the existing project for a solution before adding one.
Use a public example or a synthetic reproducer for outside research.

## Establish provenance

Record the upstream URL, revision, relevant files and date inspected.
Check the license and notices for those files, including bundled material.
Apply the receiving project's dependency and distribution policy.
If permission is unclear, leave the material out and flag the open question.
If a source is unavailable, state what could be verified independently.

## Choose the smallest adequate change

- Keep the local implementation if the example already passes.
- Depend on a maintained package when its interface and release process fit.
- Run a separate tool when the boundary makes replacement practical.
- Adapt permitted source only with the required notices and provenance.

Read the implementation and its failure cases. Identify the assumption that
makes it work there and the first case likely to break it here.

## Verify adoption

Run the old and proposed paths on the same input using a disposable checkout.
Include a working case and a failure the new mechanism should catch.
Measure additional dependencies, setup, run time and recovery after removal.
Exercise the actual consumer with the new path enabled.
Keep a hypothesis local until a second use case justifies sharing it.

## Done means

The decision names the source, applicable reuse constraints, observed result
and cost of removal. A rejected option includes the reason to revisit it.
