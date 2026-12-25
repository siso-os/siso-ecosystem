---
name: blinded-eval
description: Compare two versions of a prompt, skill or model setting without fooling yourself. Isolated runs, neutral names, checks fixed in advance and a judge that cannot tell which is new.
triggers:
  - decide whether a changed skill, prompt or model really does better
  - someone claims that one version wins from a single good run
---

# Compare two versions blind

An agent that can tell it is being tested behaves differently. A judge that knows
which answer is the new one marks it differently. One lucky run looks like a win.
These steps remove all three.

## 1. Fix the plan first

Write one plan file where the runs cannot read it.

- **Versions.** The change, and the unchanged version on the same tasks and model.
- **Tasks.** One to three real tasks. Add one where the change should do nothing.
- **Checks.** Three to six pass or fail checks that a script can run.
- **Rubric.** Three to six concrete questions, only for what no script can grade.
- **Repeats.** At least two runs of each version on each task, more if they vary.
- **Rule.** For example: adopt if the median run passes two more checks than the
  old version and the do-nothing task is no worse. Otherwise reject.
- **Held-back tasks.** If you will keep editing the change, tune on some tasks and
  decide on others. Never show the scores of the second group to the editor.

## 2. Build clean rooms

- One new directory for each run, with a name a real project would have.
- Start from a fresh copy with one commit. No history, no neighbouring runs, no
  shared memory or caches, and no skills except the version under test.
- Search the prompt and directory for words that give the setup away: eval, judge,
  score, compare, benchmark, candidate, variant, control, baseline, trial.
  Each hit is a leak until you show it is ordinary project code.

## 3. Ask the way a person would

Write the goal and nothing about the test. Do not ask the agent to list the skills
or files it used. Read that from what it did.

## 4. Run in alternation

Run A, B, A, B with the same model and settings, so a slow hour or a rate limit
does not land on one side. Save each transcript and result under a neutral code.

## 5. Let scripts decide first

Run the fixed checks on every result. Count errors and empty answers as failures.
If the checks settle it, stop there.

## 6. Then use one judge from another model family

- Give it the answers in shuffled order and the rubric. Keep the key sealed.
- For a pair, run it twice with the order swapped. A winner that flips is a tie.
- If the winner is simply the longer answer, say so.

## 7. Check that the test happened

Open the transcripts. The new version must really have been read, and the old side
must never have seen it. Report every run you started before any filtered subset.

## 8. Read the answers yourself

If you disagree with the judge, suspect the rubric first. Apply the rule as written.
A gap smaller than the spread between repeats is inconclusive.

Adapted from the eval playbook in Lauren Tan's pstack (MIT).

## Done means

One table: task, version, runs, checks passed, median, spread, judge score, length.
Then the leak search, and one word for the decision: adopt, trim, reject or inconclusive.
