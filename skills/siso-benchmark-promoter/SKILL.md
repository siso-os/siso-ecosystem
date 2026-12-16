---
name: siso-benchmark-promoter
description: Compare a Radar candidate with the current implementation on matched cases, record evidence and review adoption. Use for GitHub trials and tool benchmarks.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-benchmark-promoter

## Replay a behavior change

```sh
FLEET="${FLEET:-$PWD}"
BENCH="$FLEET/packages/radar/bin/siso-radar-bench.ts"
node "$BENCH" --queue
node "$BENCH" --trial "${ID:-rewrite-parity}"
```

Use one reviewed Node test per candidate. See `packages/radar/test/oxlint-tsgolint.test.ts` for an installed
tool and `packages/radar/test/rewrite-parity.test.ts` for a clean-room pattern. Use identical inputs and an
independent expected outcome. Assert each tool actually ran and the control answer stayed correct.
Emit one diagnostic from the test with observed integer counts.

```ts
t.diagnostic('radar ' + JSON.stringify({ cases, controls, baseline, misses, falsePositives }));
```

Count baseline errors and candidate misses on the same planted cases. Count candidate false positives on clean
controls. Any miss or false positive rejects. A tie or a pilot stays on Radar. An integrated change needs
a strict improvement. Use integrated scope only after checking the actual consumer and its original success condition.

```sh
node "$BENCH" --trial "${ID:?candidate id}" --record
```

Recording writes the evidence in `benchmarks.json` and links the candidate to its receipt with grade `MEASURED`.
Review the verdict before changing status. Keep the change scoped to the tested behavior.
Use `REJECT` for a failed idea with the reason and reopening condition. Investigate a broken test as invalid data.

## Compare speed separately

Use trusted local commands and the same workload on the target machine. Set an output pattern that proves both
arms did the work. For detectors add `--planted-cmd` and `--planted-expect` for a specific assertion on exit 1.

```sh
node "$BENCH" --candidate "$ID" --baseline-cmd "$BASELINE" --candidate-cmd "$CANDIDATE" \
  --expect "$WORK_PATTERN" --no-write --runs 5 > scratch/bench.json
```

The runs alternate execution order. Each must be clean. The slowest candidate must beat the fastest baseline
and the median ratio must reach the bar in `floors.json`. Caller-supplied token and kill-rate numbers are
exploratory. Timing runs are stored under `runs` unless `--no-write` is set. Adoption reads only `receipts`.

## Track 1: 0-to-1 OSS capability spike (fast-track)

For a new capability or external OSS CLI with no adopted incumbent (`node "$BENCH" --spike-queue`), run a live loopback/fixture spike proving safety walls and real output (or planted-fault catch), record a `spike-<id>` receipt (`provenance: "spike/1"`, `verdict: "SPIKE-PASS"`), and promote straight to `ADOPT`. Reserve the 5-run interleaved bench below for replacing an already-adopted incumbent or justifying spend.

## Review the decision

1. Read the original falsifier, scope, license/PROCESS fence and rollback cost.
2. Any affirmative measured receipt (`SPIKE-PASS` on Track 1, or `PROMOTE`/`ADOPT` on Track 2) supports `ADOPT`. One active consumer with clean rollback is enough to ship.
3. Replay the checks after changing the target, test or intent. Submit the implementation, test and evidence together.
   Follow siso-bedrock-owner for release boundaries.

```sh
node "$BENCH" --check
node --test packages/radar/test/radar.test.ts
node "$FLEET/evals/verify-skills.ts" "$FLEET"
```
