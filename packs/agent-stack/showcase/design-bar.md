# Design bar (harvested from impeccable, 364 lines to this)

The test: shown this page and told "AI made it", would they believe it at once? Then it fails.
`[check]` = enforced by `node --test` (brand.ts or design-bar.test.ts); move a rule to `[check]` once a machine can decide it.

## Before the first pixel
- Name the reader, when and where they read it. Theme follows that context, never a default. [check: brand.theme]
- Three concrete tone words; "modern", "elegant", "clean", "sleek" are dead. [check]
- One point per card. If a card makes two points, it is two cards.

## Type
- Two families: a display face and a body face, never one family for everything. [check]
- No reflex fonts (Inter, Roboto, Arial, Open Sans, DM Sans, Space Grotesk, Fraunces, Playfair, IBM Plex, Instrument). [check]
- A real scale: five steps, ratio 1.333, not eight sizes `1.1x` apart. Headings fluid with clamp().
- Body at most 65ch. All-caps only for short labels. Numbers tabular.

## Color
- No pure #000 or #fff; tint neutrals toward the brand hue. [check]
- One accent, about `10%` of the visual weight. Accents work because they are rare.
- Contrast: text 7:1, muted 4.5:1, accent 3:1 on its background, both themes. [check]
- No cyan-on-dark, no purple-to-blue gradients, no neon glow on dark.
- No gray text on a colored fill; use a shade of that fill.

## Layout
- Left-aligned, asymmetric; do not center everything.
- Vary spacing for rhythm on a 4px scale; use gap, not margins, between siblings.
- No cards inside cards. No identical icon+heading+text card grids.
- No hero-metric template (huge number, small label, gradient). A big number here always sits beside its baseline.

## Absolute bans [check]
- Side-stripe borders: border-left or border-right wider than 1px on any card, callout or alert.
- Gradient text: background-clip: text with any gradient.
- Glassmorphism: backdrop-filter blur used as decoration.
- Emoji as icons.

## Charts
- Same axis, same unit, baseline first; a comparison with no baseline is refused. [check]
- Every chart has a unit, a source line, and its values printed. No sparkline as decoration. [check]
- State the change in words (`98% lower`), and say what is an estimate.

## Motion and states
- One staged entrance; transform and opacity only; ease-out, never bounce. Honor reduced motion. [check]
- Empty, loading and error states are designed, not left as "nothing here".

## Honesty
- Every claim has a source line. A "Not checked" list is required. [check]
- Demo or drill data only. No real person, earnings or customer record. [check: leak scan]
