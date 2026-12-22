# siso-ecosystem (Bedrock Core Kernel + SISO Blocks + UI Layer + Cyto Cockpit + Corpus)

**Bedrock is the search for the perfect form of software.** If God handed down the code, finished and flawless, what
would it look like? Bedrock works backwards from there. It takes every problem in software, asks what the perfect answer
would be, finds the best answer anyone has today, and keeps closing the distance.

- **God Questions** are the biggest of those problems. They are never closed, only answered better.
- **The raw material is everything:** white papers, philosophy, first principles, debates, other teams' code, our mistakes.
- **Answers become real things:** checks that refuse a mistake for good, benchmarks, infrastructure, shared code, knowledge.
- **It compounds.** A better answer lifts everything built on it, and each stronger model attacks the questions again.

Read [What Bedrock is](GOALS/BEDROCK.md) first, then [Build on Bedrock](GOALS/BUILD-ON-BEDROCK.md) for the shared code.

**Agent Kit is the same idea for agents**: everything we know about making them capable. Start with
[What Agent Kit is](GOALS/AGENT-KIT.md).

Node >= 22.18 runs every `.ts` file directly (type stripping). There is no build step and no runtime dependency;
`npm ci` installs only exact-pinned dev tools (TypeScript and tsgo, oxlint, ast-grep, knip, Quint).

## Quick start

```sh
npm ci --ignore-scripts && npm rebuild @ast-grep/cli
npm run verify        # every static wall in parallel; an unchanged tree is answered from the gate cache
npm test              # warm: only suites whose inputs changed; green only with 0 failed, 0 skipped, 0 todo
npm run test:cold     # every suite, no cache
npm run gates         # the gates engine on this repo: Trust Tier T3 (0 hard, 0 soft) or exit 1
```

Host tools some checks need (each one missing is a failing step, never a skip): `actionlint`, `shellcheck`,
`gitleaks`, `bwrap`, PostgreSQL 16 binaries (`PG_BIN`), Docker with `postgres:18-bookworm`, `restic`, `sqlite3`.

## What is in the box

| Path | What it does |
|---|---|
| `packages/contract` | Branded types and parsers; `parseEnv` and a fail-closed log redactor; retry budget and wide events |
| `packages/scan` | One read-once scanner and lexer every other check shares |
| `packages/gates` | The gates engine: slice layout, float money, capability-not-role, forward-only migrations, retired claims, doc links, secrets, test hygiene, anchor locks, plus the v2 rules (layers, cycles, dead exports, LIVE hosts, unsourced numbers) |
| `packages/teeth` | Proof that each rule bites: planted fixtures, strict test assertion, anti-forgery for receipts, a SHA-256 lock on toolchain binaries |
| `packages/testloop` | `siso-test`: a cached, input-hashed test runner that treats a skip, a todo or an empty file as red |
| `packages/host` | Read-only tool and git probes, and `siso-cap-box`: a network-less bwrap sandbox whose only exit is a phantom-credential proxy on a Unix socket |
| `packages/kit` | `siso-kit`: stamp a new repo, keep it in step with `kit.lock`, and a doctor that re-renders every kit file; a ratchet codemod that brings a new lint rule in as a shrink-only baseline |
| `packages/db` | Grants matrix (pure, and live against `pg_roles`), a throwaway PG test cluster, a PREPARE check, and `sql-typegen`: query types read from Postgres over the wire (Parse/Describe, never executed) |
| `packages/deploy` | Pull-based deploy, a release gate, swarm-and-shadow, a bubblewrap sandbox, chaos drills, a loopback-only MediaMTX double |
| `packages/healer` | `siso-heal`: a zero-LLM PostToolUse healer (dead and duplicate imports, `.ts` extensions, `import type`, `fetch` timeouts) with a protected-path fence and atomic rollback |
| `packages/shadow` | `siso-shadow-diff`: a 3-way shadow diff that learns noise from two baseline answers, never masks status, money, authorization or error codes, and maps ids 1-to-1 |
| `packages/formal` | A Quint spec of the release gate, replayed against the TypeScript implementation |
| `packages/truth` | Mutants, `prove` receipts, every-test-runs, scores |
| `packages/agent-kit` | Makes an agent's home from a template, upgrades it, and keeps one private store per owner. One tool of [Agent Kit](GOALS/AGENT-KIT.md) |
| `packages/harness` | Agent-harness self-tests: a compaction canary for pinned invariants and trace replay of a policy change |
| `packages/ui-verify` | UI and API locks, and `siso-ui`: ARIA snapshot, exact-name click and same-origin GET on DEV or loopback only, with HAR record and replay that strips credentials |
| `.agents/hooks` | Agent guards: destructive commands, LIVE hosts and secrets, generated files, worktrees, silent hook skips |
| `corpus/` | Graded primary sources (`SOURCES.json`), thinkers (`PEOPLE-GRAPH.json`), physical floor breakers (`PHYSICS-BREAKERS.json`), and distilled philosophical/ExO 2.0 canon (`CANON-PILLARS.json`) |
| `skills/` | Machine-checked operating skills (`evals/verify-skills.ts`), including `siso-bedrock-owner` (cross-repo doctrine skills live solely in `siso-agent-stack`) |
| `bin/` | Repo CLIs: `siso-check`, `siso-oss-check`, `siso-doc-gc`, `siso-kb`, `siso-cache-lint`, `siso-log-extract`, `siso-kit-sync-safe` and more |

