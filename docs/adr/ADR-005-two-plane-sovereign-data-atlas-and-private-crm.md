# ADR-005: Two-Plane Sovereign Data, SISO Atlas and the Private CRM
Status: Accepted | Date: 2026-12-10

## Context
The MIT kernel must stay small, publishable and free of PII. Private agency and client agents need terabytes of people
graph data, books, UI-bank and client-house data. One stray byte in the kernel can taint its licence, leak personal data or
cross a tenant boundary set by personal-data law, and git history makes that leak permanent.

## Decision
- Plane 1 (the MIT kernel, git <= 10 MiB) holds only: code, branded types, `LocatorRef`/`MemberRef`/`AbsenceReceipt`/
  `TruthLevel` (`packages/think/locator.ts`), reader interfaces, verifiers, synthetic fixtures, benchmarks, and the UI DNA
  compiler. It holds zero payloads, zero item rows, zero PII and zero client names.
- `corpus/drives/drives.json` is <= 256 KiB and holds drive-level metadata only. Every drive's `plane` is one of
  `public | private | sealed | excluded`.
- Plane 2 (data drives, client houses) holds payloads. They are addressed only as `{asset, offset, length, sha256}` and
  verified BEFORE parsing (`verifyRangeBytes` / `verifyLocatorMember`). Reads stop at the first failure and name it.
  A missing payload yields an `AbsenceReceipt` and never a silent empty result.
- Imports go one way. Plane 2 consumes Plane 1 through a pinned kit lock. Plane 1 never imports, fetches or fixtures
  Plane-2 bytes.
- Reads are gated by capability, never by role name. `DriveReader<T extends TenantId>` is minted per (tenant, drive,
  plane). `LocatorRef<T>` is branded by tenant, so a tenant-A ref passed to a tenant-B reader does not compile.
- An agent context carries exactly 1 `TenantId`. Cross-tenant joins happen only in the agency plane, over aggregate,
  non-personal receipts (hashes and counts).
- Two graphs, never one. They share no store, no id space, no key and no process.
  - **SISO Atlas** (public, renamed from `siso-people-graph`): the universal world-knowledge graph of public entities:
    people in their public roles, companies, books, podcasts, public and declassified documents, AI models, papers and
    OSS repos. Open metadata and licence-cleared facts only; every edge carries a `TruthLevel` plus a public source and
    moves up only through `checkTruthTransition`. It may be published, mirrored and indexed.
  - **Private CRM** (client and personal relationships): strictly isolated on private, owner-controlled hardware.
    `sealed` at rest (age-encrypted, decrypted only on owner hardware; no key in any CI env). Entities use opaque ids
    `sha256(salt‖sourceKey)` and the salt lives in the sealed plane. Nothing in it is ever joined into, exported to,
    or fixtured from Atlas; only aggregate, non-personal receipts (hashes and counts) may leave the machine.
- Regulated client personal data is `excluded`. It never enters any drive. Client agents run on client-owned machines,
  and only aggregate receipts leave.
- UI bank and books: an item ships only with a licence verdict (`per-asset-verdict-ladder` or `public-domain`). Payloads
  and thumbnails are release assets addressed by locator.
- Plane 2 to Plane 1 promotion happens only as a synthetic fixture or rule that passes `oss-check` and carries a reviewer
  receipt.

## Enforcement
- Atlas and the CRM are different drives in `corpus/drives/drives.json` (`public` vs `sealed`); a CRM drive with a
  `repo` or `locator` reachable from Plane 1 is red. [new (planned): `drives.test.ts` not built yet]
- `npm run oss-check` with `SISO_OSS_DENY_FILE` (private terms kept outside the repo): any hit is red. [exists]
- `corpus/drives/drives.test.ts`: <= 256 KiB; no array longer than 1 000 entries; `plane` is in the enum; an `excluded`
  drive has no `repo` and no `locator`. [new (planned): not built yet]
- `packages/think/locator.test.ts`: a flipped byte gives `member_sha256_mismatch`, a short body gives `short_range_read`,
  and a stale receipt gives `stale_receipt`. [exists; extend]
- `packages/think/fixtures/cross-tenant.illegal.ts`: passing `LocatorRef<'a'>` to `DriveReader<'b'>` must fail tsc. [new (planned): not built yet]
- `layers.json` and the `slice-layout` gate: no `packages/*` import of any drive client; ast-grep rule
  `no-raw-drive-read` bans `fetch`/`readFile` on drive assets outside the reader adapter. [new rule (planned): not built yet]
- Bench row `kernel-git-size`: `git count-objects -v` size-pack <= 10 MiB. `siso-bench --check` exits 1. [new (planned): not built yet]

## Deletion / Sunset Trigger
- RFC 9530 `Repr-Digest` range responses are universal on asset hosts: delete the custom range-hash wrapper and keep
  `LocatorRef`.
- The host offers attested per-tenant encryption with audited key custody: delete the hand-rolled `age` sealed-plane
  tooling.
- The forge blocks a push that exceeds a size cap natively: delete the `kernel-git-size` bench row.
