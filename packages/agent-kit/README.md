# agent-kit

Agent Kit is everything we know about agents, distilled so that every agent starts at its best and keeps getting better.
Read [What Agent Kit is](../../GOALS/AGENT-KIT.md) first. **This package is one tool in it:** the part that makes an
agent's home and looks after it.

| Command (`node bin/siso-agent-kit.ts ...`) | What it does |
|---|---|
| `spawn <agent.json>` | Makes an agent's home from a template in `templates/`. Add `--dry-run` to look first |
| `spawn <agent.json> --upgrade` | Brings template fixes to an existing home, and leaves files its agent has changed |
| `store <init\|put\|get\|list\|audit>` | One private store per owner: plan, corrections, decisions and more |
| `reason-check <card.json>` | Holds a decision to five questions |
| `release`, `release-check` | Pack this tool for a machine that has no checkout, and check the pack |

Skills are not copied from here. A project names the ones it wants in `kit.lock`
([ADR-007](../../docs/adr/ADR-007-one-kit-skills-by-name.md)), and they live in [`skills/`](../../skills).

[HANDOVER.md](HANDOVER.md) is a checklist for moving a live business system to a new owner. It is not about how agents
hand over work.