The root JSON files are the repo's own ledgers: `feature-map.json`, `mutants.json`, `rules.json`, `layers.json`,
`INVARIANTS.json`, `STACK-DECISIONS.json`, `ASSUMPTIONS.json` and `ECOSYSTEM.json`. `AGENTS.md` is the agent's
boot file; `GOALS/INTENT.md` says what is built, partial or not wired yet.

## Stamping a repo

```sh
node bin/siso-kit.ts init ../my-app --name my-app      # kit-owned files, kit.lock, MAP.md and gates.local.json
node bin/siso-kit.ts sync ../my-app --skills ui-hub     # one AGENTS.md line per kit skill; `skill` alone lists them
node bin/siso-kit.ts doctor ../my-app                   # every kit file byte-equal to its render, laws, gates at T3
node bin/siso-kit.ts verify ../my-app                   # typecheck, oxlint, doctor, then the tests
```

The kit owns `gates.config.json`; the repo owns `gates.local.json`, which is merged on top and may only add or
tighten (a key that would switch a check off is refused). The repo's map lives in its own `MAP.md`.

A product repo imports the library through package doors, never deep paths:

```ts
import { lintMigration, buildFrozenLedger, parseLockList } from '@siso/ecosystem/gates';
import { checkMatrix, pgRoleFindings, TempCluster, generateTypes } from '@siso/ecosystem/db';
import { replay, verifyPostCompaction } from '@siso/ecosystem/harness';
```

## Kit upgrades

```sh
node bin/siso-kit-sync-safe.ts ../my-app --kit .                                  # dry run: the exact diff and new rules, 0 bytes written
node bin/siso-kit-sync-safe.ts ../my-app --kit . --apply --verify-cmd "npm run verify" # on a PR branch; refused on main
node bin/siso-kit-sync-safe.ts check ../my-app --kit .                            # the baseline ratchet: a new hit is red
```

A rule the upgrade introduces (an optional `kit.rules.json` in the kit) has its existing hits recorded in
`.siso/sync-baseline.json`, which is committed and only shrinks. Every managed file is backed up first; a failed
verify restores each one byte for byte, and `recover` finishes a restore a crash interrupted. The stamped
`.gitignore` ignores `.siso/*` but keeps the baseline.

## Agent CLIs

- `siso-ui snapshot|aria-click|api-get|screenshot --url <page>`: looks at a built UI. Every host that is not loopback
  or `dev.<product domain>` is refused before any driver or request starts, and again on each redirect.
- `siso-log-extract [--file log]`: cuts a long log to its failure window (<= 8 KB) and spills the full log to a named
  file. `.agents/hooks/tool-output-cap.ts` is the same cut as an opt-in `PostToolUse` hook for `Bash`; it is not in the
  stamped `.claude/settings.json`, because the host may ignore `updatedToolOutput`.
- `sql-typegen --queries q.json --out types.ts --socket-dir <dir>`: row and parameter types from a live Postgres.

## Migrations

`migrations-forward` discovers every folder at or below a `migrations` directory, checks numbering, and lints each
file for previous-release safety (drops, renames, `SET NOT NULL`, blocking indexes, missing timeouts). Shipped
history can be frozen with `migrations.frozenLedger`: each file pinned by sha256 with the hits it shipped with, so
old files stay quiet while a new hit, or an edit to a shipped file, is red.

## The crucible

```sh
CRUCIBLE_REPO=/path/to/product npm run crucible
```

Runs the engine read-only on a real product checkout: each cold run inside its time budget, a second run from the
generated baseline green, a planted `SET NOT NULL` red, and the checkout's `git status` identical before and after.
The default preset (`test/crucible/preset.json`) holds only generic monorepo shapes; a product's own vocabulary goes
in a private preset passed with `CRUCIBLE_CONFIG`.

## Publishing

```sh
SISO_OSS_DENY_FILE=/private/deny.txt npm run oss-check
```

`siso-oss-check` scans the committed tree and every commit in history for secrets, personal paths, emails, large
files and a deny list of private names. The deny list is never in the repo: keep it with your private notes and pass
it by path.

## CI

`.github/workflows/verify.yml` runs on two clocks. A pull request gets the fast job (typecheck, oxlint, ast-grep,
gates). A push to `main`, a manual dispatch and a weekly schedule run the heavy job: every test cold, the Quint model
check and a live re-proof of every receipt. Actions are pinned to commit SHAs, Node to an exact release, and runs on
the same ref cancel each other.

## Basics for any repository

Any repo, in any language, can call `.github/workflows/basics.yml` pinned to a commit: see [the CI guide](packages/ci/README.md#basics-for-any-repository).

## Versioning

The version is in `package.json`; a stamped repo records the bedrock version it was stamped from in `kit.lock`.

## License

MIT, see [LICENSE](LICENSE).

<!-- siso-os:ask -->
---

Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-ecosystem)
<!-- /siso-os:ask -->
