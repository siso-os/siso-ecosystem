# siso-agent-stack

Cold-start entrypoint for this repository.

1. Read [AGENTS.stack.md](AGENTS.stack.md) for the portable skills, responsibility split (Bedrock = the search for perfect software: God Questions, answers, checks and code; agent-stack = judgment/tradeoffs), and handoff rules.
2. Read [REPO-MAP.md](REPO-MAP.md) for the CLI entrypoints (`siso-install`, `siso-showcase`, `siso-cockpit`) and skill/packet inventory.
3. Verify changes before committing:
   - `npm run check` (`node bin/siso-install.ts --check`)
   - `npm test` (`node --test`)
   - `python3 -m unittest discover -s test`

Do not inflate `AGENTS.stack.md` past its 2048-byte boot budget. Preserve user edits and keep private/client data off this repository.
