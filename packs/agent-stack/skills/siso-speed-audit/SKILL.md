---
name: siso-speed-audit
description: Find out why a build, check or test suite is slow, fix the cause without weakening any check, and stop the time from creeping back.
triggers:
  - a check, build or test takes seconds or minutes and people wait for it
  - someone proposes a bigger machine or fewer tests to go faster
---

# Find the time before you buy it

Slow checks are usually a design problem. A bigger machine hides it for a while.
Skipping tests moves the cost to the people who use the product.

## 1. Measure

- Time each step on its own, three times, with a warm and a cold cache.
- List the slowest ten test files. A handful often holds most of the time.
- Note how much of the time is waiting: starting programs, sleeping, or one task
  standing in line behind another.
- Save the numbers. You need them to prove the change.

## 2. Match the cause

| What you see | Usual cause | Fix |
|---|---|---|
| A program starts in every test | Launching a runtime or `git` in a loop | Call the function directly and keep one test of the command |
| Every file boots a database or browser | Nothing is shared | Boot one, give each test its own schema or tab |
| Copying the project into a temporary folder | A full copy for a small check | Copy once, or clone with copy-on-write |
| Every edit scans every file | No memory of last time | Remember the result for each file by its content |
| Types are checked from zero each time | Incremental mode is off | Turn it on and keep its file between runs |
| Tests sleep | Waiting on a real clock | Pass in a clock the test controls |
| Independent steps run in a line | Habit | Run them side by side, with a limit |
| The fast suite holds slow work | Video, browsers or long simulations in the default run | Move them to their own run that still blocks a release |
| Unchanged work is proved again | Nothing records the last result | Key the result to the exact input and reuse it |

## 3. Give each clock its own work

1. **While editing:** under a second. Only what this edit can break.
2. **Before merging:** under a minute. Everything that could break others.
3. **Before release:** as long as it needs. Browsers, simulations, full scans.

Moving a check to a later clock is fine. Deleting it, or letting it stop blocking, is not.

## 4. Prove nothing got weaker

- Compare the list of tests before and after. The names must match.
- Break the code on purpose and confirm that the fast run still catches it.
- Run once with every cache empty and compare the verdicts.

A cached pass that ignores one of its inputs is worse than a slow check.

## 5. Keep it

Record the new time beside the check, with some room. Fail the build when it goes
over, and print which step grew.

## Done means

Report before and after for each step from repeated runs, the cause of the largest
one, proof that a planted fault is still caught, and the limit that now guards it.
