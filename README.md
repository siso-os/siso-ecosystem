# Bedrock

**Deterministic checks, sandboxes, formal cores, and standardized pack contracts that stop coding agents from shipping broken software.**

[![Eighteen small shops. All eighteen say their own tests pass. Then a stranger types somebody else's email address, and all eighteen turn red and show that person's orders. With Bedrock's check in the tests, five of five stay shut.](.github/assets/eighteen-shops.webp)](https://bedrock.sisolabs.space/#try)

We asked 18 AI agents to add sign-in to the same shop. All 18 reported passing tests. In every shop, a stranger could
see someone else's orders by typing their email address. When we put Bedrock's sign-in check in the test suite,
all five agents in the next group blocked that access.

[Watch the experiment](https://youtu.be/rwNWvQcKzP4) · [Try it yourself](https://bedrock.sisolabs.space/#try) ·
[Read the evidence for `S19-057`](corpus/strata/19-agents-at-work.json#L212) (one model, one shop, 23 December 2026).

## Why Bedrock exists

Prompt-only rules and self-written unit tests miss the bugs someone already paid to discover. Bedrock turns known
failure modes into executable checks, a network-less capability sandbox (`cap-box`), formally verified state cores
([`packages/formal`](packages/formal/catalog.ts)), and a standardized pack contract ([`packs/`](packs/business-starter/packs/index.ts)) so
coding agents cannot silently weaken a check, leak data, or double-charge a customer.

## What is inside

<!-- frontdoor-counts:start -->
Bedrock — live counts from disk (`node bin/siso.ts frontdoor-counts --check`; version in [package.json](package.json)):

| Held | Count | Source |
|---|---:|---|
| [Packages](packages) | 63 | `packages/` |
| [CLI commands](bin) | 67 | `bin/*.ts` (non-test) |
| [Proved cores](packages/formal/catalog.ts) & [gates](packages/gates/gates) | 15 cores, 10 gates | `packages/formal/*-core`, `packages/gates/gates/` |
| [Scars](SCARS.json) & [rules](rules.json) | 45 scars, 27 rules | `SCARS.json`, `rules.json` |
| [Mutants](mutants.json) | 311 | `mutants.json` (bugs tests must kill) |
| [Canon pillars](corpus/CANON-PILLARS.json) & [strata](corpus/strata) | 12 pillars, 21 strata | `corpus/CANON-PILLARS.json`, `corpus/strata/*.json` |
<!-- frontdoor-counts:end -->

## What it beats

Prose instructions rely on an agent remembering to follow them. Executable checks refuse broken code before it lands.
Measured on small projects (22–23 December 2026, [evidence](corpus/strata/19-agents-at-work.json) and [GOALS/BEDROCK.md](GOALS/BEDROCK.md)):

| Verification mode | Without Bedrock | With Bedrock |
|---|---|---|
| Advisory prose agents could query (`siso ask`) | 7 of 24 hard tickets right | 8 of 24 |
| Same knowledge enforced as a deterministic check | 7 of 24 | 19 of 24 |
| Deterministic check on an unseen project | 0 of 32 | 27 of 32 |
| Running sign-in & payment drills on live apps | 0 of 5 shops / sites | 5 of 5 |

## Try it in one minute

Requires Git and [Node.js 22.18+](package.json). Replace `../your-project` with your checkout path.
```sh
git clone https://github.com/siso-os/siso-ecosystem.git bedrock && cd bedrock
node bin/siso.ts ask "how do I stop charging a customer twice"
node bin/siso.ts drills ../your-project
node bin/siso.ts security ../your-project # what is unsafe in its code, keys and packages; no model, no network
```

`ask` returns evidence-linked guidance. `drills` runs sign-in and payment probes against your app; add it to your test
command so regressions fail the next build. [Agency OS](https://business-os.sisolabs.space/) uses Bedrock to gate regressions.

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

[See it in pictures](https://bedrock.sisolabs.space) · [What Bedrock is](GOALS/BEDROCK.md) · [Build on its code](GOALS/BUILD-ON-BEDROCK.md) ·
[Agent Kit](GOALS/AGENT-KIT.md) · [What is built and what is not](GOALS/INTENT.md) · [The map agents read](GOALS/SYSTEMS.md)

## Goal and benchmarks

**Goal:** the [perfect form of software](GOALS/BEDROCK.md). These are the deterministic bars we hold on every change:

| Benchmark | The bar | Measure it |
|---|---|---|
| A stranger cannot see another customer's orders ([evidence](corpus/strata/19-agents-at-work.json)) | the drill passes | `node bin/siso.ts drills ../your-project` |
| Every rule catches its planted fault | zero hard, zero soft findings | `npm run gates` |
| Every test, no cache | 0 failed, 0 skipped, 0 todo | `npm run test:cold` |
| Every static check & live README counts | all pass | `npm run verify` · `node bin/siso.ts frontdoor-counts --check` |
| Proofs are fresh before a push | receipts match the tree | `npm run verify:push` |

## The knowledge behind this

<!-- holdings:start -->
Counted 2026-12-28 by `engines/library/holdings.py` in [Great Library](https://github.com/siso-os/great-library).

| Collection | What it answers | Held today |
|---|---|---|
| [Bedrock's scars](https://github.com/siso-os/siso-ecosystem/blob/main/SCARS.json) | Mistakes already made, each turned into a lesson | 45 scars, 27 enforced rules |
| [God Questions](https://github.com/siso-os/great-library/tree/main/catalogs/god-questions) | What is still unsolved in engineering | 809 questions |
| [Frontier lab code](https://github.com/siso-os/great-library/tree/main/catalogs/frontier-labs) | What the best labs have published | 219 repositories |
| [Sit-on-top sources](https://github.com/siso-os/great-library/tree/main/catalogs/sit-on-top-atlas) | What to build on instead of rebuilding | 462 permissive sources |
| [Agent tools and lessons](https://agents.sisolabs.space/) | What works when agents do the work | 156 tools judged, 62 answers |
| [Engineers' and founders' talks](https://source.sisolabs.space/) | What they said, linked to the second | 1,767 talks read into 127,336 quoted points |
| [Lauren Tan's talks](https://source.sisolabs.space/p/poteto/) | How to run large teams of coding agents | 12 talks, 1,125 points |
<!-- holdings:end -->

## Work on Bedrock itself

Node >= 22.18 runs every `.ts` file directly. No build step, no runtime dependency.
```sh
npm ci --ignore-scripts && npm rebuild @ast-grep/cli
npm run verify && npm run gates  # cached static checks and Trust Tier T3
npm test                          # changed suites, or npm run test:cold for all
node bin/siso.ts ci-bench --repo . --with-actions --save baseline.json --html ci.html
node bin/siso.ts ci-bench --repos ../a,../b --coverage --vs-oss # who has a baseline, and the gap to ruff, vitest and four more; --require-coverage fails on a gap
node bin/siso.ts ci-bench --repo . --coverage-file coverage/lcov.info --mutation-summary kills.json --github-summary # power score, 0 to 100; as a GitHub Action: see action.yml
node bin/siso.ts ci-costs --repo . --shards 8 --write <test-logs...> # update test-costs.json & report LPT shard skew
```
Full CI probes use Bubblewrap, GNU time, and timeout; optional checks use actionlint, shellcheck, gitleaks, PostgreSQL 16,
Docker, restic, and sqlite3. See [the kit guide](packages/kit/README.md#the-crucible) to run the engine on a product.

## What is in the box

| Job | Where |
|---|---|
| Parse untrusted input, redact logs, integer money, retry budgets | `packages/contract` |
| Gates, planted-fault proofs, and consumer app checks | `packages/gates`, `packages/scan`, `packages/teeth`, `packages/app-checks` |
| Cached tests (skips are red), mutants, receipts, formal cores | `packages/testloop`, `packages/truth`, `packages/formal` |
| Stamp a repo, standardize packs, keep kits in step | `packages/kit`, `packages/agent-kit`, `packs/` |
| Postgres grants/types, deploy, cap-box sandbox, shadow diff | `packages/db`, `packages/deploy`, `packages/host`, `packages/shadow` |
| Deterministic healing, UI/API locks, agent hooks, corpus | `packages/healer`, `packages/ui-verify`, `.agents/hooks`, `skills/`, `corpus/` |

Root JSON files are the ledgers. [`AGENTS.md`](AGENTS.md) is the agent's first page.

## Put Bedrock's kit in your own repo

`node bin/siso-kit.ts init ../my-app --name my-app` stamps checks, hooks, and agent files ([kit guide](packages/kit/README.md),
[basics workflow](packages/ci/README.md#basics-for-any-repository), [consumer checks](bin/README.md), [app-checks](packages/app-checks/index.ts)).
```sh
node bin/siso-provenance.ts --strict-unclassified --map provenance.json README.md LICENSE
node bin/siso-check.ts --repo ../your-project --require-scars --only old-bugs
```

## License

MIT, see [LICENSE](LICENSE). Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-ecosystem)
