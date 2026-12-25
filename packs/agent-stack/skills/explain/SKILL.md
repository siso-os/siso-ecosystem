---
name: explain
description: Explain a result, a system or an error so a busy person understands it in seconds. Answer first, why it matters, five points at most, a picture when words are slower.
triggers:
  - the reader says "what does this mean" or "I don't understand"
  - a finished piece of work has to be explained to someone who did not watch it
  - an answer has grown long and the point is no longer at the top
---

# Make it land

Many people read the first line and the last one. Write so those two are enough.
Assume the reader remembers nothing from earlier. With no subject named, explain
the last thing you did or said.

## Shape

1. **Answer.** One plain sentence with the result. No warm-up.
2. **Why it matters.** One line on money, time, risk or the people affected.
3. **Points.** Five at most. One idea each, with the key word first.
   Number them only when the order is real.
4. **Picture.** When the ladder below calls for one.
5. **Next.** What happens now, as a decision the reader can redirect.

## Words

- Short sentences. It should sound right read aloud.
- Say what a thing does before you use its name. If a technical word must stay,
  explain it in a few words the first time.
- Use numbers with a comparison: "4 seconds, down from 11".
- Give times in real units and say the worst case.
- A win says what works now and how you know. If you have not seen it working,
  write "shipped, not seen working yet".
- For an error: the cause, then the fix, in a flat tone.
- One comparison to everyday life at most, and only when it makes the point click.

## Use the lowest rung that works

| Rung | Use it for |
|---|---|
| Sentence | Facts and most answers |
| Table | A few options, or before and after |
| Diagram or chart | A flow of three to six steps, a trend, parts and how they connect |
| Page | A walkthrough with several sections, when the reader asked to go deep |
| Screenshot | Anything with a screen |

If a sentence is faster than a drawing, write the sentence.

## Example

Before: "The cache invalidation race in the session layer has been mitigated by
introducing a versioned key, which should reduce stale reads."

After: "People no longer get logged out at random. About 1 in 200 page loads was
reading an old copy of the login. Each copy now carries a version number, and none
of the 10,000 loads we replayed read an old one."

## When they ask for more

Add one layer, not all of them. Keep the answer on top.

## Done means

Cover everything but the first and last line. If the reader would still know what
happened and what comes next, it is ready.
