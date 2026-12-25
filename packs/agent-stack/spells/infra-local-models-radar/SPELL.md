---
name: infra-local-models-radar
school: divination
tier: T1-ritual
description: Check whether an available model can finish a real task on a given host. Use before changing a model, runtime or inference location.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# infra-local-models-radar

Name the workload, the accepted result and the data boundary. A catalog entry is a candidate until access is confirmed on the intended account and host. Record exact model, provider, effort, service tier and runtime used. If the requested combination fails, report the cause before switching providers.

## Estimate capacity

Dense weights: parameters times bits per weight over eight is the byte floor. Add quantization metadata, runtime buffers, the context cache and other resident processes. Mixture of experts: check which weights must stay resident, because active parameters alone understate memory.

```sh
node -e "const p=8e9, bits=4; console.log('weights GB', p*bits/8/1e9)"
free -h
```

Measure free memory with normal background work running. Use a representative context and record peak memory, time to first output, throughput, total time and any swap or restart. If it does not fit, test a smaller permitted configuration.

## Compare outcomes

1. One ordinary task, one hard task, one case that needs no change.
2. Same inputs and observable checks; keep tuning examples separate.
3. Interleave runs and hide model labels when practical.
4. Count retries and failures against the original assignments.
5. Report quality, latency and cost per accepted result with uncertainty.

Public or approved inputs only. Check current price, terms and location before sending data to a hosted model. A tie keeps the existing route. Record every setting that changed between runs.

## Counterspell

Falsifier: peak memory exceeds free memory under normal load, or a rerun on the same inputs flips the quality ranking. Exit 1 on either.

## Done means

A reader can reproduce the configuration, see which tasks completed and with what resources, and knows what evidence would change the selection.
