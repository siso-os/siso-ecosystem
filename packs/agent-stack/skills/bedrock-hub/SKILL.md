---
name: bedrock-hub
description: Find one SISO guide for a compute, budget, research or team decision. Use the project’s own commands for routine edits.
triggers:
  - choose an execution host, model or spending plan
  - scope research, a multi-agent job or a reusable platform change
---

# Find the right guide

Start with the question that blocks progress.
For a code change with a known local check, run that check.
For a named core skill, follow its entry in `AGENTS.stack.md`.
Otherwise choose the closest row below and read just that file.

Paths start at the installed stack root. A packet is an on-demand guide.
It does not grant permission to start a machine, an agent or a subscription.

## Compute and cost

| Decision | Guide |
|---|---|
| Can a temporary Linux machine run this job safely? | `packets/infra-gcp-spot/SKILL.md` |
| Will a GPU batch fit the available notebook credits? | `packets/infra-colab-gpu/SKILL.md` |
| Which host fits the workload when a free tier ends? | `packets/infra-free-compute-atlas/SKILL.md` |
| What can this account actually spend? | `packets/infra-client-credits-and-tiers/SKILL.md` |
| Is a new model usable on this machine? | `packets/infra-local-models-radar/SKILL.md` |

## Engineering and research

| Decision | Guide |
|---|---|
| Can we reuse a mechanism from another project? | `packets/playbook-rob-github-and-distill/SKILL.md` |
| What should a long-running task prove? | `packets/playbook-god-prompting/SKILL.md` |
| Which tasks can run together and how do they resume? | `packets/playbook-fleet-velocity/SKILL.md` |
| Where does a fix belong in an unfamiliar codebase? | `packets/playbook-repo-map-and-stack-loop/SKILL.md` |
| Should a local solution become a shared product? | `packets/vision-founder-north-star/SKILL.md` |

## When two rows fit

Resolve the prerequisite first. For a new model on a paid host, establish
account eligibility and budget before benchmarking it. For a failing job,
reproduce the failure before changing the scheduling policy.

## Check the source

Run `node bin/siso-install.ts --check` from the SISO checkout to verify routes.
Use the product's own test command to verify the actual change.
If the checkout is unavailable, report that distinction and keep working
on independent parts. Never invent a path, price or successful run.

## Done means

The next action is clear, its proof is named and any unresolved dependency is explicit.
