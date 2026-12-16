---
name: spell-evolve
description: Review measured friction after a cast and propose a smaller revision.
disable-model-invocation: true
---

1. Append a sanitized observation with `node bin/siso.ts spell echo <id> '{"exitCode":1}'` only for a real failure.
   A trace_sha or correctionSha256 digest or measured metricDelta also counts.
2. Run `node bin/siso.ts spell steward-check <id> <proposedTokens>`.
   Claim a wake with --record-wake only when starting review. Coalesce three observations or one new scar.
3. Replay the failure. Delete weaker guidance to pay for additions. Move repeatable work into a deterministic check.
4. Compare on blinded traces against the incumbent and freehand. Tombstone failed variants.
5. Require human approval for Tier C. Never start another evolution from this review.
