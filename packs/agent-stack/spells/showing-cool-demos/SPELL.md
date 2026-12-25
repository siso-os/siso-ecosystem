---
name: showing-cool-demos
school: evocation
tier: T1-ritual
description: Turn verified changes into a private, branded partner brief. Use when someone needs to understand a decision or see a specific improvement.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# showing-cool-demos

Open with what the partner can do now and what stays uncertain. The result is private until sharing is authorized.

## Evidence

Work in the SISO source checkout. Read `clients/<client>/brand.json` and `showcase/design-bar.md`, confirm audience and locale, and run the brand check before using a brand.

| Kind | Useful evidence |
|---|---|
| Code | Comparable source counts, generated files separated |
| Docs | A task a reader can now finish from the instructions |
| Tests | Named cases passed, failed and unrun on a revision |
| UI | A real journey and the screen sizes actually inspected |

Keep categories apart. A source count cannot establish product quality.

## One card, one point

Use `examples/acme-v3-brief.json` as the schema example and replace its sample claims. Each card carries a baseline, result, common unit, direction of improvement and source, plus why the difference matters and uncertainty beside any estimate. The renderer wants four headline KPIs and one to twelve cards. Thin evidence gets a short written update, not padded cards. Use `unchecked` for the limits of the proof. Data is invented or approved aggregate only: no personal details, no secrets.

## Render locally

```sh
node bin/siso-install.ts --check
output=$(mktemp -d) && node bin/siso-showcase.ts examples/acme-v3-brief.json --brand acme --out "$output"
```

For a real brief supply its file, a supported brand and the required privacy list. Exit 2 is a privacy refusal: fix the input and keep the check. A clean sample render proves only that the tool works.

## Inspect the output

Open at 390 px and 1280 px in light and dark. Labels fit, numbers match the source, body text meets 7:1, focus is visible by keyboard, and no unapproved external request fires. State which views were inspected. Rendering is not inspection.

## Counterspell

Falsifier: a number on a card differs from its source, or the render exits 2 on a privacy refusal that was bypassed. Exit 1 on either.

## Done means

The private artifact, the decision it supports and the checks still open. Publishing and messaging each need their own authorization.
