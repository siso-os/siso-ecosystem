---
name: code-search
school: divination
tier: T1-ritual
description: Find a symbol, its real callers or the decision behind it. Use when text matches may include fixtures, generated files or unused exports.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# code-search

A definition says where something is declared. A caller plus an executed path says whether it runs. State the question in those terms first.

## Scope

- Read the project entry instructions and its module map.
- Confirm revision, working tree and whether the checkout is sparse.
- Pick one distinctive term from an error, route, function or test.
- Keep customer identifiers and credentials out of commands and results.

## Smallest useful query

```sh
rg -l -F 'validateBrand' src bin test
rg -n -C 2 'export function validateBrand' src
fd -e ts brand
ast-grep -p 'validateBrand($$$)' -l ts src
git log -S'validateBrand' --oneline -- src
git ls-tree -r --name-only HEAD -- src
```

Missing tool: read the tracked files through Git. Treat a tool error separately from an empty result.

## Follow the flow

1. Start at a public entry point and follow imports down the relevant branch.
2. Classify each match as definition, re-export, fixture, comment or call.
3. Indirect registration: read the registry and the process that loads it.
4. Generated code: find its input and the command that emits it.

Example: trace a brand from `bin/siso-install.ts` through `src/check.ts`, run `node bin/siso-install.ts --check` and compare the count with the profiles. A valid source file does not prove that command visits it.

## Before claiming absence

Search old names, aliases and alternate entry points. A sparse checkout can omit a file that exists in the commit. Bound every negative claim to the paths, revision and terms actually covered.

## Counterspell

Falsifier: the cited caller cannot be reached from a real entry point, or an absence claim fails when the old name is searched. Exit 1 on either.

## Done means

Answer, entry point and the decisive file and line. Say whether execution was observed or the path is only plausible from static reading. Name the smallest missing check if it affects a decision.
