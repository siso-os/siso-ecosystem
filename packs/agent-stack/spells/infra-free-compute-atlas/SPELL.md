---
name: infra-free-compute-atlas
school: divination
tier: T1-ritual
description: Match a workload to existing capacity or a free tier. Use when quotas, retention or a change in workload could create a bill.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# infra-free-compute-atlas

Describe the job in units a provider meters: peak working set, elapsed time, architecture, persistence and traffic in both directions. Drop any host that cannot meet the data owner's requirements.

## Short list

Start with capacity already owned and check its load and competing jobs. For each hosted option read the current terms for the project and region and record date, source, eligible services and behavior at the quota boundary. Look for shared allowances, trial expiry and minimum billing increments. An account can hold a positive balance and no quota for the resource you need.

## Normal day and bad day

For each meter subtract usage already committed elsewhere. Count retries, stored artifacts, request volume and data leaving the service. Round at the provider's real billing boundary. The expensive case includes an interruption and a failed cleanup.

```sh
node -e "const left=100, job=6, n=12; console.log('batch', job*n, 'full retry', 2*job*n, 'fits', left>=job*n, 'retry fits', left>=2*job*n)"
```

Invented limits: 100 build minutes left, twelve six-minute jobs fit at 72, one full retry needs 144. Overage disabled: find out which jobs wait. Overage enabled: establish the maximum authorized expense before starting.

## Validate

Run an approved representative workload and compare with the estimate. Count total time including queueing, startup and retrieval. Record retained resources and the action that releases them. A new purchase goes to the user with the evidence.

## Counterspell

Falsifier: the workload exceeds a dated allowance in the bad-day case with no stop condition. Exit 1.

## Done means

Chosen host meets workload and privacy limits, with a dated allowance, expected use, an adverse case and a stopping condition.
