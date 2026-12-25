---
name: bedrock-hub
school: divination
tier: T1-ritual
description: Find one SISO guide for a compute, budget, research or team decision. Use the project commands for routine edits.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# bedrock-hub

Router. Start from the question that blocks progress, read one row, open one file. A guide grants no permission to start a machine, an agent or a subscription.

## Rules

- A code change with a known local check: run that check, skip the hub.
- A named core skill: follow its entry in `AGENTS.stack.md`.
- Otherwise take the closest row and read only that spell.

## Compute and cost

| Decision | Spell |
|---|---|
| Can a temporary Linux machine run this job safely | `infra-gcp-spot` |
| Does a GPU batch fit the notebook credits | `infra-colab-gpu` |
| Which host fits when a free tier ends | `infra-free-compute-atlas` |
| What can this account actually spend | `infra-client-credits-and-tiers` |
| Is a new model usable on this machine | `infra-local-models-radar` |

## Engineering and research

| Decision | Spell |
|---|---|
| Reuse a mechanism from another project | `playbook-rob-github-and-distill` |
| What a long task must prove | `playbook-god-prompting` |
| Which tasks run together and how they resume | `playbook-fleet-velocity` |
| Where a fix belongs in an unfamiliar repo | `playbook-repo-map-and-stack-loop` |
| Should a local fix become a shared product | `vision-founder-north-star` |

## When two rows fit

Resolve the prerequisite first. New model on a paid host: settle eligibility and budget before benchmarking. Failing job: reproduce the failure before changing the scheduling policy.

## Verify the route

```sh
node bin/siso-install.ts --check
node bin/siso-spell.ts grimoires
```

If the checkout is unavailable, say so and continue independent parts. Never invent a path, price or successful run.

## Counterspell

Falsifier: a row points at a spell that does not exist, or a decision has two rows with no stated tie-break. Exit 1 on either.

## Done means

The next action is clear, its proof is named and each unresolved dependency is explicit.
