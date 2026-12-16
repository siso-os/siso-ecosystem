---
name: siso-stop-word-audit
description: Find why agents keep stopping to ask permission or hand the owner a command - collect the stops from transcripts, trace each one to the instruction line that caused it (AGENTS.md, CLAUDE.md, skills, ADRs), and replace scattered confirm-first wording with one standing authorization plus a short never-list. Use when agents stall, ask avoidable questions, or wait for a word that never needed to be given.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-stop-word-audit

In one measured audit, 72 of 72 agent stops traced to text we wrote, not to a tool or a guard. Fix the text first.
Evidence: atom S11-K09 and tombstone S11-T12 in
`$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json`.

## 1. Collect the stops (evidence before edits)

Point `TRANSCRIPTS` at the session logs you are allowed to read (JSONL or text). Count the stop shapes:

```sh
TRANSCRIPTS="${TRANSCRIPTS:?set to a transcript folder}"
grep -rhoEi "(should I|shall I|do you want me to|would you like me to|please run|run this command|waiting for your|before I proceed|let me know if you want)" \
  "$TRANSCRIPTS" | tr 'A-Z' 'a-z' | sort | uniq -c | sort -rn | head -20
```

Keep three to five real examples per shape with their session id. A stop with no example is a guess.

## 2. Find the instruction lines that cause them

```sh
FLEET="${FLEET:-$PWD}"
STOPS='confirm (first|before)|wait(ing)? for (the )?(owner|user|approval|sign-?off)|exact authori[sz]ation|ask (the user|before)|needs? (the owner.s|their) word|get approval|flag .* once before'
grep -rnEi "$STOPS" "$FLEET" --include='*.md' --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=siso-stop-word-audit
grep -rnEi "$STOPS" "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md" 2>/dev/null
```

Search every surface an agent reads: repo instruction files, skills, ADRs, the global brain file, hook messages.

## 3. Trace each stop to one line

| Stop shape | Example session | Source line (file:line) | Replacement |
|---|---|---|---|

A stop that traces to no line is a tool or platform check: route around it with a recoverable action (a branch,
a PR, an archive move, another tool). Never pass it to the owner as a command to run.

## 4. Rewrite once, centrally

1. One standing-authorization paragraph in the brain file: what goes ahead without asking (merges through a PR,
   deploys, actions on accounts the agents already hold, spend inside the budget), then reported with the result.
2. One short never-list: printing secrets, private data in git, messaging people as the owner, force-push, direct
   push to main, deleting instead of archiving.
3. Physical-only waits: a code sent to the owner's phone, their face on camera, a card beyond budget. One link,
   never a question.
4. Delete the scattered confirm-first lines; point older ADRs at the new paragraph.

## 5. Prove it

```sh
FLEET="${FLEET:-$PWD}"
grep -rnEic 'confirm (first|before)|exact authori[sz]ation|wait(ing)? for (the )?(owner|user)' "$FLEET" --include='*.md' \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=siso-stop-word-audit | awk -F: '$2>0' | wc -l
```

Target 0 outside the never-list. Re-run step 1 on the next week of transcripts: the counted shapes should drop.
Record before and after counts in the PR.

## Do not

- Widen a guard or remove the never-list to cut stops; the never-list is not the problem.
- Rewrite a third-party or client file; fix only instruction text you own.
- Quote people from transcripts in the PR; cite session ids.
