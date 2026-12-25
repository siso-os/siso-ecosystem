---
name: first-principles
school: meta-magic
tier: T2-high
description: Decide whether to build, change or remove a component by tracing a user need to a measurable constraint. Use when a design seems inevitable.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# first-principles

Find the smallest real example of the problem, pin its input and revision, and separate what the user needs from how the current system delivers it.

## Five questions

1. Who needs the result, and which action fails for them.
2. What can disappear, safely and reversibly.
3. What limits performance: physical floor against a measurement.
4. Which action is a one-way door: authority and safeguards first.
5. What would prove the proposal wrong, observed at the outcome.

## Order of work

1. **Question the requirement.** Trace it to a consumer, contract or incident. Keep required behavior, failure path included.
2. **Delete the part** in a reversible experiment and compare with the baseline. Restore it if a real consumer depends on it. There is no deletion quota.
3. **Simplify** what survives. One owner per fact.
4. **Speed up** the slowest measured step after output equivalence holds.
5. **Automate last.** Cover failure, interruption and safe replay before repetition.

## Physical floor

Transfer floor is required bytes over sustainable bytes per second. Add delays that must run in sequence. Overlapped work shares elapsed time. Unknown inputs: measure a sample and label the uncertainty.

```sh
node -e "const mb=80, mbps=40; console.log('transfer floor s', mb/mbps)"
```

80 MB at 40 MB/s has a 2 s floor. At 12 s measured, time preparation and waiting separately. If the consumer needs only a digest, test whether the transfer can go. A cached digest counts only if it identifies the exact input.

## Simple is not easy

An extra cache is easy to add and lets two copies disagree. Try a smaller read from the existing owner before an invalidation protocol.

## Protect the one-way door

A rehearsal tests the failure that matters. Migration: restore a disposable copy and compare row counts and key invariants. A successful backup alone proves nothing. The real operation stays inside the user's authorization.

## Counterspell

Falsifier: the check passes on the original fault, or the chosen change fails it. Exit 1 if the check cannot tell them apart.

## Done means

Decision, evidence, remaining uncertainty and the observation that reverses it.
