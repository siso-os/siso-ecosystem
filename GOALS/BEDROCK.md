# What Bedrock is

**Bedrock is everything we know about building software, distilled so that agents can use it.** It covers the whole
subject, from the philosophy of a good design down to why one test runs slowly. The goal is to understand the
fundamentals of software development well enough that agents build enterprise-grade systems, and never repeat a mistake
that someone has already made and explained.

Shared code is one part of it, not the whole. [Build on Bedrock](BUILD-ON-BEDROCK.md) is the guide to that part.

## What belongs here

Anything that helps to design, build, test, run or reason about software. No topic is too abstract or too small. A
lesson earns its place by being true, having a source, and being useful in more than one project.

Lessons come from white papers, official documentation, books, talks, public debates, other teams' code, the way large
engineering organisations work, new tools, and whatever broke in our own projects.

| Subject | For example | Where it lives today |
|---|---|---|
| Philosophy and principles | How to decide, what to delete, when to trust a claim | `FIRST-PRINCIPLES-OS.md`, `corpus/CANON-PILLARS.json`, `GOD-QUESTIONS/` |
| Architecture | Module boundaries, one service or many, choice of stack | `STACK-DECISIONS.json`, `docs/adr/`, `layers.json` |
| Testing and proof | What a test must prove, flaky tests, planted bugs, formal methods | `packages/truth`, `packages/testloop`, `packages/dst`, `packages/formal` |
| Benchmarks and speed | How fast CI and builds can be, which tool wins on real work | `packages/bench`, `packages/radar`, `corpus/PHYSICS-BREAKERS.json` |
| CI and delivery | Merge queues, caching, releases, rollback | `packages/ci`, `packages/deploy`, `corpus/strata/12-harness-ci-and-ops-patterns.json` |
| Data and money | Migrations, ledgers, approvals, exactly-once writes | `packages/db`, `packages/contract`, `packages/approvals` |
| Security | Secrets, sandboxes, permissions | `.agents/hooks/`, `packages/host`, `rules.json` |
| Infrastructure and cost | Hosting, compute, free tiers, spend | `corpus/infra/` |
| Agents | Context, instructions, delegation, memory, evaluation | `packages/agent-kit`, `packages/harness`, `corpus/strata/13-agent-compute-and-context-physics.json` |
| Interfaces | Design rules, components, checking a real screen | `corpus/ui/`, `packages/ui-verify` |
| Business systems | What every business needs, and what each industry adds | `packages/packs`, `corpus/strata/10-harvested-industry-verticals.json` |
| Research and ideas | Papers, people worth following, open questions | `corpus/LAB-PAPERS-INDEX.json`, `corpus/PEOPLE-GRAPH.json`, `corpus/IMMORTAL-IDEAS.json` |
| What failed | Disproved claims and dead ends | `corpus/RETIRED-CLAIMS.json`, `corpus/SOURCES.json` |

A subject missing from this table is a gap to fill. It is not out of scope.

## The forms a lesson can take

| Form | What it does | Example |
|---|---|---|
| Check | A machine refuses the mistake | A migration that would lock a live table fails |
| Package or infrastructure | The right way is already built, so nobody rewrites it | The approvals module, the cached test runner |
| Decision or benchmark | A measured answer, with a date to look again | Which type checker to use, and why |
| Knowledge | A principle, a trade-off, a debate or an open question | When one service is better than many |

Use the strongest form the lesson can honestly take. Prose is a poor place for something a machine could refuse. Many
lessons can never be a check, though. A design trade-off belongs here as knowledge, and it counts just as much.

Where good engineers still disagree, keep both sides and say what evidence would settle it.

## How a lesson gets in

1. **Find it.** Read the primary source, or the real failure.
2. **Distil it.** One claim, its source, when it applies and when it does not. No client names or private data.
3. **Test it.** Try to break it, or measure it. Say plainly when it is only someone's claim.
4. **Place it.** Give it the strongest form it can take, under its subject.
5. **Send it out.** It has to reach the agents and projects that need it.
6. **Check it.** Did it prevent the mistake or speed up the work? Retire it when it is wrong or out of date.

## How it reaches the work

Knowledge that nobody meets at the right moment is not doing anything. There are three routes, and all three are needed.

| Route | What travels | State on 22 Dec 2026 |
|---|---|---|
| **Into the project** | Checks and packages, pinned in the project and upgraded by pull request | Works, for the projects that have adopted it: `bin/siso-kit.ts`, `bin/siso.ts adopt` |
| **On request** | Decisions, benchmarks and knowledge, when an agent asks a question | Built, but weak. `siso reason` and `siso query` search differently, and both miss answers that are here |
| **Back again** | New lessons from projects and research | By hand. Research can sit outside Bedrock without ever being distilled |

## How we know it is working

- An agent in any project can ask an ordinary software question and get our best answer with its source, or a plain
  "we do not know yet".
- A mistake made in one project does not happen in another.
- Given the same task and the same model, an agent with Bedrock makes fewer mistakes and finishes sooner than one
  without it. **This has not been measured yet.** It is the test of Bedrock as a whole.
- The shared code has its own measures in [Build on Bedrock](BUILD-ON-BEDROCK.md).
