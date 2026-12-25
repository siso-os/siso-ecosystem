---
name: playbook-god-prompting
school: evocation
tier: T1-ritual
description: Write a brief for a long engineering or research task. Use when the request is open-ended and a plausible report could conceal an incomplete result.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# playbook-god-prompting

Name the user action, its observable result and the failure most likely to look like success. Choose a check independent of the code being changed. No reliable check yet: building one is the first deliverable.

## A brief another person can run

- **Outcome**: which user can do what, under which constraints.
- **Starting point**: revision, failing input, passes that already exist.
- **Scope**: files, dependencies, budget, environment, decision rights.
- **Evidence**: command, expected result and a fault it must detect.
- **Recovery**: how to discover earlier effects after an interruption.
- **Return**: resulting revision, retained and lost cases, skipped work, measured cost, open decisions.

```sh
git rev-parse HEAD
git status --short --branch
```

Leave the implementation open where several approaches work. Require justification to remove working behavior or move a threshold. Separate observations from estimates and state the strongest counterexample.

## Example

A media relay acknowledges a stop while the listener may still receive buffered frames. Measure from the stop request to the last frame at an isolated receiver and record the acknowledgment separately. Exercise a delayed frame, a lost reply and an ordinary stop. A missing observation is inconclusive. Keep a working restart and the neighboring stream.

## Check the brief

Could a worker pass by editing a fixture, skipping a case silently or testing only a helper. If so, move the measurement to the consumer. State what may proceed autonomously and which side effects need authority.

## Counterspell

Falsifier: a worker can satisfy the evidence line without the outcome happening. Exit 1 when the check passes on a planted wrong implementation.

## Done means

A second person reproduces the result and finds unfinished work from the brief and artifacts alone. Delete any line that adds no decision and no proof.
