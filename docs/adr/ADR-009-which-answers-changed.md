# ADR-009 · A change to a rule says which answers it changes

Tried 2026-12-24, not merged (see the decision below). `node bin/siso.ts answers [--base <commit>] [file[:function]]`; with no file, every `.ts` file changed since the
base (main, where the branch left it). Exit 0: no answer changed as far as tried. 1: some did, each with its smallest input. 2: it could not run.

Nobody writes a test for it. It takes every function whose own text, or the text of anything it uses, differs between the two
versions, cuts both out with all they use, makes inputs from the declared types (every small one in turn, edges, the numbers and
texts that stand in the code and their neighbours, and inputs that went a new way changed a little) and runs both on each.

## What each word promises

- `CHANGED`: two versions loaded afresh, without the counting code, gave different answers to the input printed. A hang
  counts only where the other version does answer. Whether the new answer is the wanted one is for the reader.
- `same`: no difference in the number of inputs named. It is not a proof; `every-input` (ADR-008) is, where it can read the rule.
- `UNTRIED`: no input came to the changed code, so nothing is known.
- `new`: a function with no older version to compare it with. Nothing was run. One that only moved to another file is compared
  with its old self.
- `gone`: a function that is not there any more.
- `unseen`: a class, a value or code at the top of a file that changed, and that no function looked at uses. Nothing was run.
- `refused`: not a pure function of data (it reads a file, chance, a module's changing state, takes or returns a function, is
  async, ...), named with the reason. Never guessed.

## Why it earns a place

Measured 2026-12-24 on GitHub's Linux machines unless said otherwise, Node 22, nothing told to the tool but which files changed:

- In reach here: 2,373 of 4,356 functions, and 50 of the 51 in core files. The rest mostly read files or are async.
- Each of those functions against itself. The first time 34 of 2,373 were wrongly called changed: both versions hung on the same
  input, and a hang counted as a change. Since that was mended: 2,374 functions, 388 million inputs, none called changed;
  35 got no verdict and say why (23 answer with a function, 9 were too slow or gave no answer in time, 3 other).
- The 37 scars of `SCARS.json`: 13 lie in functions it can run. All 13 were found, 10 of them in 4 seconds; one (STREAM-026) needs
  about two million inputs and was missed in one run of 30 seconds.
- The 264 planted mistakes of `mutants.json`: 105 change a function it can run. 85 were found in 4 seconds (half of them within
  41 ms), 88 in 30 seconds.
- In a product repo, every one of the 62 commits titled "fix..." that touch a core file, 4 to 30 seconds each: in 36 an answer changed, and in 29 the
  answer printed is the fault the title names (judged by reading). 3 ran without a difference, 7 were refused, 7 only added
  functions, 9 changed no function. Of 32 faults of its live service it showed 2: those live in async code that talks to others.

- **On the day a fault goes in it is weak.** Those same 29 faults, run on the commit that put each one in: 1 of 29 was printed. In
  21 the function was new, so there was nothing to compare it with; in 5 other changes were printed but not that one; 1 was
  refused; 1 sat in a function that commit never touched. So it is a report for a mend or a rework, not a guard in
  `check:fast`.
- On 60 ordinary commits on core files it printed 88 changed functions, median 1 for a commit and at most 15. About 78 of them
  were what the commit meant or followed from it.
- **It is no check for "this changes nothing" either.** All 81 commits of 60 days, in three repos, whose title claims that as a
  whole (refactor, move, faster, "working the same"), 3 seconds each: 34 changed functions in 12 commits, read one by one. 24 were
  what the commit set out to do, 7 were made good by callers that changed along, 3 need an input that does not occur. None was a
  mistake. The line set before the count was 3 in 100. And none found is not none there: in 60 of the 81 it could not judge a single
  function, and of about 1,110 changed functions with an older version it judged 151. The rest are async, use the disk or take
  a function; `.tsx` files were not asked at all.
- **It is no help with a red `mutation-score` either.** The 158 planted mistakes that survived in 11 red pull request runs of one
  evening, original against mutated, 4 seconds each: 11 change a function it can run, and in 10 of those it printed a telling input,
  most within a second. That is 6 in 100, and the line set before was 20. 126 were refused (80 async, 42 use node itself, 4 other), 20 sit
  in code that is no function, 1 changed no function. Two of the 11 runs would have reached 80%, the line was three.

**Decision, 2026-12-24: not merged.** Where it can look it finds; most of what goes wrong here is where it cannot look. The code and this
record stay on the branch `answers-1224`. What would reopen it: a repo whose rules mostly are pure functions of data.

Longer runs gain little (13 planted mistakes missed at 30 seconds were all missed at 15 minutes); better inputs gain more. Three scars that 41 million inputs had not all shown came out in seconds once
words were put inside what a pattern leaves open and whole lists were taken from the code. The three were known by then, so
they are no proof for others.

## Limits

- Inputs follow the declared type, so an input the type allows and the program never sends counts too.
- A fault that needs many parts to fit together (a cycle in a list of names, two findings on one line, a digest) is rarely met.
- It sees functions at the top level of a file. Methods and inner functions are seen through the function that uses them.
