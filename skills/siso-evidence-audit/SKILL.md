---
name: siso-evidence-audit
description: Audit any catalog, report or ranking for evidence drift - recompute stored tiers and verdicts from their measured evidence and count contradictions, tag every claim with its four-truth level (record, custody, source-asserted, research-conclusion) and refuse silent upgrades, and verify externalised payloads by byte-exact locator and absence receipt. Use before trusting a stored label, quoting a number, or promoting a vendor claim into a decision.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-evidence-audit

Store evidence, derive verdicts. A catalog that stored tier beside score drifted to 96.6% contradiction [PRIMARY: $FLEET/corpus/strata/11-design-system-and-universal-knowledge.json#S11-K01]. The audit
reports; it never rewrites labels on its own. Code: `$FLEET/packages/think/locator.ts`. Evidence: atoms S11-K01,
S11-K02, S11-K05, S11-K06 in `$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json`.

## 1. Contradiction audit (stored label vs measured evidence)

Export one JSON object per line: `{"id","storedVerdict","evidence"}` (evidence is the measured number or null).
Write the bands the verdicts are meant to follow, e.g. `[{"verdict":"A","min":80},{"verdict":"B","min":50},{"verdict":"C","min":0}]`.

```sh
FLEET="${FLEET:-$PWD}"
node --input-type=module -e '
import { readFileSync } from "node:fs";
const [lib, items, bands] = process.argv.slice(1);
const { auditDerivedVerdicts } = await import(lib);
const rows = readFileSync(items, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const r = auditDerivedVerdicts(rows, JSON.parse(readFileSync(bands, "utf8")));
console.log(JSON.stringify({ ...r, findings: r.findings.slice(0, 20) }, null, 1));
' "$FLEET/packages/think/locator.ts" items.jsonl bands.json
```

Read the report:

| Field | Action |
|---|---|
| `contradictionRate` > 0 | list the rows; fix the writer that stores labels, then derive on read |
| `missing_evidence` | the label has nothing under it: measure it or drop the label |
| `unknown_verdict` | a label outside the bands: the vocabulary drifted |
| `scorer_collapse` / `report-only` | deriving would put almost everything in one band: build a better scorer first, keep the labels |

## 2. Four-truth header on every claim you will quote

| Level | Means | Needs |
|---|---|---|
| source-asserted | an author or vendor says it | a citation |
| custody | we hold the artefact, pinned | a hash (LocatorRef) |
| record | our own primary log or receipt shows it | a primary-log LocatorRef |
| research-conclusion | reproduced independently | a reproduction by someone other than the source, plus a hash |

`checkTruthTransition` and `assertNoSilentTruthUpgrade` refuse an upgrade without that evidence; citations never
count, however many. `auditTruthHeader` checks a whole table of claims at once.

## 3. Payload integrity (locator and absence receipts)

For each externalised payload, verify the exact range and hash; for each row with no payload, require a receipt:

```sh
FLEET="${FLEET:-$PWD}"
node --input-type=module -e '
const { verifyAbsenceReceipt } = await import(process.argv[1]);
const r = { id: "c-1", reason: "gated-404", checkedAt: "2026-12-01T00:00:00Z", method: "GET page", evidence: "HTTP 404" };
console.log(JSON.stringify(verifyAbsenceReceipt(r, new Date().toISOString().slice(0, 19) + "Z")));
' "$FLEET/packages/think/locator.ts"
```

`verifyLocatorMember` names the first failure: asset_missing, container_sha256_mismatch, short_range_read,
member_sha256_mismatch, decompression_failed, uncompressed_length_mismatch, content_sha256_mismatch.
`auditCatalogAbsence` finds silent gaps, receipts for rows we hold, and receipts for unknown rows.

## 4. Hand back

A table: check, rows checked, findings, rate, and the one writer or scorer to fix first. Attach the JSON report.

## Do not

- Auto-apply a derived label when the report says `report-only`.
- Quote a vendor number as a finding; tag it source-asserted.
- Treat an empty row as "not found"; it needs a receipt with method and evidence.
