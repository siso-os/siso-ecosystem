---
name: chaos-and-cantrip
school: transmutation
tier: T2-high
description: Compile a recurring deterministic workflow into a zero-token cantrip by proving it under seeded chaos first, then promoting it from the Familiar trace ledger.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# chaos-and-cantrip

A workflow that an agent repeats with the same tool sequence and the same exit codes is deterministic work. Pay model tokens once to learn it, then compile it to an ES module that costs nothing to run.

## 1. Record every step (reversible or not)

Each workflow step writes one trace row. Side effects are declared, never inferred.

```sh
siso-familiar trace <repo> --run <run-id> --step <name> --tool <tool> --side-effect <none|reversible|irreversible> --exit <n> --duration-ms <n>
```

## 2. Find cantrip candidates

```sh
siso-familiar cantrips <repo> --min-runs 3 --json
```

A signature is a candidate when it appears in at least 3 runs with identical step order, tools and exit codes. A signature that contains an `irreversible` step is listed but never auto-compiled; a human or meta-gate promotes it.

## 3. Prove it under seeded chaos before compiling

Use the chaos harness from siso-ecosystem#53: `runChaosSweep` drives the workflow with a seeded 64-bit `Xoshiro256` generator over a virtual network (`VNet`) that injects delay, drop, reorder and partition faults. A failing seed is reduced with `shrinkTrace` to the shortest trace that still fails.

Rules for the sweep:
- Every failure reports its seed. A failure without a replayable seed is a harness bug, not a finding.
- Pass means N seeds with zero invariant violations; state N and the invariant list in the receipt.
- The sweep runs against a scratch copy or the kernel membrane (`oracle-membrane`), never the live repo.

## 4. Compile

```sh
node bin/siso-trace-to-cantrip.ts --help
```

Read the flags from `--help` on the installed version before compiling. The output is a plain ES module with no dependencies, placed under the repo's cantrip directory, with its seed list and trace digest next to it.

## 5. Gate the promotion

A compiled cantrip replaces the model-run workflow only when all of these hold:

1. The cantrip reproduces the recorded exit codes on the original trace (replay equals recording).
2. The chaos sweep passes with the seed list stored beside the module.
3. `node bin/siso-bullshit-detector.ts <receipt.md>` exits 0 on the receipt that claims the saving.
4. Token cost of the cantrip is zero by construction; report the model tokens of the last 3 model-run cycles as `[MEASURED: <ledger path>]`, not as an estimate.

## 6. Aftercast

A cantrip that diverges from its recording in production is a scar:

```sh
node bin/siso-spell.ts echo --spell chaos-and-cantrip --kind scar --evidence "<replay diff>" --delta "<fix>" --exit-code 1
```
