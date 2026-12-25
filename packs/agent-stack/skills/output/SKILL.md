---
name: output
description: Report on a piece of work. What was asked in the person's own words, how much is done with proof, what is really in the way, and what happens next.
triggers:
  - someone asks where things stand or what happened
  - closing a session that changed something
  - several agents or jobs are running and one person needs the picture
---

# Report back

People read a report to correct the course. Give them the asked-for thing, the real
state and the next move. The report does not replace the work: if something can be
finished now, finish it first.

## Gather

- **The request.** Every ask since the work began, in the person's words, with later
  corrections. Long sessions forget the first ones, so read back.
- **The state.** Read it now from the repository, the checks and the running jobs.
  A number in a report comes from something you counted.
- **The proof.** A link, a test result, a picture or a command and its output.
  Without one, write "not checked".
- **The cost**, after a long run: time and tokens, and what most of them went on.

## Clear each blocker before you report it

1. Check it. One command often settles it.
2. If it needs real digging, start that now and report it as being looked at.
3. If a safe choice can be undone, make it and say how to undo it.
4. If it belongs to someone else, name them.

What is left for the reader is short: spending money, signing in or doing something in
person, speaking in their name, and deleting something for good. Give those as numbered
steps with where and how long.

## Shape

```text
<The result, or the most useful thing to look at, in one sentence>
"<their goal, in their words>": 3 of 5 done
1. Done: <what works now> · <proof>
2. In progress: <what> · <who>
3. Stuck: <what> · <who can free it>
In the way: <each real blocker and what is being done about it>
Risk: <what is most likely to make this wrong, and the check that settles it>
Look: <link or picture>
Next: <the next move>
```

- Five numbered lines at most. Group the rest as "and 4 smaller fixes".
- Leave out any line that is empty.
- Lead with bad news when there is some. A reader who finds it at the bottom stops
  trusting the top.
- When asked again, show only what changed.

## Do not

- Do not count a merge, a build or a deploy as the result. The result is what a person
  can now do.
- Do not turn every step you took into a line.
- Do not end with a list of offers. Say what you will do next.

## Done means

The reader can tell what works, what does not and what happens next without opening
anything, and every "done" has proof beside it.
