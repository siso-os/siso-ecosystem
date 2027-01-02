# Bedrock Kernel (siso-ecosystem)

Node >= 22.18 runs `.ts` directly. No build or runtime dependencies.
Fix mistakes at the lowest layer that can stop them (type, lint, gate, test).

## Commands

Goal: `GOALS/BEDROCK.md`. Clients: `GOALS/BUILD-ON-BEDROCK.md`.
`npm run ctx <slice>` -> edit -> `npm run check:fast -- <files>` -> `npm run verify`.

- `node bin/siso.ts <new|check|map|ask|store|cockpit|adopt|reality|spell|ship|x>`: CLI.
- `node bin/siso.ts ask "<question>" --also "<expert words>"`: search the knowledge base.
- `npm ci` installs dev tools.
- `node bin/inspect-bedrock.ts`: rebuild `AGENTS.md` from `bin/inspect-bedrock/agents.in.md` and JSON; stage, then `--check`.
- `npm run ctx <slice>`: doors and tests.
- `npm run verify`: cached checks. `npm run verify:push`: proofs before pushing.
- `node bin/siso.ts ship`: refresh proofs and verify (the queue certifies).
- `node bin/siso.ts release <patch|minor>`: release.
- `npm run check:fast -- <file>...`: typecheck, lint, ast-grep, sibling tests, v2 gate, shape.
- `node --run typecheck:quick`: types.
- `npm test`: changed suites. `npm run test:cold` runs all. Zero failed, skipped or todo.
- `npm run scaffold:slice <name> [--rubric]`: stamp API, core, tests, rubric.
- `npm run gates`: require Trust Tier T3. `npm run oss-check`: publish check (`SISO_OSS_DENY_FILE`).
- `npm run prove`: prove features and mutants live.
- `npm run kit -- init|sync|doctor|laws <dir>`: stamp, sync and check `kit.lock`.
- `CRUCIBLE_REPO=<checkout> npm run crucible`: cold run, 5 s budget (`test/crucible/preset.json` or `CRUCIBLE_CONFIG`) [PRIMARY: test/crucible/crucible.test.ts].

## Walls

1. Import another slice only through its door: `index.ts` or `*.api.ts`. No cycles.
2. `*.core.ts` and `**/core/**` are pure: no wall clock, randomness or I/O.
3. Untrusted input becomes a branded type in `packages/contract`. JSON enters only via `parseJson`.
4. Money is integer minor units. Permissions are capabilities, never role names.
5. No suppressions, `.only`, skips, retries, fixed sleeps, `any` or non-null `!`.
6. Every row in `rules.json` names a gate and a planted fixture the gate must catch; `reviewBy` <= 90 days.
7. A feature is proven only by a fresh receipt whose inputs hash matches the tree.
8. Build output goes to `.out/` and scratch to `scratch/`. Both are gitignored.
9. No secret, credential, transcript or personal data in git, logs or test fixtures.
10. Tools enter via `packages/radar` (Track 1 OSS CLIs; Track 2 A/B bench) and `packages/kit/toolchain.ts`.
11. Retries use contract `retry()`; repeatable writes use `doOnce`.
12. Checks, sandboxes and CI run with `TZ=UTC`; no submodules (`ECOSYSTEM.json`).

## Layout

- `packages/` contains `agent-kit` `app` `app-checks` `approvals` `archive` `arena` `bench` `blood-tools` `boundary-contract` `cachelint` `ci` `cockpit` `code-grader` `comms-gate` `compiler` `compliance-os` `compound` `contract` `db` `deploy` `docgc` `dst` `edg` `engine` `equiv` `evolve` `finops-os` `fix` `fleet` `flywheel` `formal` `formal-lean` `gates` `god-questions` `healer` `hear-users` `host` `identity-os` `kb` `kit` `knowledge` `labs-gen` `lint` `live-types` `llm-fence` `miner` `prove-fix` `race` `radar` `rewrite-gates` `scan` `scar-promote` `screen-check` `screen-map` `security-os` `send-wall` `shadow` `spells` `teeth` `testloop` `think` `trace-compile` `truth` `ui-recipes` `ui-verify` `usage-recorder` `vaccines` `vault` `wiring-gate`.
- `bin/` CLIs. `.agents/hooks/` guards. `skills/`, `evals/`. `test/crucible/`. Root JSON.

## Spells and God Questions

- Run `node bin/siso.ts spell validate` before `spell compile <target>` (`--verify` checks links/seals); `spell cast superintelligence general` for hard calls.
- Send evidence via `spell echo` or `spell gq-echo`; inspect `spell steward-check <id>`.
