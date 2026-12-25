---
name: unslop
description: Remove what a change did not need. Dead code, wrappers with one caller, old compatibility paths, comments that repeat the code, and claims in documents that nothing backs up.
triggers:
  - a change is finished and about to be reviewed
  - code has old paths, unused flags or helpers that do the same job
  - a document is full of big claims and few facts
---

# Take out what is not needed

Every leftover line is something the next agent copies. Work only on the paths you were
given, or on the difference from the main branch.

## 1. Pin the behaviour

Run the tests that cover the code. If there are none, write a script that records the
output now, so you can compare it later. Types and lint do not pin behaviour.

## 2. Find it with tools

Use the language's own finder: `knip` for TypeScript, `vulture` for Python, `deadcode` for
Go, the compiler's warnings elsewhere. Then search strings, settings, scripts and
documents, because a name can be used from outside the code.

| Found | Do |
|---|---|
| Code, exports or flags nothing uses | Delete them and the tests that only covered them |
| An old path kept beside the new one | Move the callers, delete the old path in the same change |
| A wrapper with one caller | Put it back into the caller |
| Two helpers doing one job | Keep the better one |
| A guard or retry that hides errors | Delete it unless you can name the event it handles |
| A silenced warning | Fix the cause |

One exception: a caller outside your control. Give the old path a removal date and a
check that fails after it.

## 3. Cut comments

Keep a comment only if it is a licence, a public API description, a limit set by an outside
system with a link, or a link to an issue that explains what the code cannot.
Delete narration, change history, commented-out code and banners.

## 4. Cut claims

Read the document or pull request text for:

- A multiplier with no measurement. State the before and after instead.
- Words that add size and no information, such as `seamless` or `comprehensive`.
- "Tested" where only a mock ran. Say what ran.
- A sentence the reader could delete and lose nothing.

## 5. Prove it

Make deletions in their own commit, before any reshaping. Run the pin after each one.
If it fails, put that piece back and find out who needed it.

## Example

A `formatDate` wrapper, its options type and four tests existed for one caller that
passed no options. Calling the standard formatter directly removed 61 lines.
The recorded output stayed identical.

## Done means

The pin is green. Report the lines removed, what was kept and why, and anything that
looked unused but turned out not to be.
