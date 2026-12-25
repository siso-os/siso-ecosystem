---
name: infra-free-compute-atlas
description: Match a workload to existing capacity or a free tier. Use when quotas, retention or a change in workload could create a bill.
disable-model-invocation: true
triggers:
  - estimate when a free tier will stop covering a job
  - choose between existing hardware and a proposed hosted service
---

# Find the smallest suitable host

Describe the job in units a provider meters. Include the peak working set,
elapsed time, architecture, persistence and traffic in both directions.
Eliminate hosts that cannot meet the data owner's requirements.

## Build a short list

Start with capacity already available. Check its current load and competing jobs.
For each hosted option, read the current terms for the project and region.
Record the date, source, eligible services and behavior at the quota boundary.
Look for shared allowances, trial expiry and minimum billing increments.
An account can have a positive balance and no quota for the required resource.

## Work through a normal day and a bad day

For each meter, subtract usage already committed to other work.
Count retries, stored artifacts, request volume and data leaving the service.
Apply rounding at the provider's actual billing boundary.
Include an interruption and a cleanup failure in the expensive case.

Example with invented limits. A project has 100 build minutes left.
Twelve six-minute jobs fit. One complete retry of the batch needs 144 minutes.
If overage is disabled, find out which jobs would wait. If it is enabled,
establish the maximum authorized expense before starting.

## Validate the choice

Use an approved representative workload and compare the result to the estimate.
Check total time including queueing, startup and retrieval.
Record any retained resources and the action that releases them.
If activation requires a new purchase, present the evidence for that decision.

## Done means

The selected host meets the workload and privacy constraints, with a dated
allowance, expected use, an adverse case and a clear stopping condition.
