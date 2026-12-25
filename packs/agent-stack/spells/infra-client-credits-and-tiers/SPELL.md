---
name: infra-client-credits-and-tiers
school: divination
tier: T1-ritual
description: Read account allowances and measure spend over a time window. Use for a reset, a credit purchase, parallel agents or a proposed plan change.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# infra-client-credits-and-tiers

Name the approved account, service, plan and unit, and keep private account identifiers out of reports. A successful request proves the service ran; only the provider's own meter proves what it charged.

## Two readings

Record UTC time, used percentage, window length, reset time, balance and unit for every meter the provider exposes. Absent values stay unknown. Read again after a representative task, checking for overlapping work, top-ups, delayed posting or resets before subtracting.

```sh
node -e "const pts=3, mins=20, left=85; const r=pts/(mins/60); console.log('pts/h', r, 'hours left', (left/r).toFixed(1))"
```

`12%` to `15%` in 20 minutes is 9 points an hour; 85 points last about 9.4 hours if the limit holds. Report the scheduled reset separately. A coarse display can hide a small change.

## Attribute the work

- Match requested and executed model, account, start time and run identity.
- Cumulative usage: subtract readings once per run and count restarts separately.
- Cached input included in input: subtract it to get fresh input.
- Report retries, failures, coordination and unrelated traffic apart.
- Currency needs a matching bill or a dated applicable rate; list-price estimate and incremental cash are different numbers.

## Plan change

Check current terms for the plan, region and credit expiry. Count eligible workloads only and compare added cost per accepted task. Sample before scaling. A free allowance or a purchase on another account grants no spending authority.

## Counterspell

Falsifier: the burn rate comes from a single reading, ignores a reset between readings, or mixes two accounts. Exit 2 when a meter cannot be read.

## Done means

Observation window, amount consumed, when a limit may bite, and which costs or resets the evidence cannot establish.
