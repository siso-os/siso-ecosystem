---
name: repo-xray
school: cantrip
tier: T0-cantrip
description: Single-call zero-token repo orientation returning git branch, dirty counts, recent commits, scripts and AGENTS.md stats.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# repo-xray

Deterministic T0-cantrip that replaces multi-turn `git status`, `git log`, `ls`, and `package.json` shell probes with one strict JSON receipt at 0 tokens.

## Cast

```sh
node src/forge/buttons/repo-xray.ts --repo . --json
node src/forge/buttons/repo-xray.ts --repo . --dry-run --json
node src/forge/buttons/repo-xray.ts --self-test
```

## Contract

- Exit 0: valid git repository scanned cleanly with strict JSON stdout.
- Exit 1: domain failure.
- Exit 75: out-of-distribution input or non-git path emits a `siso.deopt-packet/1` JSON packet for escalation.

## Counterspell

Run `node src/forge/buttons/repo-xray.ts --self-test` to verify both a clean fixture repository and an exit-75 planted non-git directory.
