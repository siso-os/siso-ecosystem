# siso-ecosystem (Bedrock Kernel): commands, walls, layout

Node >= 22.18 runs `.ts` directly: no build step, zero runtime deps.
A mistake is fixed in the lowest layer that can stop it (type, lint rule, gate, test), never by adding prose here.

## Commands

Goal: `GOALS/BEDROCK.md`. Clients: `GOALS/BUILD-ON-BEDROCK.md`.
Start any task: `npm run ctx <slice>` -> edit -> `npm run check:fast -- <files>` -> `npm run verify`.

- `node bin/siso.ts <new|check|map|ask|store|cockpit|adopt|reality|spell|ship|x>`: entry to every CLI.
- `node bin/siso.ts ask "<question>" --also "<expert words>"`: what we know, or silence. Give the expert words.
- `npm ci`: pinned dev tools.
- `npm run ctx <slice>`: doors and tests.
- `npm run verify`: parallel checks with a tree cache.
- `npm run verify:push`: before main pushes. Checks fresh proofs, omits bench.
- `node bin/siso.ts ship`: refresh proofs and verify a commit. Enforcement changes certify in the merge queue.
- `node bin/siso.ts release <patch|minor>`: bump, metadata, stale receipts.
- `npm run check:fast -- <file>...`: typecheck, lint and ast-grep on those files, then sibling tests.
- `node --run typecheck:quick`: type errors in ms. `node bin/siso.ts types --proof`: Microsoft's compiler, which has the last word.
- `npm test`: changed suites. `npm run test:cold` runs all. Zero failed, skipped or todo.
- `npm run scaffold:slice <name> [--rubric]`: stamp API, core, tests, rubric.
- `npm run gates`: require Trust Tier T3. `npm run oss-check`: publish check with external `SISO_OSS_DENY_FILE`.
- `npm run prove`: prove features and mutants live.
- `npm run kit -- init|sync|doctor|laws <dir>`: stamp, sync and check `kit.lock`.
- `CRUCIBLE_REPO=<checkout> npm run crucible`: read-only cold run, 5 s budget. Use `test/crucible/preset.json` or `CRUCIBLE_CONFIG` [PRIMARY: test/crucible/crucible.test.ts].

## Walls

1. Import another slice only through its door: `index.ts` or `*.api.ts`. No cycles.
2. `*.core.ts` and `**/core/**` are pure: no wall clock, randomness or I/O.
3. Untrusted input becomes a branded type in `packages/contract`; JSON enters only via `parseJson`.
4. Money is integer minor units. Permissions are capabilities, never role names.
5. No suppressions, `.only`, skips, retries, fixed sleeps, `any` or non-null `!`.
6. Every row in `rules.json` names a gate and a planted fixture the gate must catch; `reviewBy` <= 90 days.
7. A feature is proven only by a fresh receipt whose inputs hash matches the tree.
8. Generated output goes to `.out/`, scratch to `scratch/`; both are gitignored.
9. No secret, credential, transcript or personal data in git, logs or test fixtures.
10. Tools enter via `packages/radar` (Track 1 live spike for 0-to-1 OSS CLIs; Track 2 A/B bench for replacements) and `packages/kit/toolchain.ts`.
11. Retries go through the contract's `retry()` (one layer, one budget); repeatable writes go through its `doOnce`.
12. Every check, sandbox and CI job runs with `TZ=UTC`; no submodules (the federated laws in `ECOSYSTEM.json`).

## Layout

- `packages/contract` typed parsers. `race`, `scan`, `gates`, `flywheel`, `truth`, `proved-skip`, `dst`, `formal` (Rattle).
- `packages/db`, `deploy`, `archive`, `ui-verify`, `screen-map`, `labs-gen`, `radar`, `god-questions`, `lint`.
- `packages/kit`, `teeth`, `testloop`, `ci`, `host`, `healer`, `shadow`, `fleet`, `edg`, `ui-recipes`, `packs`, `think`, `equiv`, `vaccines`, `evolve`, `approvals`, `hear-users`, `kb`, `docgc`, `cachelint`, `compiler`.
- `packages/code-grader`, `bench`, `vault`, `agent-kit`, `rewrite-gates`, `cockpit`, `store`, `compound`, `fix`, `knowledge`, `spells`, `engine`, `live-types`, `boundary-contract`, `scar-promote`, `blood-next`, `blood-tools`, `llm-fence`.
- `bin/` CLIs. `.agents/hooks/` guards. `skills/`, `evals/`. `test/crucible/`. Root JSON registries.

## Spells & Living God Questions

- Run `node bin/siso.ts spell validate` before `spell compile <target>`. Add `--verify` to check links and seals.
- Use `spell cast superintelligence general` for hard decisions.
- Send evidence via `spell echo` or `spell gq-echo`. Inspect `spell steward-check <id>`. Keep raw traces out of git.
