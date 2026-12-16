# Moonshot Pack 13 (canary)

This directory holds a 12-row canary of the 260 Moonshot research candidates (MGQ-001 to MGQ-260), sampled across every frontier.
These candidates are separate from the active registry.
The full bank of 1,660 questions (1,080 Core, 260 Moonshot and 320 Pantheon) is stored in `sisodias/siso`
under `docs/spells-and-god-questions-2026-12-14/moonshot-1000x/`. It lives there because the full payload would breach this repository's 10 MiB cap.
`context.json` stores the `cheat_code` and `cliff` for each ID. A lookup joins the two files.
To read a row, run `node bin/siso.ts spell gq-lookup MGQ-001`.
To use the full bank, set `SISO_GOD_QUESTIONS_BANK=<dir>`, where `<dir>` contains `moonshot-questions.jsonl` and,
optionally, `context.json` and `pantheon-16-realms.jsonl` (PGQ-001 to PGQ-320). Any ID missing from that bank falls back to this canary.
Each falsifier specifies its exit codes: 0 if the hypothesis survives, 1 if it is falsified and 2 if the evidence is insufficient.
The test suite checks the records and their exit-code contracts. It does not run the proposed experiments.
