---
name: stdout-diet
school: cantrip
tier: T0-cantrip
description: Wrap any command to cap stdout to a byte budget with head, preserved error lines, tail summary and full spill log.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# stdout-diet

Deterministic T0-cantrip that prevents noisy test and build logs from flooding agent context windows by enforcing a strict byte ceiling, preserving matching error lines, and spilling the raw output to disk at 0 tokens.

## Cast

```sh
node bin/siso-stdout-diet.ts --budget-bytes 4096 --spill-dir _data/spill --json -- npm test
node bin/siso-stdout-diet.ts --self-test
```

## Contract

- Exit code propagates the wrapped command exit status (`0` pass, non-zero fail).
- When raw output exceeds `--budget-bytes`, the full log is written to `--spill-dir` and the summary stays within the byte budget while preserving error lines.

## Counterspell

Run `node bin/siso-stdout-diet.ts --self-test` to verify a 150 KB failing log with an error at line 4200 compresses to `<= 4096` bytes with the error preserved and exit 1 propagated.
