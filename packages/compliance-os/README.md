# compliance-os: data residency, erasure, consent, schema-vs-PII inventory, WCAG 2.2 AA accessibility and breach notice gates

Six deterministic CLI gates covering personal-data governance, WCAG 2.2 AA static accessibility, and statutory breach notification SLAs.
They run in milliseconds, need no network, model or account, and give the same answer every time. They find engineering gaps. They are
not legal advice.

```
node bin/siso.ts compliance repo ../my-app               # every check on a real checkout
node bin/siso.ts compliance sovereignty --config residency.json --dir src
node bin/siso.ts compliance erasure --config erasure.json --dir .
node bin/siso.ts compliance consent --config consent.json --dir src
node bin/siso.ts compliance schema-pii --config pii-inventory.json --dir db
node bin/siso.ts compliance a11y --dir src [--config a11y.json]
node bin/siso.ts compliance breach --config incident.json [--now 2026-01-18T12:00:00Z]
```

Exit 0 is clean, 1 has findings, 2 is bad usage. `--json` prints `siso.compliance/1`. Each finding has a rule, a place, what is
wrong and how to fix it. A config with a typo, or one that would check nothing, is itself a finding.

In code:
`import { auditSovereignty, checkErasure, auditConsent, auditSchemaPiiInventory, auditAccessibility, contrastRatio, evaluateBreachNotice } from '../compliance-os/index.ts'`.

## repo

Reads the files git knows in a checkout, tests and build output left out, and runs the five checks that read code. Policies live in the repo
itself: `.siso/compliance/<check>.json`, in the formats below. Without one, `a11y` still runs, and `schema-pii` lists every personal column
as undeclared, which is the list to write the first inventory from. The others say `NOT CHECKED` and which file they need; nothing is called
clean that was not read. `--json` prints `siso.compliance-repo/1` with every finding. The text shows five of each rule.

## sovereignty

```json
{
  "profile": "gdpr", "homeRegions": ["eu-west"], "localHosts": ["*.lan.example"],
  "resources": [{ "name": "payroll_runs", "kind": "table", "tags": ["payroll"] }, { "name": "customers", "kind": "table", "tags": ["pii"] }],
  "destinations": [{ "host": "mail.example", "kind": "processor", "region": "eu-west" }],
  "flows": [{ "from": "customers", "to": "https://mail.example/send" }]
}
```

| profile | stays on local hosts | other personal data may leave |
| --- | --- | --- |
| `gdpr` | sovereign, payroll, staff | to a declared processor in a home region, or elsewhere with `adequacy`, `standard-clauses` or `binding-rules` |
| `pdpl` | sovereign, payroll, staff | the same, with `transfer-assessment` or `regulator-approval` |
| `national` | sovereign, pii, payroll, staff | never |

Analytics hosts and undeclared hosts are always refused. Loopback is local; any other host, a private address included, is
local only once you list it. With `--dir`, a file that names a marked table or endpoint may not reach a refused host, and an
address put together at run time is refused because it cannot be read.

## erasure

Each store says how one person's data leaves it: `delete`, `tombstone` (which must clear every personal field) or
`crypto-shred` (a key per person, kept in another store, and out of long-lived backups). A log or backup may expire instead, inside
`deadlineDays`. With `--dir`, a table in your SQL that looks personal and is not declared is a finding, and each handler,
named as `path#function`, must exist and touch its own store. `proveErasure` checks one finished run by its row counts.

## consent

Name the functions that send (`sinks`), the ones that read consent now (`liveChecks`, or `assertions` when they throw) and the ones
that put work off (`deferrals`). Each send needs a live check in the same function that really stops it. It catches a check made when
the work was queued, a saved flag, an answer nobody uses, a missing `await`, a sleep after the check, and one check for a whole loop.
`verifyConsentTrace` replays a real run in time order.

## schema-pii

Extracts PII-bearing columns from SQL DDL, Drizzle, Prisma and TypeScript schema definitions and verifies every column against a
`siso.pii-inventory/1` manifest and versioned residency rulepacks (`VN-LAW-91-2025`, `VN-DECREE-13-2023`, `EU-GDPR`, `UK-GDPR`).

## a11y

Deterministic WCAG 2.2 AA static HTML/JSX/TSX/CSS auditor (`siso.a11y-gate/1`) with exact WCAG relative-luminance `contrastRatio`:

- `<img>` missing `alt`, whitespace-only `alt`, or decorative marker mismatches (`role="presentation"` / `aria-hidden="true"`).
- `<button>` and `<a>` with icon-only or empty content and no `aria-label`, `aria-labelledby`, `title`, or visible text.
- `<input>`, `<select>`, and `<textarea>` missing `<label htmlFor/for>`, wrapping `<label>`, `aria-label`, or `aria-labelledby`.
- Clickable `<div onClick>` / `<span onClick>` missing an interactive `role`, focusable `tabIndex`, or keyboard handler.
- CSS and inline `outline: none` / `outline: 0` without a `:focus-visible` visible replacement.
- HTML documents missing `<html lang="...">` or `<main>` landmark, and skipped heading levels (`h1 -> h3`).
- Hex/RGB color pairs (in CSS, inline styles, or `colorPairs` config) failing WCAG AA contrast (`< 4.5:1` normal, `< 3.0:1` large/UI).

## breach

Deterministic regulatory breach notification SLA and completeness gate (`siso.breach-notice/1`) encoding public statutory clocks:

| regime | statute | deadline |
| --- | --- | --- |
| `EU-GDPR` | GDPR Art. 33 / Art. 34 | 72h |
| `UK-GDPR` | UK GDPR Art. 33 / Art. 34 | 72h |
| `VN-LAW-91-2025` | Vietnam Law 91/2025/QH15 (PDPL) | 72h |
| `VN-DECREE-13-2023` | Vietnam Decree 13/2023/ND-CP Art. 23 | 72h |
| `US-HIPAA` | HIPAA Breach Notification Rule | 60d (1440h) |
| `PCI-DSS` | PCI-DSS v4.0 Incident Response | 24h |

Fails closed when `detectedAtIso -> notifiedAtIso` (or `--now` / `nowIso` when unnotified) breaches any declared statutory clock,
when high-risk / special-category / unencrypted-PII breaches omit data-subject notice, when mandatory dossier fields (incident ID,
data categories, subject count, DPO contact, containment steps, cryptographic/audit timeline) are missing, or when an encryption
exemption is claimed without verified key-non-compromise proof.

## What it cannot see

The source checks read one file at a time. Marked data handed to another file, a send behind a renamed function, dynamic DOM
attributes computed at run time, or computed cascade colors across external stylesheets are not followed. Passing means no known gap
was found, not that none exists.

## Test

`TZ=UTC node --test packages/compliance-os/*.test.ts` runs all clean and planted-fault suites.
