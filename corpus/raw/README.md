# Raw Source Custody Plane (`siso-corpus/raw/`)

**Core Invariant:** *Never let lossy distillation destroy the primary source.* Every distilled JSON atom in `strata/` is a **derived view** (`reDerivable: true`). Future frontier models must always be able to re-distill directly from the untouched raw original.

## Two-Plane Legal & Technical Boundary

| Source License Class | Where Raw Source Lives | How `siso-corpus` Links It |
|---|---|---|
| **Public Domain / CC-BY / MIT / Apache / arXiv Open / Official OSS Docs** | Directly inside `siso-corpus/raw/public-domain/<sourceId>.txt` (or GitHub Release Asset via Locator Pattern if >1 MB) | `custody-manifest.json` entry with `plane: "public-domain"`, `path`, `bytes`, `sha256`, `license`. |
| **Copyrighted Purchased Books / Private Transcripts / Paid Lectures** | Strictly in the private operator vault (`siso-bedrock-vault/raw-sources/<sourceId>.*`) or private encrypted ADR-0024 data block — **NEVER committed to public MIT git** | `custody-manifest.json` entry with `plane: "private-vault"`, `sourceId`, `expectedSha256`, `locatorHint`, `legalNote` (so private-machine frontier agents resolve the untouched raw text automatically while public clones stay completely copyright-clean!). |

## Atom Provenance Fields

Every distilled atom derived from a primary book, paper, or transcript records:
- `sourceId` — permanent key into `raw/custody-manifest.json`
- `sourceSha256` — cryptographic hash of the exact raw source bytes (or `"pending-raw-ingest"` until the owner drops the raw file into the private custody directory)
- `distilledByModel` — exact model that produced the current summary (so a stronger future model knows which atoms are worth re-distilling!)
- `distilledAt` — ISO date
- `locator` — chapter, section, or byte offset inside the raw text
