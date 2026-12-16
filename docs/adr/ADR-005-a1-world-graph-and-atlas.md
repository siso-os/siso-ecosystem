# ADR-005 Amendment A1 · SISO World Graph, Atlas and the Sealed Relationship Vault

[PRIMARY: siso-ecosystem/docs/adr/ADR-005-two-plane-sovereign-data-atlas-and-private-crm.md]

Proposed for adoption by SISO · Platform Orchestrator. This amendment replaces the graph naming, admission and reference-direction clauses of the
sovereign data decision.

## Decision

**SISO World Graph** is the public underlying graph. It describes people in their public professional roles, companies, books, podcasts,
government and declassified records, AI models, papers and open software or datasets. Every atom requires a publicly reachable source or a
licence-cleared, verifiable locator. Use the source's public identifiers for joins. Admit only sourced public relationships. Reject personal
contact details, private messages and inferred sensitive attributes. Provide a working takedown path before publishing living-person pages.

**Atlas** is the map and reader surface of SISO World Graph. Preserve the existing `atlas.read` capability. A tenant-scoped reader opens a pinned
generation, verifies cited byte ranges before parsing and returns a `drive-offline` absence receipt when the drive is unavailable. Every edge
retains its truth level and evidence. Route proposed changes through `checkTruthTransition`. An author's allegation stays source-asserted even
when the artifact containing it has verified custody.

**Sealed Relationship Vault** holds personal relationships, introductions and private notes. Keep its store, process, keys and ID space separate.
Encrypt with age before storage and decrypt only on owner hardware. Generate opaque identifiers from a vault-held salt and source key. A vault
row may reference a public World Graph identifier. Resolve that reference only on owner hardware. Public atoms, Atlas responses, projections,
packs and receipts must never contain a vault identifier, derived value or joined result. CI receives no vault key.

**Excluded** regulated customer, staff and payroll records stay on the data owner's machines, outside every drive. Tenants read approved
snapshots locally. Only aggregate non-personal receipts may leave. External query telemetry retains just the query digest and count for at most
thirty days. Aggregate utility receipts by public node and ISO week across at least three distinct tasks. Omit query text, task text and tenant
identity.

## Enforcement

The MIT kernel holds drive metadata, reader contracts, verifiers and synthetic fixtures. Payloads live in the appropriate drive. Require a
per-source export verdict, reject blocked acquisitions and exclude share-alike derivatives from MIT bundles. Stop public admission on private
contact predicates or a missing source. Check that public references resolve within the pinned public snapshot and that a sealed drive exposes no
reachable locator. A cross-tenant locator must fail the typecheck.
