---
name: full-send
description: Go deep on a large decision such as an architecture, a rewrite or a strategy. Look for what already exists, send independent readers, check their claims, then argue against your own answer.
triggers:
  - someone asks to go deep, be thorough or red-team a decision
  - about to propose a new service, repository, framework or team
  - a decision is expensive to reverse and the first answer came quickly
---

# Go deep before a large decision

A quick answer to a large question is usually built on two files and a memory.
Four gates stop that. Each one leaves something a reader can check.

## Gate 0: the question

Quote the request in the person's own words. Write the decision in one line.
Then write what would make your answer wrong. If you cannot, you have a topic
and not yet a decision.

## Gate 1: what already exists

Search before you have an opinion. Record empty results as well.

| Look in | For |
|---|---|
| Repositories changed in the last week | Work that already covers this |
| The code index, then plain text search | The name, two synonyms and the purpose |
| Decision records, issues and pull requests | A choice that was made, and why |
| Notes and earlier conversations | What the person has already said about it |
| Open branches and running jobs | Someone doing it now |

Do not propose anything new until this table is full.

## Gate 2: independent readers

- Split the question into three to six angles that do not overlap.
- Use cheap, fast models to collect facts. Use strong models to reason.
- Give two of the strong ones different jobs, from different model families if you
  can: one designs, the other attacks the design.
- Brief each with the quoted request, what is ruled out, exact places to read and
  the shape of the answer. Give evidence. Keep your own conclusion to yourself,
  or they will hand it back to you.

## Gate 3: check what they say

A report is a lead. Open at least two important claims from each reader at the
source, every number, and every "this does not exist".

| Claim | Source A | Source B | Which holds, and why |
|---|---|---|---|

## Gate 4: argue against yourself

1. Write the strongest case against your recommendation, in the attacker's words.
2. Ask whether deleting something would do the job instead.
3. Name the cheapest test that would prove the recommendation wrong, and run it if
   it takes less than an hour.
4. Say which parts are easy to undo. Start those. Ask only about the ones that are not.

## Keep the size honest

If Gate 1 shows that the answer already exists, stop and point to it.
A question about one file does not need six readers.

## Done means

One recommendation, the table from Gate 3, the best argument against it, the test you
ran, and the first step with how to undo it.
