---
name: pr-preflight
school: cantrip
tier: T0-cantrip
description: Single-call zero-token PR preflight checking git diff, ahead/behind counts, secret leaks and markdown bullshit rules.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# pr-preflight

Deterministic T0-cantrip that gates a branch before opening a pull request by scanning all changed files for secret paths, credential leaks, and markdown hype/slop violations at 0 tokens.

## Cast

```sh
node src/forge/buttons/pr-preflight.ts --repo . --base origin/main --json
node src/forge/buttons/pr-preflight.ts --repo . --dry-run --json
node src/forge/buttons/pr-preflight.ts --self-test
```

## Contract

- Exit 0: zero leak findings and zero markdown bullshit findings (`readyForPr: true`).
- Exit 1: one or more leaks or bullshit findings detected (`readyForPr: false`).
- Exit 75: invalid repo or missing base ref emits a `siso.deopt-packet/1` JSON packet.

## Counterspell

Run `node src/forge/buttons/pr-preflight.ts --self-test` to confirm clean diffs pass exit 0 and planted secrets plus slop fail exit 1.
