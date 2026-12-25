---
name: oracle-membrane
school: abjuration
tier: T1-ritual
description: Fence the oracles (tests, gates, policy) from the agent under test with a read-only kernel membrane, then prove every gate bites with planted-defect negative controls.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# oracle-membrane

An agent that can edit its own oracle can pass any test. Freeze the oracle, run the agent against it, and show that each gate fails when a known defect is planted.

## 1. Freeze

Snapshot the frozen oracle files, then check that a change set did not touch them. The kernel sandbox runs commands under `bwrap --ro-bind`, so a write into a frozen path fails with `EROFS` at the kernel, not in a prompt.

```sh
siso-familiar snapshot <repo> --out <snapshot.json>
siso-familiar exec <repo> --snapshot <snapshot.json> --scratch <dir> --json -- <cmd...>
siso-familiar guard-check <repo> --snapshot <snapshot.json> --changed <rel> --author <vendor> --judge <vendor> --json
```

`exec` refuses to start without `bwrap` unless `--allow-host-fallback` is passed, and the fallback is recorded in the output. Treat a host-fallback run as unfenced.

## 2. Check the scar vaccines

Each recurring failure is stored as a vaccine that replays the failure against the gate:

```sh
siso-familiar vaccine-check <vaccine.json> --json
```

A vaccine that no longer fails the broken input means the gate went soft; that is a scar.

## 3. Run the physics and craft gates

- Bedrock `ci-physics` for build and test timing walls.
- `node bin/siso-bullshit-detector.ts <artifact.md>` for unsourced multipliers, slop, stop-words and fake-tier proof.
- `siso-ui-gate` from siso-ui-bank for UI work: rules `UIB-01` to `UIB-15`.

```sh
node ~/Projects/siso-ui-bank/bin/siso-ui-gate.ts
```

## 4. Negative controls (a gate is trusted only after it fails on purpose)

For each gate in the change, plant one defect it must catch, run it, and record the exit code:

| Gate | Planted defect | Expected |
| --- | --- | --- |
| bullshit-detector | a bare multiplier in an artifact with no `[MEASURED: ...]` tag | exit 1 |
| guard-check | a changed path inside the frozen set | exit 1 |
| ui-gate | one `UIB` violation in a fixture screen | exit 1 |
| vaccine-check | the original broken input | still fails |

A gate that passes its planted defect is broken. Fix the gate before trusting any green from it. Planted defects live in scratch copies, never in the repo under test.

## 5. Promotion

Changes to the membrane itself (frozen set, policy, vaccines) use `promotionPolicy: human-or-meta-gate`: no auto-merge on green, because the membrane cannot vouch for its own edit.

## 6. Aftercast

```sh
node bin/siso-spell.ts echo --spell oracle-membrane --kind scar --evidence "<gate that passed a planted defect>" --delta "<gate fix>" --exit-code 1
```
