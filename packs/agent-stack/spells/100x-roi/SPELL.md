---
name: 100x-roi
# [UNVERIFIED] the number in the name is a label, not a measured speedup
school: divination
tier: T1-ritual
description: Rank competing projects over 90 days using measured frequency, expected benefit, maintenance and risk. Use when deciding what should come next.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# `100x-roi`

Pick the next piece of work by 90-day net payback, with every input labelled measured or estimated. No invented composite score.

## Reagents

- The user outcome and what limits it today.
- Mandatory safety and contract work, resolved before optional work is ranked.
- Options always include doing nothing and deleting the costly step.

## Five axes (use only those that move the decision)

| Axis | Measure | Trap |
|---|---|---|
| Tokens | Input and output per accepted result | A shorter prompt that needs retries |
| Cycle speed | Edit to verified result | Work that already runs in parallel |
| Abstractions | Callers that lose duplicate logic | A shared module with one user |
| Reliability | Failure rate times impact | Rare but irreversible failures |
| Cash | Days to payment or spend avoided | Usage already inside a subscription |

Never add a time saving to the same saving priced in currency.

## Estimate

1. Measure how often the step runs and what it costs now.
2. Estimate the share of runs that benefit and cite the evidence.
3. Benefit per affected run times affected runs in 90 days.
4. Subtract build, review, adoption, upkeep and expected failure cost.
5. Repeat with conservative inputs and name what would flip the ranking.

Use ranges for uncertain inputs. Leave unknowns visible, never zero them.

```sh
node -e "const save=2, runs=20*12, cost=360; console.log('net min', save*runs-cost, 'break-even runs', cost/save)"
```

Two minutes saved on 20 jobs a week for 12 weeks is 8 hours. Six hours of setup and upkeep leaves 2. Break-even is 180 runs, so half the expected volume loses time. A projected `1.02x` return inside the noise is inconclusive: test the sensitive assumption on one real job first.

## Counterspell

Falsifier: the ranking changes sign when each input moves to its conservative end, or a reader cannot reproduce the table from the stated inputs. Exit 1 when either holds.

## Done means

Leading option first with beneficiary, baseline and cost. The losing option and the observation that would reverse the choice. The cheapest validating step. If nothing beats the current path, say what to observe next.
