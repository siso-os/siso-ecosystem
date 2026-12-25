---
name: lounge-pulse
school: cantrip
tier: T0-cantrip
description: Single-call zero-token FTS5 query across Ideas Lounge SQLite, World Spellbook SQLite and God Questions JSONL.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# lounge-pulse

Deterministic T0-cantrip that queries Ideas Lounge, World Spellbook, and the God Questions atlas in one call using Node built-in SQLite FTS5 at 0 tokens.

## Cast

```sh
node src/forge/buttons/lounge-pulse.ts --topic "cantrip" --limit 5 --json
node src/forge/buttons/lounge-pulse.ts --topic "cantrip" --dry-run --json
node src/forge/buttons/lounge-pulse.ts --self-test
```

## Contract

- Exit 0: one or more vaults queried cleanly with strict JSON hits.
- Exit 75: missing topic, invalid limit, or all three vaults unreadable emits a `siso.deopt-packet/1` JSON packet.

## Counterspell

Run `node src/forge/buttons/lounge-pulse.ts --self-test` to verify SQLite FTS5 fixture queries pass exit 0 and missing vaults trigger exit 75.
