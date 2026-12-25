---
name: ui-design-bar
school: abjuration
tier: T1-ritual
description: Review a user journey for readability, interaction and visual evidence. Use during layout work or before sharing a SISO page.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# ui-design-bar

Name the reader, the next action and the result they must be able to verify. Use the project visual language and respect protected UI boundaries.

## Read the page cold

- Find the main decision before any detail.
- Heading order matches reading order.
- Labels sit with their values; spacing rhythm is consistent.
- Headings, controls, tables and navigation use semantic elements.
- Focus order stays predictable at narrow widths.

## Palette

Use approved semantic tokens for text, surface, accent and muted text, and check colors that touch each other including selected and hover states.

| Pair | Minimum |
|---|---|
| Body text on background | 7:1 |
| Muted text on its surface | 4.5:1 |
| Accent graphic or control on adjacent surface | 3:1 |

```sh
node -e "const L=h=>{const c=[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255).map(v=>v<=.03928?v/12.92:((v+.055)/1.055)**2.4);return .2126*c[0]+.7152*c[1]+.0722*c[2]};const[a,b]=['#ffffff','#1a1a1a'].map(L);console.log(((Math.max(a,b)+.05)/(Math.min(a,b)+.05)).toFixed(2))"
```

Both themes. A passing palette says nothing about contrast over a photograph. Pair every meaningful color with a label or symbol.

## Exercise the layout

- 390 px: longest label, large value, keyboard-open form.
- 1280 px: line length, alignment, room to compare.
- Zoom in, navigate without a pointer, check focus after a dialog closes.
- Loading, empty, partial, error and success states.
- Retry keeps valid input and never double-submits a write.
- Reduced motion keeps the same content and actions.

## Numbers in context

Small chart as inline SVG with a text equivalent. Label axes, units, date range and source; keep comparable values on one scale; show missing samples distinct from zero. One value alone may read better as a sentence.

## Counterspell

Falsifier: the main task fails in an inspected state or size, or a contrast pair falls below its minimum. Exit 1 on either.

## Done means

The failing action, view size and state are named and the cause fixed. The same action is repeated and a neighboring layout rechecked. Checks that stayed unseen are listed as visual gaps.
