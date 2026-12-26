# Bedrock

Bedrock turns bugs that slipped past a test suite into checks you can run on your own project.

[![Eighteen small shops. All eighteen say their own tests pass. Then a stranger types somebody else's email address, and all eighteen turn red and show that person's orders. With Bedrock's check in the tests, five of five stay shut.](.github/assets/eighteen-shops.webp)](https://bedrock.sisolabs.space/#try)

We asked 18 AI agents to add sign-in to the same shop. All 18 reported passing tests. In every shop, a stranger could
see someone else's orders by typing their email address. When we put Bedrock's sign-in check in the test suite,
all five agents in the next group blocked that access.

[Watch the experiment](https://youtu.be/rwNWvQcKzP4) · [Try it yourself](https://bedrock.sisolabs.space/#try) ·
[Read the evidence for `S19-057`](corpus/strata/19-agents-at-work.json#L212) (one model, one shop, 23 December 2026).

## Try it

You need Git and [Node.js 22.18 or newer](package.json). Replace `../your-project` with the path to your checkout.

```sh
git clone https://github.com/siso-os/siso-ecosystem.git bedrock && cd bedrock
node bin/siso.ts ask "how do I stop charging a customer twice"
node bin/siso.ts drills ../your-project
```

`ask` explains what has worked and links to the evidence. `drills` checks sign-in and payments where they apply.
Add the drill to your project's test command so the same mistake fails the next build.

[Agency OS](https://business-os.sisolabs.space/) uses Bedrock's checks to catch regressions in the software it builds for businesses.

<!-- siso-bigger:start siso-ecosystem. Written by bigger.py from bigger.json in SISO's platform repo. Edit it there, not here. -->
## The bigger picture

<a href="https://www.sisolabs.space/ecosystem/zoom/#siso-ecosystem"><picture><source media="(max-width: 600px)" srcset="https://www.sisolabs.space/ecosystem/zoom/siso-ecosystem-phone.svg"><img src="https://www.sisolabs.space/ecosystem/zoom/siso-ecosystem.svg" width="820" alt="A slow zoom out from Bedrock, to the part of SISO it belongs to, to all seven parts, to every kind of business."></picture></a>

Agents are going to run a lot of the world's businesses. They'll need software that's right, tools they can trust, and somewhere to look things up. We build those parts, in the open where we can, and each one makes the others better. The aim: any business says how it works, and gets a system of its own.

| | Bedrock |
|---|---|
| **Where it fits** | One of the seven parts we build with. Bedrock makes the software good. |
| **Today** | 126 hard questions about software, the best answer we have to each, and checks that refuse the mistakes. |
| **At 100 times the size** | Every team's mistakes land in one place, so a bug that hurts one project is blocked in all the others. |
| **The impossible job** | Software with no mistake in it that anybody has made before. |

The last two rows are where we're heading, not what it does yet. [See how all the parts fit together](https://www.sisolabs.space/ecosystem/).
<!-- siso-bigger:end -->

## Where to go next

| You want | Go to |
|---|---|
| To see it, with pictures | [bedrock.sisolabs.space](https://bedrock.sisolabs.space) |
| What Bedrock is, and every question on its map | [What Bedrock is](GOALS/BEDROCK.md) |
| To build a product on its code | [Build on Bedrock](GOALS/BUILD-ON-BEDROCK.md) |
| The same idea for the agents that do the work | [What Agent Kit is](GOALS/AGENT-KIT.md) |
| How it fits with everything else we make | [The big picture](https://www.sisolabs.space/ecosystem/), or [the map agents read](GOALS/SYSTEMS.md) |

## Why we make it

The shop's tests never tried signing in as someone else. When we find a gap like that, we write a check,
put the bug back to prove the check catches it, and share it with other projects.

## Work on Bedrock itself

Node >= 22.18 runs every `.ts` file directly (type stripping). There is no build step and no runtime dependency;
`npm ci` installs only exact-pinned dev tools (TypeScript 7 to check with and 6 to call, oxlint, ast-grep, knip).

```sh
npm ci --ignore-scripts && npm rebuild @ast-grep/cli
npm run verify        # every static wall in parallel; an unchanged tree is answered from the gate cache
npm test              # warm: only suites whose inputs changed; green only with 0 failed, 0 skipped, 0 todo
npm run test:cold     # every suite, no cache
npm run gates         # the gates engine on this repo: Trust Tier T3 (0 hard, 0 soft) or exit 1
```

Host tools some checks need (each one missing is a failing step, never a skip): `actionlint`, `shellcheck`,
`gitleaks`, `bwrap`, PostgreSQL 16 binaries (`PG_BIN`), Docker with `postgres:18-bookworm`, `restic`, `sqlite3`.

To run the engine on a real product, or to check a release before it goes public, see [the kit guide](packages/kit/README.md#the-crucible).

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
| `packages/formal` | Five rules proved in Rattle (release gate, ledger, shards, backoff, approvals), each program compared with the TypeScript that runs; `siso every-input` proves a function's contract for every input |
| `packages/truth` | Mutants, `prove` receipts, every-test-runs, scores |
| `packages/agent-kit` | Makes an agent's home from a template, upgrades it, and keeps one private store per owner. One tool of [Agent Kit](GOALS/AGENT-KIT.md) |
| `packages/ui-verify` | UI and API locks, and `siso-ui`: ARIA snapshot, exact-name click and same-origin GET on DEV or loopback only, with HAR record and replay that strips credentials |
| `.agents/hooks` | Agent guards: destructive commands, LIVE hosts and secrets, generated files, worktrees, silent hook skips |
| `corpus/` | Graded primary sources (`SOURCES.json`), thinkers (`PEOPLE-GRAPH.json`), physical floor breakers (`PHYSICS-BREAKERS.json`), and distilled philosophical/ExO 2.0 canon (`CANON-PILLARS.json`) |
| `skills/` | Machine-checked operating skills (`evals/verify-skills.ts`), including `siso-bedrock-owner` (cross-repo doctrine skills live solely in `siso-agent-stack`) |
| `bin/` | Repo CLIs: `siso-check`, `siso-oss-check`, `siso-doc-gc`, `siso-kb`, `siso-cache-lint`, `siso-log-extract`, `siso-kit-sync-safe` and more |

The root JSON files are the repo's own ledgers: `feature-map.json`, `mutants.json`, `rules.json`, `layers.json`,
`INVARIANTS.json`, `STACK-DECISIONS.json`, `ASSUMPTIONS.json` and `ECOSYSTEM.json`. `AGENTS.md` is the agent's
boot file; `GOALS/INTENT.md` says what is built, partial or not wired yet.

## Put Bedrock's kit in your own repo

`node bin/siso-kit.ts init ../my-app --name my-app` stamps a new repo with the checks, the hooks and the agent files.
Keeping it in step, upgrades and migrations are in [the kit guide](packages/kit/README.md).

For public releases, map paths in `provenance.json` to `public-clean`, `client-derived` or `internal-ops`.
Strict mode blocks files missing from the map. To require regression tests, record past bugs in `SCARS.json`
with schema `siso.scars/1` and a nonempty `scars` array. Each entry names an `id`, `title` and `machineGuard`.
The check runs the named `.test.ts` guards and fails if none are available.

```sh
node bin/siso-provenance.ts --strict-unclassified --map provenance.json README.md LICENSE
node bin/siso-check.ts --repo ../your-project --require-scars --only old-bugs
```

## Agent CLIs

- `siso-ui snapshot|aria-click|api-get|screenshot|cut-off --url <page>`: looks at a built UI. Hosts other than loopback or
  `dev.<product domain>` are refused. `cut-off` refuses the page its data; `--aside <css>`
  leaves out parts it shares with other sites. It needs only a Chrome, and also reads `SISO_OWN_SITES`.
- `siso-log-extract [--file log]`: cuts a long log to its failure window (<= 8 KB) and spills the full log to a named
  file. `.agents/hooks/tool-output-cap.ts` is the same cut as an opt-in `PostToolUse` hook for `Bash`; it is not in the
  stamped `.claude/settings.json`, because the host may ignore `updatedToolOutput`.
- `sql-typegen --queries q.json --out types.ts --socket-dir <dir>`: row and parameter types from a live Postgres.

## CI

`.github/workflows/verify.yml` runs on two clocks. A pull request gets the fast job (typecheck, oxlint, ast-grep,
gates). A push to `main`, a manual dispatch and a weekly schedule run the heavy job: every test cold, the rules proved
in Rattle and a live re-proof of every receipt. Actions are pinned to commit SHAs, Node to an exact release, and runs on
the same ref cancel each other.

## Basics for any repository

Any repo, in any language, can call `.github/workflows/basics.yml` pinned to a commit: see [the CI guide](packages/ci/README.md#basics-for-any-repository).

## Versioning

The version is in `package.json`; a stamped repo records the bedrock version it was stamped from in `kit.lock`.

## License

MIT, see [LICENSE](LICENSE).\
Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-ecosystem)
