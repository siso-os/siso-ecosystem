# siso-ui-bank

[![CI](https://github.com/siso-os/siso-ui-bank/actions/workflows/ci.yml/badge.svg)](https://github.com/siso-os/siso-ui-bank/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)


**Describe a business screen in a few lines and get a finished one, in the look you pick.** Tables, ledgers, approvals,
records, figures and forms, as a preview page and as typed React.

![One ledger screen in four looks: dark violet, light violet, warm cream and black with green](docs/assets/looks.webp)

That is one description, four times. Only one line changed:

```json
{ "look": "stripe" }
```

There are 133 looks to pick from, in the style of well-known products. [See them all on UI Hub](https://ui.sisolabs.space/looks),
then use the last part of a look's address as its id.

<!-- siso-bigger:start siso-ui-bank. Written by bigger.py from bigger.json in SISO's platform repo. Edit it there, not here. -->
## The bigger picture

<a href="https://www.sisolabs.space/ecosystem/zoom/#siso-ui-bank"><picture><source media="(max-width: 600px)" srcset="https://www.sisolabs.space/ecosystem/zoom/siso-ui-bank-phone.svg"><img src="https://www.sisolabs.space/ecosystem/zoom/siso-ui-bank.svg" width="820" alt="A slow zoom out from UI Bank, to the part of SISO it belongs to, to all seven parts, to every kind of business."></picture></a>

Agents are going to run a lot of the world's businesses. They'll need software that's right, tools they can trust, and somewhere to look things up. We build those parts, in the open where we can, and each one makes the others better. The aim: any business says how it works, and gets a system of its own.

| | UI Bank |
|---|---|
| **Where it fits** | One of two tools in UI Hub, which makes the screens good. |
| **Today** | Describe a business screen in a few lines and get a finished one, in any of 133 looks. |
| **At 100 times the size** | Every kind of screen a business needs can be made this way, tested before anybody sees it. |
| **The impossible job** | You say what you need to see, and it's there, in your own look. |

The last two rows are where we're heading, not what it does yet. [See how all the parts fit together](https://www.sisolabs.space/ecosystem/).
<!-- siso-bigger:end -->

## Try it

```
git clone https://github.com/siso-os/siso-ui-bank && cd siso-ui-bank
npm run build:examples        # needs Node 22.18 or newer, and nothing else
open .out/examples/agency-ops/index.html
```

The pages answer: filter the ledger, open a patron, fill in a form, turn a request down, pick a figure to see its chart. Nothing leaves your machine.
Change `examples/agency-ops/brand.json` to another look and run it again.

## What you write

| File | What it says | Size |
|---|---|---|
| `edg.json` | The things your business keeps, their fields, and who may do what | once per app |
| `brand.json` | The look: one from UI Hub, or your own colours and fonts. And the shell: where the menu is | one line |
| `screens/*.spec.json` | Which kind of screen, which columns, which buttons | 20 to 35 lines each |

You get one preview page per screen (390 to 1440 wide) and one React 19 component per screen, with reads through
`use()` and writes through a typed `send`.

<!-- siso-systems:start ui-bank. Written by systems.py from systems.json in SISO's platform repo. Edit it there, not here. -->
## Where this fits

SISO builds business software, with agents doing the work. **UI Bank answers one question for all of it: how do I get a working business screen from a short description?**
[The map of our systems](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/SYSTEMS.md) shows the others.

**Ask it:** Start with the `examples/` folder, or run `node bin/siso-ui-bank-mcp.ts` to let an agent ask.

| Next to it | What UI Bank gives or gets | Today |
|---|---|---|
| [UI Hub](https://ui.sisolabs.space) | Gets: the look and the rules for a compiled screen | joined |
| [UI Hub](https://ui.sisolabs.space) | Gives: whole working apps, to try a look on | joined |
| [Bedrock](https://github.com/siso-os/siso-ecosystem) | Gets: the data model a screen is compiled from | half built |

Learned something here that belongs in another system? Put it there too: [where a lesson goes](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/AGENT-KIT.md#where-a-lesson-goes).
<!-- siso-systems:end -->

## Packages (use `index.ts` or the pure `*.api.ts` entry points)

| Package | What it does |
| --- | --- |
| `contract` | Money as `bigint` minor units, typed fields and cell parsing, `entity:action` capabilities, canonical JSON + FNV-1a Idempotency-Keys, ISO dates, text safety. |
| `dna` | Brand DNA physics: seeds + typography + scale + density + radius + border + elevation + motion → tokens. WCAG 2.1 contrast is computed for every text, UI-boundary and focus-ring pair; any miss throws `ContrastViolationError`. `emitCss(dna)` is byte-stable. |
| `organs` | Six organs, each a pure state machine (`*.core.ts`) plus a static HTML renderer. |
| `compiler` | `parseEdg` (Bedrock EDG v2) → `validateScreen` (fail closed, all issues at once) → `compileScreenToHtml` / `compileScreenToReact`. Every React module's line 1 is a SHA-256 seal over the rest. |
| `genome` | Model-free App Genome verifier: shape, real compile, `modules.json` (`twin` \| `live`), the 85/15 escape-hatch ceiling, `genome.lock` integrity. |
| `mcp` | Agent surface (4 tools). Its catalog is generated from the organ registry, so it cannot drift; answers fit 180 tokens; specs are validated by the real compiler. |
| `gate` | Anti-rewrite gate, 31 rules UIB-01..31, with signed escape hatches and an 11/11 planted-defect `--self-test`. A valid compiler seal marks a module as organ output; one edited byte breaks it. |
| `crucible` | Pure half of the real-Chrome crucible: in-page probe, AX-tree reading, judgement, sealed receipt, plus the UICrit-style layout probes (`uicrit.core.ts`) and first-viewport saliency proxy (`saliency.core.ts`). The CDP driver lives in `bin/`. |
| `shared` | Canonical JSON, SHA-256/HMAC seals, compiled-module seals, the GapReceipt schema. |

## The EDG: Bedrock EDG v2, one schema for every repo

`edg.json` is the exact graph Bedrock's `parseGraph` accepts (`siso-ecosystem/packages/edg/spec.ts`): top-level keys
`edg, name, schema, tenant, tiers, entities, idempotency, audit, cursorPagination, pageSize`; each entity has
`path, table, primaryKey, fields, scopes, rules`; each field is a DSL string (`"bigint minor_money required min=0"`).
The UI reads it as follows:

- `uuid` → id or `ref`, `text` → string, `int`/`bigint` → int, `bigint minor_money` → `money_minor`, `bool`, `enum`, `timestamptz` → date.
- Money takes its currency from a `currency` text field's `default=<ISO>` (on the entity, else anywhere in the graph).
- `secret` fields never reach a screen. `float` is refused (`float-money` on money-like names). `idempotency` must be `true`.
- Capabilities are `entity:action` for every action an `allow` rule grants; screens and actions must name one.
- Labels come from snake_case names (`hours_budget` → "Hours budget"); `_bp` / `_minutes` ints get those units.

## Looks

`brand.json` takes one of three things:

| You write | You get |
|---|---|
| `{ "look": "linear.app" }` | One of UI Hub's 133 looks: its grounds, lines, corners, type and button colour |
| `{ "preset": "warm-atelier" }` | One of the four below, made here |
| A full brand | Your own seven colours, fonts, density and corners. `node bin/ui-dna-extract.ts samples.json` drafts one |

## Shells

A shell is where the menu is. Add one word to any of the three above; without it you get a sidebar.

![The same kind of app in six shells: sidebar, inset, rail, top bar, tabs and dock](docs/assets/shells.webp)

| You write | You get |
|---|---|
| `{ "look": "stripe", "shell": "sidebar" }` | The menu down the left |
| `"inset"` | The same menu on the ground, with the page as a sheet beside it |
| `"rail"` | Icons with their names under them; a bar at the foot on a phone |
| `"topbar"` | One bar across the top and the page in the middle |
| `"tabs"` | The app's name, with the screens as tabs under it |
| `"dock"` | The menu floats at the foot, where a thumb is |

Try any of them on a real app under [Industries on UI Hub](https://ui.sisolabs.space/industries).

## How a look is checked

Every look is checked before it is used: words on every ground at 4.5 to 1 or better, and APCA 75 for words on buttons and
chips. A colour that misses is moved only as far as it must go, by brightness, so it stays the same colour. `node bin/ui-hub-looks.ts`
brings the list up to date. The looks come from [awesome-design-md](https://github.com/VoltAgent/awesome-design-md) (MIT, see
[NOTICE](NOTICE)): the style only, no logos and no brand fonts.

### The four made here

| Preset | Polarity | Density | Radius | Border | Elevation | Motion | Type |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `obsidian-studio` | dark | balanced | soft | hairline | deep | smooth | serif display, wide caps labels |
| `warm-atelier` | light | airy | soft | solid | soft | smooth | bookish serif |
| `clinical-grid` | light | compact | sharp | solid | flat | snappy | tight sans, 13px base |
| `signal-commerce` | light | balanced | pill | none | deep | snappy | heavy grotesk, golden scale |

## The six organs

`record-table`, `ledger-money-view`, `entity-detail-drawer`, `approval-queue`, `kpi-telemetry-strip`, `form-wizard`.

Each is laid out after the part [UI Hub](https://ui.sisolabs.space) picks for that job, and its file names the part
([NOTICE](NOTICE) has the credits). When the hub picks a better one, the organ is where to change it.
See `packages/organs/registry.core.ts` for each organ's purpose and binding rules.

## What the compiler refuses

- Money as a float: `kind: "float"` (or `number`, `decimal`, ...) on a money-like field, money-like names typed as `string`, fractional floors, float values in data.
- Undeclared fields, entities, organs or capabilities; unknown keys anywhere in a spec or EDG; any non-v2 EDG.
- Write actions without an explicit create/update/delete capability or without `idempotent: true`; role names (`admin`, `owner`, ...) used as permissions.
- Markup, `javascript:`, inline handlers, entities or control characters in labels, titles, enum values and slot notes.

Escape hatch: `escapeSlots` (header / aside / footer) reserve named regions for hand-written components; the
HTML shows a labelled placeholder and the React adapter takes a typed `slots` prop.

## Examples

```
npm run build:examples      # .out/examples/{agency-ops,atelier-os,clinic-portal}/
```

- `agency-ops` (`linear.app`): record-table, ledger-money-view, approval-queue, kpi-telemetry-strip.
- `atelier-os` (`claude`): record-table, entity-detail-drawer, form-wizard.
- `clinic-portal` (`stripe`): form-wizard, approval-queue, kpi-telemetry-strip.

## App Genome ("The Demo IS Genome v0")

An app is its genome: `edg.json` (EDG v2) + `brand.json` + `screens/*.spec.json` + `modules.json` (+ `data.json`, the
digital twin), sealed by `genome.lock`. In `"mode": "twin"` every screen is served from `data.json` at zero cost;
`"live"` swaps each module to its `source` path. A screen may claim `bank-screen` only while its escape-slot LOC
is `<= 15%` of the hand-written LOC it replaces; above that it is classified `hybrid`.

```
npm run genome                                  # check every examples/* genome
node bin/genome.ts lock examples/agency-ops     # re-lock after an intentional edit
```

## Agents, gate and crucible

```
npm run mcp                                     # stdio MCP: ui_bank_query, ui_bank_validate_spec, ui_bank_log_gap, ui_bank_stats
node bin/siso-ui-bank-mcp.ts --query "payout ledger" --fields id,amount,status,posted_on
npm run gate -- src                             # exit 1 on any UIB finding
npm run crucible:examples                       # real Chrome, 18 pages x 390x844 + 768x1024 + 1440x900 x light + dark
node bin/run-crucible.ts --verify .out/crucible-showcase/crucible-receipt.json [--require-hmac]
```

MCP client config: `{"command": "node", "args": ["<repo>/bin/siso-ui-bank-mcp.ts"], "env": {"SISO_UI_BANK_ROOT": "<repo>"}}`.
Gaps are appended as sealed receipts to `<root>/.siso/ui-bank-gaps.jsonl` (`SISO_UI_BANK_SEAL_KEY` for HMAC);
`ui_bank_stats` counts them per blocking organ. Promotion decisions belong to Bedrock `evolve`.

`crucible:examples` first runs control pages (planted defects must fail on every axis, a clean page must pass),
then compiles the 10 example screens plus record-table + ledger under all four DNAs and opens every page in a fresh
Chrome context at each of the three viewports in light and dark. It checks console/page errors, horizontal overflow, controls clipped by the
viewport or an overflow ancestor or hidden in a visually-hidden container, missing accessible names (Chrome's AX
tree), WCAG text contrast and real Tab traversal. PNGs and `crucible-receipt.json` land in `.out/crucible-showcase/`. Without
`SISO_CRUCIBLE_KEY` the seal is plain SHA-256: it catches edits but anyone can reseal, so it is not proof of origin.
With the key it is HMAC-SHA256. `--verify` exits 1 on a bad seal or a missing key, and `--require-hmac` (verify or
run) refuses an unkeyed seal. A failure is fixed in organ, DNA or compiler source.

## Design DNA v2 and Crucible v2

The compiler mixes colours in [OKLCH](https://www.w3.org/TR/css-color-4/#ok-lab), verifies WCAG AA before and after tuning,
and records signed [APCA Lc](https://github.com/Myndex/apca-w3) in `apcaChecks`. The inner radius subtracts card padding
and stops at zero. CSS includes tabular numerals, balanced headings, reduced motion and dark-mode font smoothing.

The gate checks raw colours (UIB-08, with UIB-05 retained for legacy styles and utilities), blanket transitions,
hover weight changes, font stacks, clipboard and selection blocking, decorative gradients, missing escape-slot states,
inline nested radii (UIB-09 through UIB-15), UIB-16 (zero-scale entrances, arbitrary pixel brackets such as `w-[37px]`,
and money or KPI figures without `tabular-nums` or `ui-num`), and UIB-17..20 (raw `linear`/`ease` UI transitions
outside DNA easing tokens, hover-only visibility without a keyboard focus companion, arbitrary `z-index >= 999` magic
numbers, and purple/indigo-to-pink linear gradients outside DNA files), and UIB-21..23 (see Visual checks below). Use `EscapeSlot` or `data-escape-slot` with
empty, loading and error markers.

Chrome fails a run above eight structural left edges clustered within 2px, below absolute Lc 75 for normal text or
60 for large text, or on proportional numeric cells and filler copy. A 64×64 grid estimates occupied space from
text and control rectangles. Ink outside `8–55%` and quadrant imbalance above 3.5 penalise tournament scores.
Pass each `tortureFixtures(rawEdg)` result directly as the fourth argument to `compileScreenToHtml` for populated,
empty, loading, error and overflow previews. The generated rows contain bigint minor units.

### Extract a brand and run a tournament

```sh
mkdir -p .out
node bin/ui-dna-extract.ts samples.json > .out/brand.json
node bin/ui-tournament.ts examples/agency-ops examples/agency-ops/screens/engagements.spec.json
```

Supply an array or `{"samples":[...]}`. Use flat computed styles or a `style` or `computedStyle` object.
Include opaque #rrggbb or rgb() paints, pixel sizes and optional painted area. The extractor ignores translucent
layers and emits a verified brand on stdout. The pure `extractDna` API also returns the measured ladder and compiled DNA.

```json
[
  {"tag":"body","backgroundColor":"#ffffff","color":"#142030","fontSize":"16px","area":900000},
  {"tag":"section","backgroundColor":"#f1f4f8","area":120000},
  {"tag":"h2","fontSize":"20px","fontWeight":"600"},
  {"tag":"button","height":40,"borderRadius":"8px","backgroundColor":"rgb(40, 80, 210)","transitionDuration":"120ms"}
]
```

The tournament reads the app's existing brand, EDG and optional data. It compiles 50 combinations of polarity,
density, radius, elevation and type ratio. Opposite polarity uses the corresponding dark or light preset seeds.
Every Chrome viewport and theme must pass. A [MAP-Elites](https://arxiv.org/abs/1504.04909) archive takes the best score
per polarity, density and radius combination before filling remaining places. Timings never affect rank.

Open `.out/tournament/<screen>/round-1.html` for one anonymous preview at a time. `bracket.json` maps A and B to
candidate IDs in each pair. Append each round's four winning IDs in match order to a JSON array of arrays.
Rerun with that file as argument three for the next Swiss round, up to three rounds. The final standings use
seed order to break ties. Keep the inputs and Chrome environment fixed during replay.

Human review is the default. An optional fourth argument validates a `siso-judge-calibrate` pairs file with
`judgeModel`, `promptHash` and `pairs` of `{id?, humanPass, judgePass, judgeRun2Pass?}` boolean labels.
The local gate requires at least 73 pairs and exact Cohen’s kappa ≥ 0.90. Undefined kappa fails. No model runs,
and the local check makes no claim about additional Bedrock acceptance criteria. The Cold-Living 73-pair deck in
`test/calibration-deck.test.ts` is synthetic (`humanPass === judgePass` by construction). It proves the validator
accepts and rejects correctly. It does not calibrate a judge. A real human-labelled deck is pending. See [the spell](spells/ui-sorcery/SPELL.md).

## Verify

```
npm run verify              # laws + strict typecheck + every non-Chrome test (TZ=UTC node --test)
```

## Visual checks (clean-room, deterministic, zero runtime deps)

Inspired by UICrit, UEyes/MASSVIS, MMLottie and EC-DarkPattern. Only plain geometry and published thresholds ship; no
dataset text, labels or weights (several are CC-BY-NC-SA), so the pack stays commercially clean.

| Check | Where | Bites on |
| --- | --- | --- |
| `UIC-01` | `crucible/uicrit.core.ts` | targets under 36px, or siblings under 6px apart |
| `UIC-02` | same | primary no stronger than its secondary (same fill and under `1.25x` area, or a quieter fill) |
| `UIC-03` | same | a left edge or centre line drifting off a dominant 3+ item rail |
| `UIC-04` | same | text over 90 characters per line (Bringhurst), or over 12 unbroken lines |
| saliency | `crucible/saliency.core.ts` | hero heading or first primary CTA below the fold or outside the top-quartile 64x64 attention region (area, APCA delta, size, isolation, top-left bias) |
| `UIB-21` | `gate/craft.core.ts` | decline/cancel styled faint (APCA Lc under 45, opacity 0.5 or less, 10px or smaller) beside a prominent confirm |
| `UIB-22` | same | interactive transitions over 650ms, instant (0ms) or stepped easing on controls (raw `linear`/`ease` stays UIB-17) |
| `UIB-23` | same | transitions, keyframes or `animate` props driving width, height, top, left, margin, padding |
| `UIB-24` | same | placeholder Latin, cliché AI-slop SaaS copy or decorative emoji spam in UI markup |
| `UIB-25` | same | decorative zero-offset neon glow shadows (`box-shadow: 0 0 >=12px`) or colored Tailwind glow shadow utilities |
| `UIB-26` | same | fixed `height: 100vh` / `h-screen` viewport traps or HTML documents missing a viewport meta tag |
| `UIB-27` | same | positive `tabindex` (`> 0`) disrupting natural keyboard focus order |

`UIB-21..27` are gate rules (`npm run gate`). In Chrome, `bin/run-crucible.ts` runs the in-page collector at every
viewport and records the UIC and saliency findings in the receipt as advisory `uicrit~` / `saliency~` counts; they do not
change pass or fail. `test/chrome/uicrit.chrome.spec.ts` proves they bite on `test-support/uicrit-slop.html` and stay silent on
the clean control. The compact density (30px controls) and table-row primary buttons in the shipped examples are known
advisory findings.

<!-- siso-os:ask -->
---

Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-ui-bank)
<!-- /siso-os:ask -->
