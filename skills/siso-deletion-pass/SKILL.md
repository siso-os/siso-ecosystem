---
name: siso-deletion-pass
description: Run a step-2 (delete before you simplify) deletion pass on a repo, skill set, test suite, hook set or job list - count every part before and after, make each part name its requirement owner (a dated request or a real caller), archive instead of delete, verify after each area, and only then automate a check that stops the count growing back. Use when simplifying a system, retiring duplicates, or before adding anything new to a crowded area.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-deletion-pass

Order is fixed: question, delete, simplify, accelerate, automate. Never automate a part you should have deleted.
Evidence: atom S11-K13 in `$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json` (20 of 216 skill
definitions were active; 43 invocations in 7 days across an estate of 463 skill names).

## 1. Count before you touch anything

```sh
FLEET="${FLEET:-$PWD}"
count() {
  printf '%s %s skills=%s instr_bytes=%s tests=%s bin=%s\n' "$(date -u +%FT%TZ)" "$1" \
    "$(find "$FLEET/skills" -name SKILL.md | wc -l | tr -d ' ')" \
    "$(cat "$FLEET/AGENTS.md" "$FLEET/CLAUDE.md" 2>/dev/null | wc -c | tr -d ' ')" \
    "$(git -C "$FLEET" ls-files '*.test.ts' | wc -l | tr -d ' ')" \
    "$(git -C "$FLEET" ls-files 'bin/*' | wc -l | tr -d ' ')"
}
count before | tee -a deletion-pass.log
```

Add the counters your area needs (hooks, launch agents, jobs, open tasks) before you start, not after.

## 2. Every part names its owner

For each part, write one line: part, owner, evidence. An owner is a dated request or a real caller found by search.
No owner, it goes.

```sh
FLEET="${FLEET:-$PWD}"
NAME="${NAME:?part to check}"
git -C "$FLEET" grep -n -e "$NAME" -- . ':!*.lock' | head -20
```

For code, `node bin/siso.ts connected --repo "$FLEET"` names what no running program uses, also when an index file lists it.

`git grep` searches every tracked file, including scripts with no extension; `--include` patterns skip those.
Check scars before removing a guard: a guard listed in `$FLEET/SCARS.json` goes only when its `safeToDeleteWhen`
condition holds.

## 3. Read before cutting

A fleet's index of "duplicates" is input; the verdict is yours. Open each candidate. Working loops are often
mislabelled as duplicates (a memory guard called redundant, a real fix called optional).

## 4. Delete reversibly, one area at a time

- Tracked files: `git rm` with the reason in the commit message; the history is the archive.
- Untracked or machine files: move to a dated archive folder and append one line to its MANIFEST: path, reason, owner
  search result.
- After each area, run the checks that area feeds (tests, the skill gate, the hook smoke test). A red check after
  a cut is the cut's fault until proven red on main too.

```sh
FLEET="${FLEET:-$PWD}"
node "$FLEET/evals/verify-skills.ts" "$FLEET"
count after | tee -a deletion-pass.log
```

## 5. Judge the pass

If you never add back about one part in ten, you did not delete enough. Put the before and after lines in the PR.

## 6. Only then automate

Add one check that keeps the number from growing back (a budget in a gate, a max count in a test). A budget with
no measured before and after is a guess.

## Do not

- Edit third-party or client code to make a cut.
- Delete what a scar still guards, or delete instead of archiving untracked files.
- Count lines removed as the result; count parts removed and checks still green.
