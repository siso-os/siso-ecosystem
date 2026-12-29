# Bedrock

**What the world has learned about how software breaks, turned into checks you can run on your own project.**

[![Eighteen small shops. All eighteen say their own tests pass. Then a stranger types somebody else's email address, and all eighteen turn red and show that person's orders. With Bedrock's check in the tests, five of five stay shut.](.github/assets/eighteen-shops.webp)](https://bedrock.sisolabs.space/#try)

We asked 18 AI agents to add sign-in to the same shop. All 18 reported passing tests. In every shop, a stranger could
see someone else's orders by typing their email address. When we put Bedrock's sign-in check in the test suite,
all five agents in the next group blocked that access.

[Watch the experiment](https://youtu.be/rwNWvQcKzP4) · [Try it yourself](https://bedrock.sisolabs.space/#try) ·
[Read the evidence for `S19-057`](corpus/strata/19-agents-at-work.json#L212) (one model, one shop, 23 December 2026).

<!-- video: the eighteen shops, then the fix, goes here -->
## Why it exists

A test suite only tests what somebody thought of. Most of what goes wrong has gone wrong somewhere before. Bedrock keeps
those mistakes, and a check for each one it can stop, so the next project starts where the last one finished.

**The aim:** every known way software breaks, from every source worth reading, with a check or a proven part that stops it.
We are not there. What we hold is counted below.

## What is inside

Counted 2026-12-28. Run the command for today's figure.

| Held | Count | Count it yourself |
|---|---:|---|
| [Scars](SCARS.json): past mistakes, each with its guard | 45 | `node -p "require('./SCARS.json').scars.length"` |
| [Rules](rules.json): each with a gate and a planted fault it must catch | 27 | `node -p "require('./rules.json').rules.length"` |
| [Mutants](mutants.json): deliberate bugs the tests must kill | 311 | `node -p "require('./mutants.json').mutants.length"` |
| [Packages](packages): the engines, with the main ones under [What is in the box](#what-is-in-the-box) | 59 | `ls packages \| wc -l` |
| [Knowledge layers](corpus/strata): graded sources and what they taught | 21 | `ls corpus/strata/*.json \| wc -l` |

## Try it in one minute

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

[See it in pictures](https://bedrock.sisolabs.space) · [What Bedrock is](GOALS/BEDROCK.md) · [Build on its code](GOALS/BUILD-ON-BEDROCK.md) ·
[Agent Kit](GOALS/AGENT-KIT.md) · [What is built and what is not](GOALS/INTENT.md) · [The map agents read](GOALS/SYSTEMS.md)

## Goal and benchmarks

**Goal:** the [perfect form of software](GOALS/BEDROCK.md). It is never reached. These are the bars we hold on the way.

| Benchmark | The bar | Measure it |
|---|---|---|
| A stranger cannot see another customer's orders ([evidence](corpus/strata/19-agents-at-work.json)) | the drill passes | `node bin/siso.ts drills ../your-project` |
| Every rule catches its planted fault | zero hard, zero soft findings | `npm run gates` |
| Every test, no cache | 0 failed, 0 skipped, 0 todo | `npm run test:cold` |
| Every static check | all pass | `npm run verify` |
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
node bin/siso.ts ci-bench --repo . --with-actions --save baseline.json --html ci.html # ranked cut plan
node bin/siso.ts ci-bench --repos ../one,../two --concurrency 4 --mode full --runs 5 --otel-out spans.jsonl # 1–8 workers, default 4
node bin/siso.ts ci-bench --repo . --mode fast --write-baseline && git add .github/ci-bench.baseline.json # commit for the ci-fast.yml ratchet
```
Full CI benchmarks run trusted probes in a temporary Linux copy with Bubblewrap, GNU time and timeout (20s per check).
Other checks need actionlint, shellcheck, gitleaks, PostgreSQL 16 (PG_BIN), Docker with postgres:18-bookworm, restic and sqlite3.
See [the kit guide](packages/kit/README.md#the-crucible) to run the engine on a real product.

## What is in the box

| Job | Where |
|---|---|
| Parse untrusted input, redact logs, budget retries | `packages/contract` |
| Gates, and proof that each rule bites; checks on your app | `packages/gates`, `packages/scan`, `packages/teeth`, `packages/app-checks` |
| Cached tests that treat a skip as red; mutants and receipts | `packages/testloop`, `packages/truth` |
| Stamp a repo and keep it in step | `packages/kit`, `packages/agent-kit` |
| Database grants and types read from Postgres | `packages/db` |
| Deploy, sandbox, chaos drills, shadow diff | `packages/deploy`, `packages/host`, `packages/shadow` |
| Fix small mistakes without a model | `packages/healer` |
| Proofs for release, ledger, shards, backoff, approvals | `packages/formal` |
| UI and API locks (`siso-ui`, loopback or DEV only) | `packages/ui-verify` |
| Agent guards, skills and command-line tools | `.agents/hooks`, `skills/`, `bin/` |
| Graded sources and distilled canon | `corpus/` |

The root JSON files are the ledgers. [`AGENTS.md`](AGENTS.md) is the agent's first page.

## Put Bedrock's kit in your own repo

`node bin/siso-kit.ts init ../my-app --name my-app` stamps a new repo with the checks, the hooks and the agent files.
Keeping it in step, upgrades and migrations are in [the kit guide](packages/kit/README.md).
Any repository can use [the basics workflow](packages/ci/README.md#basics-for-any-repository). See [consumer checks](bin/README.md) for `siso-canary-trial`, `verify-routes`, `node bin/siso.ts audit --help` and `siso-bedrock-mcp`.

Before a public release, map each path in `provenance.json` to `public-clean`, `client-derived` or `internal-ops`.
Ask your app about ten common mistakes with `@siso/ecosystem/app-checks` ([what each takes](packages/app-checks/index.ts)); list a
repo's past bugs worth carrying here with `packages/scar-promote/bin/siso-scar-promote.ts --repo <dir> --own <its/own/folder/>`.
To require regression tests, list past bugs in `SCARS.json` (`siso.scars/1`: `id`, `title`, `machineGuard`).
```sh
node bin/siso-provenance.ts --strict-unclassified --map provenance.json README.md LICENSE
node bin/siso-check.ts --repo ../your-project --require-scars --only old-bugs
```

## License

MIT, see [LICENSE](LICENSE).\
Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-ecosystem)
