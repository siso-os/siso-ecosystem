# Founder intent, distilled

Each row is something the founder asked for that must survive context loss. Every row names the file or check that carries it, or says it is not wired yet. A row with no target is a wish, not an intent. Status words: `BUILT` (a check passes), `PARTIAL`, `NOT WIRED`.

| # | Intent | Status | Where it lives |
|---|---|---|---|
| 1 | Keep every agent's reasoning and transcripts safe off the laptop, without bloating agent boot context and without leaking a secret if the code is open sourced. | PARTIAL | A separate private vault repo for sanitised, secret-scanned transcripts and research exists and is seeded (`packages/flywheel` `siso-vault`), but it has no remote yet: nothing is off the laptop until the owner creates one. This repo keeps the guard that stops secrets reaching a command (`.agents/hooks/live-and-secret-guard.sh`) and `bin/siso-oss-check.ts`, which keeps private names out of it. |
| 2 | Build the architecture kit fresh, prove it on Acme, then use it to clean the older repos. | PARTIAL | `CRUCIBLE_REPO=<checkout> npm run crucible` runs the gates engine read-only on any real product checkout within its cold budget (generic preset `test/crucible/preset.json`); cleaning the older repos is next. |
| 3 | Use primary sources from the labs and the people behind the tools, not myths. | BUILT | `corpus/RETIRED-CLAIMS.json` fails any document that repeats a falsified claim. |
| 4 | An audit and a truth engine that cannot be gamed: planted bugs, no fake tiers. | BUILT | `packages/gates` (poteto-audit teeth run every `rules.json` gate on its fixture), `packages/truth` (mutants, receipts). |
| 5 | One docs generator, built on demand from the code, never committed; plus a benchmark radar that promotes a tool only on measured evidence. | BUILT | `packages/labs-gen`, `packages/radar`. |
| 6 | Versioned god questions with a doctrine, no unmeasured multipliers, no navel-gazing. | BUILT | `GOD-QUESTIONS/`, `packages/god-questions`, `bin/siso-unsourced-numbers.ts`. |
| 7 | A language and stack selector a non-developer founder and agents can both read, with a VPS, Cloudflare, Postgres 16 and cloud Spot machines as first-class targets, not Vercel. | BUILT | `STACK-DECISIONS.json`, checked by `bin/siso-stack.ts`. |
| 8 | A tracker of physical floors and the tools that break them, each with a measured receipt. | BUILT | `packages/radar/{candidates,benchmarks,floors}.json`, `corpus/PHYSICS-BREAKERS.json`. |
| 9 | A first-principles operating system, a battleground for assumptions, and a short-lived-notes garbage collector. | BUILT | `FIRST-PRINCIPLES-OS.md`, `ASSUMPTIONS.json`, `DOC-GC-POLICY.json`. |
| 10 | Agents must know which source is truth and which is chatter, and orient cold in a few reads. | BUILT | The token hierarchy is in `FIRST-PRINCIPLES-OS.md`; `test/boot-reads.test.ts` holds the cold boot to three reads (CLAUDE.md with its includes, then `npm run ctx <slice>`) and fails when a package or command goes unnamed. |
| 11 | A token engine that compounds value and never rewards clutter. | PARTIAL | `packages/flywheel` (next-work router, curator gate, vault); ablation and calibration in `packages/god-questions`. |
| 12 | Three layers: software physics, reusable business packs, client domains. | PARTIAL | `layers.json` declares the layers inside this repo; the business packs come after Acme. |
| 13 | A clean rebuild of Acme as a modular monolith that keeps the good code and replaces the slop, with LIVE frozen until every oracle and a real-night burn-in pass. | PARTIAL | The rebuild has its own private repo, local only, importing this kit by version; its first phase is done. Product lessons live in the private vault, never in this repo. |
| 14 | Four agency multipliers later: instant warm dev boxes, a fast client-zero-to-production factory, a zero-trust egress sidecar and a cost-per-accepted-change metric. | NOT WIRED | Sequenced after the first release. Recorded only. |
| 15 | A free-tier hardware stack, small local micro-models and token-cutting commands, plus lint rules harvested from elite engineering orgs. | PARTIAL | `STACK-DECISIONS.json#D11` ($0 free-tier stack), `#D13` (micro-models, measured under a RAM cap), `bin/siso-ctx.ts`, `bin/siso-scaffold-slice.ts`, `bin/siso-check.ts`, `bin/siso-log-extract.ts`, `corpus/ELITE-ORG-RULES.json` and its rules in `packages/lint`. |
| 16 | Templates for a module and a slice, each with a rubric that says what done means. | PARTIAL | `npm run scaffold:slice <name> --rubric` stamps a slice and its `RUBRIC.md` (every line a command); a module template is not built. |
| 17 | Ready UI recipes: a UI hub, shadcn components and Better Auth sign-in. | NOT WIRED | Picks only (`STACK-DECISIONS.json#D02`, `#D03`); no runnable recipe, scaffold or test yet. |
| 18 | Open-source ready with zero secrets, zero private names and no R2 dependency. | BUILT | `npm run oss-check` scans the tree and its history (private-term list outside the repo via `SISO_OSS_DENY_FILE`); MIT `LICENSE`; releases come from git tags, never a bucket. |
| 19 | No wasted CI minutes. | BUILT | `.github/workflows/verify.yml`: a fast pull-request job, the heavy job only on main, on demand and weekly; path filters and cancel-in-progress; `packages/teeth/workflow-and-lint-lock.ts` holds it there. |
| 20 | Rules and skills that update themselves from evidence. | NOT WIRED | Next. `packages/flywheel` and `packages/radar` promote on evidence, but nothing rewrites `rules.json` or `skills/` on its own. |
| 21 | Type-aware lint at the strictest level the tools allow. | PARTIAL | `packages/lint/oxlint.typeaware.json` runs in verify; next: `no-unsafe-type-assertion` and `no-unnecessary-type-parameters`, held back until the tree is clean under them. |
| 22 | Part of row 23: Bedrock includes a set of code packages reused across clients, infrastructure and products. Each client improves the packages, and every client gets the better version. | PARTIAL | `GOALS/BUILD-ON-BEDROCK.md` is the guide. Creating a client (`bin/siso-new.ts`) and copying checks in (`packages/kit/adopt.ts`) work. Not wired: taking money, permissions or the ledger into a client, a gate for shared code, and any block with a client (`corpus/store/starter-25-blocks.json`). |
| 23 | Bedrock is the search for the perfect form of software. Every problem in software sits on one map, from the God Questions down, with its ideal answer, the best answer today, the proof and the gap. Papers, philosophy, debates, inventions and our own failures feed it. It is never finished, and it gets better as it is used and as models get smarter. | PARTIAL | `GOALS/BEDROCK.md` holds the purpose and what exists. Not wired: God Questions linked to problems and answers, a live problem map (the engine is `packages/think/problem-graph.core.ts`), one search over everything, delivery to every agent, and a test of agents with and without Bedrock. |

## Scale & leverage principle

Two-way-door OSS capabilities (`packages/kit/toolchain.ts` and Track-1 `packages/radar` spikes) ship as soon as a live loopback/fixture spike proves real value and clean rollback. One-way doors (LIVE, money, auth, migrations, secrets) stay strictly proven on real artifacts. Never stall reversible leverage behind freeze holds or unrelated deletion quotas.

## Walls that never move

- Acme LIVE is frozen and read-only until the owner lifts it; DEV is where work ships.
- No secret, credential, transcript or client data is committed or printed.
- A person's real data stays on that person's machines.
- Pause for the founder only for a physical step, money, or a message sent as them.
