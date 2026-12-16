---
name: siso-benchmark
description: Measure command latency and output size, prove regressions, and ratchet benchmark budgets.
reviewBy: "2027-03-09"
disable-model-invocation: true
---
```sh
node bin/siso.ts bench --check --json --runs 21
# Same runner: node bin/siso.ts x bench --check --json --runs 21
```

Check ms and tokens across Bedrock, UI Bank, Corpus, Agent Kit and Grader. Add an ID, argv or files, measured floorMs and basis to the owner's budgets.json. Set maxP50Ms, maxP95Ms, maxBytes and maxTokens. Plant latency above the cap. Require exit 1 naming the ID and delta, then remove the plant and require exit 0.

Match host, input and warmup. Optimize one cost. Prove p50 and p95 fall with identical output. Lower both caps, rerun, and prove the old timings now fail.
