---
name: playbook-god-prompting
description: Write a brief for a long engineering or research task. Use when the request is open-ended and a plausible report could conceal an incomplete result.
disable-model-invocation: true
triggers:
  - define success for a rewrite, performance change or multi-step investigation
  - make a long-running task resumable and independently verifiable
---

# Write the finish condition first

Name the user action, its observable result and the failure most likely
to look successful. Choose a check independent of the code being changed.
If there is no reliable check, make establishing it the first deliverable.

## A brief another person can run

- **Outcome** — Which user can do what, with which constraints?
- **Starting point** — Identify the revision, failing input and existing passes.
- **Scope** — Assign files, dependencies, budget, environment and decision rights.
- **Evidence** — Give the command, expected result and a fault it should detect.
- **Recovery** — Specify how to discover prior effects after interruption.
- **Return** — Require the resulting revision, retained and lost cases, skipped
  work, measured cost and any remaining decision.

Keep the implementation open where several approaches could work.
Require justification for removing a working behavior or changing a threshold.
Separate direct observations from estimates and state the strongest counterexample.

## Example

A media relay acknowledges a stop. The listener may still receive buffered frames.
Measure from the stop request to the last frame at an isolated receiver.
Record the acknowledgment separately. Exercise a delayed frame, a lost reply
and an ordinary stop. Treat a missing observation as inconclusive.
Preserve a working restart and the neighboring stream.

## Check the brief

Could a worker pass by changing a fixture, silently skipping a case or testing
only a helper? Move the measurement to the consumer if so.
Explain what can proceed autonomously and which side effects need authority.

## Done means

A second person can reproduce the result and find unfinished work using the
brief and the artifacts alone. Remove instructions that add no decision or proof.
