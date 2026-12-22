---
name: siso-reuse-intake
description: Take before you build - look up the best open-source pick for a capability, read its LICENSE at the exact commit, assign a licence verdict (TAKE-CODE, TAKE-CODE-SEPARATE, TAKE-ART, READ-ONLY, NEVER, SKIP), pin what you take by sha256 locator, and write an absence receipt when it cannot be obtained. Use before writing any library-shaped code, adding a dependency, or copying an asset.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-reuse-intake

A licence read from a README, a badge or a search snippet is a lead, not a verdict. Only the LICENSE file at the
commit you take governs. Evidence: atoms S11-K02, S11-K03, S11-K04 and tombstones S11-T19 to S11-T21 in
`$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json`.

## 1. Look on the shelf first

```sh
FLEET="${FLEET:-$PWD}"
node -e 'const s=require(process.argv[1]).capabilityShelf;for(const p of s.picks)console.log(p.capability.padEnd(28),p.repo,p.license)' \
  "$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json"
```

The shelf ranks by real dependence, not stars, and omits owners. Resolve the full slug, then confirm it is alive:

```sh
gh search repos "<repo name>" --sort stars --limit 5 --json fullName,pushedAt,licenseInfo
```

## 2. Read the licence at the commit you will take

```sh
REPO="${REPO:?owner/name}"; SHA=$(gh api "repos/$REPO/commits/HEAD" --jq .sha)
gh api "repos/$REPO/license?ref=$SHA" --jq '.license.spdx_id + " " + .html_url'
```

`NOASSERTION` or a custom licence means open the file and read every clause before deciding.

## 3. Assign one verdict

| Verdict | Licences | Use | Duty |
|---|---|---|---|
| TAKE-CODE | MIT, BSD, Apache-2.0, Zlib, ISC, CC0, Unlicense, BSL-1.0 | copy or port | keep the header; credit in THIRD_PARTY |
| TAKE-CODE-SEPARATE | MPL-2.0, EPL-2.0 | keep-separate | their files unchanged, under their licence |
| TAKE-ART | CC0, CC-BY, CC-BY-SA, OFL-1.1 | copy | CC-BY: credit; CC-BY-SA: derived stays CC-BY-SA |
| RUN-CLI | GPL, AGPL, LGPL, ELv2, BUSL (CLI binary only) | external process | invoke standalone via `execFile` (`$FLEET/packages/kit/toolchain.ts`); never copy or link code into MIT source |
| READ-ONLY | GPL, AGPL, LGPL, none, source-available, non-commercial | read-only (source) | learn the idea; never paste code or art into MIT source |
| NEVER | commercial files, DMCA takedowns, NoAI art in AI tools | never | do not download, ship or train on it |
| SKIP | no public source, dead | none | keep the link only |

A changed verdict keeps the old one in a `conflicts` field with the date.

## 4. Pin what you take

Record source, commit, licence, verdict, use, and a LocatorRef `{ asset, offset, length, sha256 }` for the bytes you
copied. Bulk copies run on hosted CI into release assets, never on a laptop. Fetch one entry by id and check its
sha256 with `verifyRangeBytes` or `verifyLocatorMember` from `$FLEET/packages/think/locator.ts`.

## 5. When you cannot get it, write a receipt

```json
{ "id": "<entry id>", "reason": "gated-404", "checkedAt": "2026-12-10T00:00:00Z",
  "method": "GET <url> as anonymous", "evidence": "HTTP 404 behind sign-in" }
```

Reasons: gated-404, soft-404, parse-failure, no-licence, removed-upstream, security-hold, out-of-budget. Check it
with `verifyAbsenceReceipt`; a receipt older than 90 days is re-probed before anyone concludes.

## 6. Hand back

One row per candidate: capability, repo, commit, licence, verdict, use, and either a LocatorRef or a receipt.
Then build only the residual the shelf does not cover.

## Do not

- Take a verdict from a README, registry badge or search snippet.
- Paste code from a READ-ONLY repo, or copy art whose licence you did not open.
- Leave a missing entry empty; empty rows get retried blindly forever.
