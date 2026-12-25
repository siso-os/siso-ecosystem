---
name: code-search
description: Find a symbol, its real callers or the decision behind it. Use when text matches may include fixtures, generated files or unused exports.
triggers:
  - locate the runtime path that actually handles a request
  - check whether working code already implements a proposed feature
  - trace an old rule to the revision that introduced it
---

# Trace the behavior

State the question in observable terms. A definition answers where something
is declared. A caller plus an executed path establishes whether it runs.

## Establish scope

Read the project's entry instructions. Use its module map when available.
Confirm the revision, working tree and whether the checkout is sparse.
Choose one distinctive term from an error, route, function or test.
Keep customer identifiers and credentials out of commands and results.

## Pick the smallest useful query

The examples use the SISO source checkout.

| Need | Command |
|---|---|
| Matching files | `rg -l -F 'validateBrand' src bin test` |
| A definition with context | `rg -n -C 2 'export function validateBrand' src` |
| Similar filenames | `fd -e ts brand` |
| A call expression | `ast-grep -p 'validateBrand($$$)' -l ts src` |
| Changes to that symbol | `git log -S'validateBrand' --oneline -- src` |
| Files in the committed tree | `git ls-tree -r --name-only HEAD -- src` |

If a tool is missing, inspect the corresponding tracked files with Git.
Check errors separately from an empty result.

## Follow the flow

Start at a public entry point and follow imports through the relevant branch.
Check whether a matching name is a re-export, fixture, comment or call.
For indirect registration, inspect the registry and the process that loads it.
For generated code, locate its input and the command that emits the file.

In SISO, trace a brand from `bin/siso-install.ts` through `src/check.ts`.
Run `node bin/siso-install.ts --check` and compare the count with the profiles.
A valid source file alone does not demonstrate it is visited by that command.

## Before claiming absence

Search previous names, aliases and alternate entry points.
Check excluded directories only where relevant and permitted.
A sparse checkout may omit a file present in the commit.
Bound any negative claim to the paths, revision and terms actually covered.

## Done means

Give the answer, the entry point and the decisive file and line.
Distinguish an observed execution from a plausible static path.
Name the smallest missing check when uncertainty affects a decision.
