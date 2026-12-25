---
name: showing-cool-demos
description: Turn verified changes into a private, branded partner brief. Use when someone needs to understand a decision or see a specific improvement.
triggers:
  - prepare a partner update from engineering results
  - render a before and after brief for a phone and desktop
---

# Show the decision first

Open with what the partner can do now and what remains uncertain.
Keep the result private unless sharing has been authorized.

## Prepare the evidence

Use the SISO source checkout. Read `clients/<client>/brand.json` and
`showcase/design-bar.md`. Confirm the intended audience and locale.
Run `node bin/siso-install.ts --check` before using a brand.

| Kind | Useful evidence |
|---|---|
| Code | Comparable source counts with generated files separated |
| Docs | A task a reader can now complete from the instructions |
| Tests | Named cases passed, failed and unrun on a specific revision |
| UI | A real journey and the screen sizes actually inspected |

Keep categories separate. A source count alone cannot establish product quality.

## One card, one point

Use `examples/acme-v3-brief.json` as a schema example. Replace sample claims.
Give each card a baseline, result, common unit, direction of improvement and source.
Explain why the difference matters. Show uncertainty alongside any estimate.
The renderer expects four headline KPIs and one to twelve cards.
If evidence is insufficient, give a short written update instead of filling gaps.
Use `unchecked` for the limits of the proof.
Use only invented or approved aggregate data. Exclude personal details and secrets.

## Render locally

From the source root, this smoke check renders the sample into a fresh folder.

```sh
output=$(mktemp -d) && node bin/siso-showcase.ts examples/acme-v3-brief.json --brand acme --out "$output"
```

For your brief, supply the correct file, supported brand and required privacy list.
Exit 2 indicates a privacy refusal. Fix the input and keep the check intact.
A successful sample render proves only the tool works.

## Inspect the output

Check the page at 390 px and 1280 px, in light and dark themes.
Verify that labels fit, numbers match the source and text meets the 7:1 body target.
Check keyboard focus and confirm that no unapproved external requests occur.
State which views were inspected. Rendering alone does not count as inspection.

## Done means

Deliver the private artifact, the decision it supports and the remaining checks.
Publication and sending a message each require their own authorization.
