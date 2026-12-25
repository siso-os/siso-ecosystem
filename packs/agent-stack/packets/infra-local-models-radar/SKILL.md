---
name: infra-local-models-radar
description: Check whether an available model can finish a real task on a given host. Use before changing a model, runtime or inference location.
disable-model-invocation: true
triggers:
  - verify a newly listed model on a specific execution host
  - compare local inference with a permitted hosted service
---

# Test model fit on the intended host

Identify the workload, accepted result and data boundary.
A catalog entry is a candidate. Confirm access on the intended account and host.
Record the exact model, provider, effort, service tier and runtime actually used.
If the requested combination fails, report the cause before changing providers.

## Estimate capacity

For dense weights, parameter count times bits per weight divided by eight
gives a lower bound in bytes. Include quantization metadata, runtime buffers,
the context cache and other resident processes in the working set.
For a mixture of experts, check which weights must remain resident.
Active parameters alone can understate memory requirements.

Measure free memory with normal background work running.
Use a representative context and record peak memory, time to first output,
throughput, total time and any swapping or restarts.
If the model cannot fit, test a smaller permitted configuration.

## Compare useful outcomes

1. Pick an ordinary task, a difficult one and a case that should need no change.
2. Pin the same inputs and observable checks. Keep tuning examples separate.
3. Interleave runs and hide model labels during judgment where practical.
4. Count retries and failures against the original assignments.
5. Report quality, latency and cost per accepted result with uncertainty.

Use public or approved inputs only. Verify current price, terms and location
before sending data to a hosted model. Preserve the existing route on a tie.
Record any setting that changed between runs.

## Done means

A reader can reproduce the configuration and tell which tasks completed,
what resources they used, and what evidence would change the selection.
