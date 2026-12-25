---
name: 100x-roi
# [UNVERIFIED] the number in the name is a label, not a measured speedup
description: Rank competing projects over 90 days using measured frequency, expected benefit, maintenance and risk. Use when deciding what should come next.
triggers:
  - allocate limited engineering time across competing investments
  - compare a reusable tool, a one-off fix and leaving a workflow alone
---

# Choose work that pays back

Name the user outcome and what currently limits it.
Resolve mandatory safety and contractual requirements before comparing optional work.
Include doing nothing and removing the costly step among the options.

## Look for evidence on five axes

| Axis | Measure | Watch for |
|---|---|---|
| Tokens | Input and output per accepted result | A smaller prompt that needs retries |
| Cycle speed | Elapsed time from edit to verified result | Work that runs in parallel |
| Abstractions | Callers that actually lose duplicate logic | A shared module with one user |
| Reliability | Failure frequency and impact | Rare failures with irreversible costs |
| Cash conversion | Time to payment or actual expense avoided | Usage included in a subscription |

Use only axes that affect the decision. Keep operational risk visible.
Do not add a time saving to the same saving expressed in currency.

## Estimate the return

1. Measure how often the step happens and how much it costs today.
2. Estimate the fraction of runs that will benefit. State the evidence.
3. Multiply the benefit per affected run by affected runs in 90 days.
4. Subtract implementation, review, adoption, upkeep and expected failure cost.
5. Repeat with conservative inputs. Identify what could change the ranking.

Compare like units. Use a range for uncertain inputs.
Leave unknowns visible instead of turning them into zero.

## Example

A check saves two minutes on 20 jobs per week. Over 12 weeks that is eight hours.
If setup and upkeep take six hours, the net saving is two hours.
Break-even is 180 runs. At half the expected volume, this loses time.
If the jobs run while nobody waits, measure compute cost separately.

A projected `1.02x` return is inconclusive when the measurement varies by more.
Test the sensitive assumption on one real job before committing broader effort.

## What to deliver

Put the leading option first. Name its beneficiary, baseline and cost.
Show which alternative loses and the observation that would reverse the choice.
Include the least expensive way to validate the decision.
If no option beats the current path, explain what to observe next.

## Done means

Someone can reproduce the comparison, tell estimates from observations and
choose a next action without relying on a score invented for the occasion.
