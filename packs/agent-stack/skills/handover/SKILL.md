---
name: handover
description: Pass unfinished work to another agent or a later session, or pick it up from one, without losing the request, the proof or the reasons.
triggers:
  - a session is ending, running out of context or moving to another machine
  - picking up a branch, thread or job that someone else started
  - a helper stopped, failed or came back with the work half done
---

# Hand work over so it can continue

The next agent cannot see what you saw. Most handovers lose the same three things:
what was asked, what was really proved, and what was tried and failed.

## Leaving

Write one file in the project, where the next agent will look first.

1. **The request, word for word.** Every message that changed the task, in order.
   A summary drops the detail that mattered. Quote it.
2. **Done, with proof.** For each finished part: what works, and the command, link or
   test that shows it. Anything you did not check is listed as not checked.
3. **State.** The exact revision, open branches and pull requests, running jobs, and
   files changed but not saved. Read these from the tools, not from memory.
4. **Next step.** One action, small enough to start without asking anything.
5. **Choices and reasons.** What you decided, what you turned down, and what would
   change your mind.
6. **What failed.** Each dead end in one line, with the reason it failed.
7. **Do not touch.** Live systems, other people's changes, anything on hold.

Leave out secrets and personal data. Name where a key is kept, never the key.

## Picking up

1. Read the original request before the summary of it.
2. Compare the file with reality: the revision, the open work, the running jobs.
   When they disagree, reality wins. Fix the file.
3. Run the proof again for whatever the next step depends on.
4. Check whether someone else already continued it.
5. Take the next step.

## When a helper stopped halfway

Work can finish even when the report never arrives. Look at the result before you
start again: the file, the row, the message sent, the release. Repeating a payment,
an email or a delete because nobody answered is worse than waiting.

If the first run left nothing, repeat it. If you cannot tell, find out.

## Example

Weak: "Migration mostly done, just needs testing."

Better: "Tables moved at revision 4f2a. Row counts match for 11 of 12; `invoices` is
short by 3 rows, all dated 31 March. Next: read those three in the old database.
Retrying the copy did not help, because it skips the same rows."

## Done means

Someone who reads only this file can name the request, take the next step and say
what would prove it worked.
