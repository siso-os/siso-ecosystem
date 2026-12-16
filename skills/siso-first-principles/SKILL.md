---
name: siso-first-principles
description: Before a design or kit change, write a five-axiom reasoning card and pass reason-check; log every kit edit with evolve; keep your plan, corrections and decisions in your own owner store. Use for any decision you would have to defend later.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-first-principles

Reason in a card, not in prose. The machine checks the card; you answer the five questions.

## 1. The card

Answer each axiom in your own words, at least one full sentence each. `yes`, `n/a` or a pasted answer fails.

| Axiom | Question |
| --- | --- |
| AX-1 | Single source of truth: which one home, and which copy does this remove? |
| AX-2 | Live consumer and durability: who uses it today; does it survive a crash, restart and handoff? |
| AX-3 | Real-physics boundary: which real artifact (disk, process, network, clock) proves it? |
| AX-4 | Fail closed: on bad input or an unknown state, does it refuse? |
| AX-5 | Zero-token guard: which check or data keeps it true with no agent reading? |

```json
{ "problemInPlainEnglish": "...", "axiomsChecked": { "AX-1": "...", "AX-2": "...", "AX-3": "...", "AX-4": "...", "AX-5": "..." },
  "falsifier": "what result would prove this wrong", "zeroTokenGuard": "the check that keeps it true" }
```

```sh
node bin/siso-agent-kit.ts reason-check <card.json>   # exit 0 pass, 1 refused (each gap named)
```

## 2. Change the kit, then log why

Edit the file with your normal tools, then log it. A boot file over its cap (AGENTS.md or CLAUDE.md 4096 bytes,
SKILL.md 120 lines) is refused: move the detail into a gate or a doc.

```sh
node bin/siso-agent-kit.ts evolve --dir <kit> --who <agent-id> --target <rel-path> \
  --why "<plain English>" --evidence "<scar or receipt>" --falsifier "<what proves it wrong>" --rollback "<how to undo>"
node bin/siso-agent-kit.ts evolve-verify --dir <kit>   # chain intact, no file moved without an entry
```

## 3. Your own store

One directory per owner id (lowercase letters, digits, dashes). Slots: plan, corrections, failure-tree,
active-lanes, decisions. Tokens, passwords and emails are refused; another owner's file is never read.

```sh
node bin/siso-agent-kit.ts store init --root <dir> --owner <id>
node bin/siso-agent-kit.ts store put --root <dir> --owner <id> --slot corrections --stdin < <items.json>
node bin/siso-agent-kit.ts store get --root <dir> --owner <id> --slot plan
node bin/siso-agent-kit.ts store audit --root <dir>
```
