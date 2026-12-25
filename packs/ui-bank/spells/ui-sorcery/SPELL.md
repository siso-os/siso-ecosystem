---
name: ui-sorcery
school: transmutation
tier: T1-ritual
description: Compile accessible Design DNA and screen variants, then compare the survivors one at a time.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# UI Sorcery

Use Node 22.18 or later and local Chrome. Keep generated files under `.out/`.
Use only synthetic data and numeric style samples with generic font names.
Keep every runtime dependency out of the pack.

1. Choose an app directory and one screen spec. Validate the EDG and brand through the compiler.
2. For a new palette, run `node bin/ui-dna-extract.ts samples.json > .out/brand.json`.
   Inspect the measured ladder with `extractDna`. Check WCAG and signed APCA before adopting it.
3. Use DNA tokens for colour, motion, z-layers, numeric text and nested radii. Run `npm run gate -- <path>`.
   Checks cover UIB-01..30 including raw linear/ease transitions (UIB-17), hover-only visibility without
   keyboard focus (UIB-18), z-index magic numbers >= 999 (UIB-19), and purple/indigo-to-pink gradients (UIB-20).
   Fix the source of each finding. A scoped exception needs a signed gap and an explanation.
   UIB-21 catches a faint decline beside a bold confirm, UIB-22 motion under 1ms, over 650ms or stepped,
   UIB-23 animated width, height, top or left, UIB-24 placeholder/buzzword/emoji slop copy,
   UIB-25 neon glow shadows, UIB-26 fixed 100vh or missing viewport meta, UIB-27 positive tabindex,
   UIB-28 missing img alt or unlabelled icon-only button, UIB-29 raw HTML XSS sinks,
   and UIB-30 `target="_blank"` missing `rel="noopener"` (`--schema`, `--self-test`, `--dry-run` supported).
4. Generate `tortureFixtures(rawEdg)`. Pass each fixture to `compileScreenToHtml` as its options.
   Inspect populated, empty, loading, error and long-text previews.
5. Run `npm run verify`, `npm run build:examples`, `npm run genome` and `npm run crucible:examples`.
   The planted controls must fail and the clean controls must pass. Keep the Chrome receipt.
   Read its advisory `uicrit~` (UIC-01..04: targets, hierarchy, rails, text walls) and `saliency~`
   (hero heading and primary CTA in the top-quartile first-viewport attention) counts.
6. Run `node bin/ui-tournament.ts APP SCREEN.spec.json`. Check all 50 variants at both viewports.
   Stop if fewer than eight pass. Inspect proof before changing a brand or organ.
7. Open the round HTML and evaluate one anonymous preview at a time.
   Record four winners in bracket order per round. Supply the accumulated JSON as argument three.
   Repeat through round three. Keep decisions human unless calibration passes for the pinned judge.
8. For a judge, supply Bedrock pairs as argument four. Require at least 73 human labels and
   exact Cohen’s kappa of at least 0.90. Never substitute synthetic labels for human evidence.

```sh
node bin/ui-dna-extract.ts samples.json > .out/brand.json
node bin/siso-ui-gate.ts path/to/app
npm run verify && npm run build:examples && npm run genome
node bin/run-crucible.ts
node bin/ui-tournament.ts APP SCREEN.spec.json
```

Report the selected candidate, measurements and any missing evidence. Never edit sealed output.
