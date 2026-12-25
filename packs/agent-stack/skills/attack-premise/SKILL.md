---
name: attack-premise
description: Test the assumption behind a fix when two attempts failed for the same reason, or before adding a guard, retry, timeout, flag or fallback.
triggers:
  - two or more fixes failed the same check in the same way
  - about to add a retry, longer timeout, special case, wrapper or feature flag
  - a requirement is justified only by "that is how it works"
---

# Test what the failed fixes had in common

Two fixes that fail the same way usually share a belief nobody checked.
A third patch built on that belief will fail too. Stop and test the belief.

## Write the premises down

One line for each thing the plan takes for granted. Next to it, name who said so
or the measurement it rests on.

| Premise | Who or what it rests on | How it could be false |
|---|---|---|
| The job is slow because of the query | A guess from the code | Time spent waiting for a connection |
| Users need the old format | A comment from last year | No request has asked for it since |

A premise with no name and no number beside it is the first suspect, even when it
came from someone you trust.

## Test the one that decides the plan

1. Pick the premise every failed fix shared. If there is none, pick the one that
   would change the plan most if it were wrong.
2. Find an observation that comes out differently when the premise is false.
   Reading the code again is not an observation.
3. Look at the spread of failures, not only the average. One slow case in fifty
   and fifty slightly slow cases have different causes.
4. Write the result beside the premise before you touch the code.

## Then choose the smallest honest change

1. **Delete** the requirement, step or part that turned out to have no reason.
2. **Simplify** what is left. Do not simplify something you could have deleted.
3. **Compare two sketches:** the patch, and the change that makes the patch
   unnecessary. A structural fix removes branches, states, layers or owners.
   A new layer around the problem is a patch, whatever it is called.
4. **Keep a guard** only when the state it catches is legitimate and cannot be
   designed away. Say in one line which real event produces that state.

If the premise holds and a small patch fits, say so and make the patch.

## Example

A nightly import timed out. The timeout went from 30 to 60 to 120 seconds.
Every version assumed the import was working the whole time.
A timestamp per batch showed one batch waiting 100 seconds on a lock held by a
report. Moving the report by an hour removed the wait, and the timeout went back
to 30 seconds.

## Done means

Return the table with a verdict for each premise: kept or killed, and by which test.
Then name the change, what it deleted, and the check that proves the failure is gone.
