---
name: infra-colab-gpu
description: Estimate notebook compute units for a permitted GPU batch. Use for embeddings, model inference or training when startup and interruption affect cost.
disable-model-invocation: true
triggers:
  - decide whether a batch fits an existing notebook allowance
  - size a GPU job with a short representative sample
---

# Budget a notebook batch

Confirm that an interactive notebook suits the task. For persistent services,
remote coding sessions or host-level integration tests, use an approved
build host. Verify the service's current terms and data restrictions.

## Read the right meter

Identify the assigned accelerator, memory, available units and consumption
rate in the notebook. Check the reset or expiry and session limits.
Cloud project credits and notebook units can have different eligibility.
Record actual readings even if the hardware differs from the request.

## Measure one batch

Use representative input lengths, including outliers. Measure setup,
execution, validation and saving separately. Count accepted outputs.
Try a larger batch only while peak memory stays within the observed limit.
Check that batching preserves output order and quality.

Suppose setup takes 3 minutes and each of 10 batches takes 90 seconds.
At 8 units per hour, 18 minutes takes 2.4 units before saving or retries.
If the meter rounds per session, apply that rule to the full session.
Show both the normal estimate and the cost of resuming once.

## Make interruption ordinary

Save progress in authorized storage at a batch boundary. Record input digest,
model revision, configuration and completed item keys. Resume a short run and
confirm it produces each expected result once. Keep private inputs off public hosts.
Validate the saved output and release only the runtime assigned to this job.
Check the final meter and report remaining uncertainty if it updates slowly.

## Done means

The batch plan names the measured accelerator, throughput, unit budget,
recovery point and output checks. Completed jobs include the final usage reading.
