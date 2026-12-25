---
name: infra-client-credits-and-tiers
description: Read account allowances and measure spend over a time window. Use for a reset, a credit purchase, parallel agents or a proposed plan change.
disable-model-invocation: true
triggers:
  - estimate how long current credits will last
  - reconcile a plan limit with a separate credit balance
  - compare a paid upgrade with completing work under the current plan
---

# Measure the allowance the work actually uses

Identify the approved account, service, plan and unit. Keep private account
identifiers out of reports. A successful request proves the service ran.
Use the provider's own meter to establish what it charged.

## Take two readings

Record UTC time, used percentage, window length, reset time, balance and unit
for each meter the provider exposes. Keep absent values unknown.
Read again after a representative task. Check for overlapping work,
top-ups, delayed posting or resets before subtracting.

For a single continuous window, divide the change by elapsed hours.
A change from `12%` to `15%` in 20 minutes is 9 percentage points per hour.
At that pace, 85 points would last about 9.4 hours if the limit stays fixed.
Report the scheduled reset separately. A coarse display can hide a small change.

## Attribute the work

- Match requested and executed model, account, start time and run identity.
- For cumulative usage, subtract readings once per run. Count restarts separately.
- When cached input is included in input, subtract it to find fresh input.
- Report retries, failed runs, coordination and unrelated traffic separately.
- Use a currency figure only with a matching bill or a dated applicable rate.
  Distinguish a list-price estimate from incremental cash spent.

## Decide whether to change plans

Check current terms for the specific plan, region and credit expiry.
Count only eligible workloads. Compare additional cost per accepted task.
Prefer a bounded sample before scaling. Respect account ownership and limits.
A free allowance or a purchase on another account grants no spending authority.

## Done means

The user can see the observation window, what was consumed, when a limit
may matter, and which costs or resets the evidence cannot establish.
