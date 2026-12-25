---
name: ui-design-bar
description: Review a user journey for readability, interaction and visual evidence. Use during layout work or before sharing a SISO page.
triggers:
  - review a layout on a small phone and desktop
  - diagnose a misleading chart, inaccessible state or unclear primary action
---

# Review a page through its main task

Name the reader, the next action and the result they should be able to verify.
Use the project's established visual language. Observe protected UI boundaries.

## Read the page without guidance

- Find the main decision before reading secondary details.
- Check that heading order matches the reading order.
- Group labels with their values. Preserve a consistent spacing rhythm.
- Use semantic elements for headings, controls, tables and navigation.
- Keep the focus order predictable at narrow widths.

## Check the actual palette

Use the approved semantic tokens for text, surface, accent and muted text.
Check the colors that touch each other, including selected and hovered states.
These are SISO's contrast targets for its branded pages.

| Pair | Minimum |
|---|---|
| Body text and background | 7:1 |
| Muted text and its surface | 4.5:1 |
| Accent graphics or controls and the adjacent surface | 3:1 |

Check both themes. A passing palette cannot prove contrast over a photograph.
Use a label or symbol alongside color for every meaningful state.

## Exercise the layout

- At 390 px, try the longest label, a large value and a keyboard-open form.
- At 1280 px, check line length, alignment and room for comparisons.
- Zoom in. Navigate without a pointer. Verify focus after dialogs close.
- Try loading, empty, partial, error and successful results.
- On a retry, preserve valid input and avoid submitting the same write twice.
- With reduced motion enabled, preserve the same content and actions.

## Show numbers in context

Use inline SVG for a small chart. Include a readable text equivalent.
Label axes, units, date range and source. Keep comparable values on one scale.
Make missing samples visible and distinguish them from zero.
If the reader only needs one value, a sentence may be clearer.

## Record the result

Name the failing action, view size and state. Fix the underlying constraint.
Repeat the same action and check a neighboring layout for regressions.
When viewing is unavailable, identify which checks remain visual.

## Done means

The main task can be completed across the inspected states and sizes.
The result names actual observations, remaining gaps and any protected areas.
