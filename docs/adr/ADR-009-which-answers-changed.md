# ADR-009 · A change to a rule says which answers it changes

Adopted 2026-12-24. `node bin/siso.ts answers [--base <commit>] [file[:function]]`; with no file, every `.ts` file changed since the
base (main, where the branch left it). Exit 0: no answer changed as far as tried. 1: some did, each with its smallest input. 2: it could not run.

Nobody writes a test for it. It takes every function whose own text, or the text of anything it uses, differs between the two
versions, cuts both out with all they use, makes inputs from the declared types (every small one in turn, edges, the numbers and
texts that stand in the code and their neighbours, and inputs that went a new way changed a little) and runs both on each.

## What each word promises

- `CHANGED`: two versions loaded afresh, without the counting code, gave different answers to the input printed. It is true
  whatever else is wrong with the tool. Whether the new answer is the wanted one is for the reader.
- `same`: no difference in the number of inputs named. It is not a proof; `every-input` (ADR-008) is, where it can read the rule.
- `UNTRIED`: no input came to the changed code, so nothing is known.
- `refused`: not a pure function of data (it reads a file, chance, a module's changing state, takes or returns a function, is
  async, ...), named with the reason. Never guessed.

RESULTS

## Limits

- Inputs follow the declared type, so an input the type allows and the program never sends counts too.
- A fault that needs many parts to fit together (a cycle in a list of names, two findings on one line, a digest) is rarely met.
- It sees functions at the top level of a file. Methods and inner functions are seen through the function that uses them.
