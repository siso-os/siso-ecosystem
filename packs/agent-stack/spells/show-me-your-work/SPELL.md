---
name: show-me-your-work
school: divination
tier: T1-ritual
description: Keep an append-only TSV decision trail for long autonomous runs, audit each row against the transcript, and get a cross-model review before handoff.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# show-me-your-work

For long-running or unattended work, maintain one canonical append-only TSV decision log so any reviewer can verify what happened, why, and what evidence proves each step.

## 1. Append-only TSV schema

Store locally at `decisions.tsv` (or `.audit/<slug>.tsv` for concurrent lanes; commit only when reviewers need the trail in git). Columns are single-line tab-separated values:

| Column | Requirement |
| --- | --- |
| `ts` | UTC ISO-8601 timestamp |
| `phase` | Workstream name (`start` reserved exclusively for handoff/resumption boundary rows) |
| `decision` | Plain-spoken one-line action or fork chosen |
| `why` | Concrete reason without jargon |
| `evidence` | Resolvable pointer only: commit SHA, PR URL, `file:line`, artifact or screenshot path |
| `result` | Predicate outcome (`tests green`, `reverted`, `INCONCLUSIVE`, `open`) |

Log forks, completed units with verification, pivots/reverts, and blockers (one row per loop iteration); skip trivial steps. Sanitize tabs/newlines and prefix cells starting with `=`, `+`, `-`, or `@` with a single quote to prevent spreadsheet formula injection. Never edit or delete prior rows; append a superseding row when correcting a mistake.

```sh
printf 'ts\tphase\tdecision\twhy\tevidence\tresult\n' > decisions.tsv
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "verify" "ran unit suite" "confirm baseline" "npm-test.log" "tests green" >> decisions.tsv
column -s $'\t' -t decisions.tsv
```

## 2. Pre-handoff audit and cross-model review

1. **Transcript audit:** walk this run's rows against the actual execution transcript. Verify every row maps to a real action, every evidence pointer resolves, and every pivotal fork or revert is logged; append corrective rows for any mismatch without rewriting history.
2. **Cross-model review:** spawn a read-only reviewer on a different model family to inspect the TSV and transcript for weak evidence, unverified claims, or scope creep.
3. **Attention block:** end the final reply with an `Attention` section starting with `reviewed by <model>` followed by specific row flags (or `No flags`).
