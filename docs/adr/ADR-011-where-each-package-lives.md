# ADR-011 · Where each of Bedrock's packages lives

Adopted 2026-12-25 (task T-365). The founder, 11 Dec: "Bedrock isn't the immune system." Bedrock is what helps us **build** the
best, non-slop code. Each package was asked the questions in `sisodias/siso` `agency/hq/direction/SYSTEMS.md`, "Where a
new thing goes", in that order. The first yes decides:

1. Would a software team with no business in sight need it? **Bedrock**: checks, rules for data and sign-in, tools for agents, small parts.
2. Would any business need it? **Business OS** (private, in `sisodias/siso`; ADR-010 keeps it out of `packs/`).
3. Would one trade or one country need it? **That pack**.
4. Would one client need it? **Their own folder.**

Machines (SISO OS, Disk OS), work (Task OS) and papers (Data OS) run the four and are none of them.

## Answer: 51 stay, 4 leave or merge, 2 lose one piece

### Leave or merge

| Package | Where it goes | Why | What the move waits on |
|---|---|---|---|
| `store` | Business OS, next to `packages/siso-blocks` | CRM, invoicing, commerce, booking, storefront, e-sign, timesheets, staff SSO, WhatsApp and support inboxes: any business needs them, and no software team does (2) | It imports `contract` 28 times, and nothing in `siso` imports Bedrock yet. It moves after OVERLAPS.md step 2, "join `siso` to Bedrock", lands, or it takes `contract`'s money types with it. `bin/siso.ts` and three tests import it here. |
| `packs` (industries) | `industries/cafe-ops`, `clinic-ops`, `law-firm-ops`, `retail-pos-ops` → `packages/siso-blocks/packs/<trade>` (3). `birth.ts`, `day-zero.ts`, `discovery-intake.ts` (`siso new --pack`) → Business OS beside `client-os` (2) | A trade's words, records and rules belong to that trade's pack. Starting a business system is Business OS | `pack-contract.ts` stays in Bedrock as the shared format, contract 2, made one on 23 Dec (OVERLAPS.md). Both sides check against it. `siso new` moves with `birth.ts`. |
| `cockpit` | One copy, merged with `packs/agent-stack/src/cockpit.ts` | It is a tool for agents, so it stays in Bedrock (1), but there are two copies. OVERLAPS.md kept both because each repo had to work on its own. Since #459 both are in this repo | #459 landing. Then its 4 importers point at one copy. |
| `knowledge` | To check: probably Data OS or World Graph | A compiled knowledge engine with world views. It answers "what do we know?", which is not how to build code | Its owner's word. Until then it stays. |

### Stay, but lose one piece

| Package | The piece | Where it goes |
|---|---|---|
| `host` | `bin/siso-disk.ts` (`siso-bedrock-disk`) | Disk OS, in its home `sisodias/siso` (ADR-010). Its probes of the machine a check runs on stay. |
| `fleet` | The RAM guard | Disk OS / SISO OS. Leaf worktree scopes, the merge train and preflight stay. |

### Stay in Bedrock (question 1: a software team with no business in sight needs it)

- **Checks and gates:** `cachelint`, `ci`, `code-grader`, `docgc`, `engine`, `fix`, `gates`, `healer`, `lint`, `live-types`,
  `proved-skip`, `rewrite-gates`, `scan`, `scar-promote`, `teeth`, `testloop`, `truth`, `vaccines`
- **Proof and testing:** `bench`, `dst`, `equiv`, `evolve`, `formal`, `harness`, `race`, `shadow`
- **Rules for data and sign-in, small parts:** `approvals`, `archive`, `boundary-contract`, `contract`, `db`, `edg`,
  `hear-users`, `trace-compile`, `ui-recipes`, `ui-verify`
- **Shipping code:** `deploy`, `kit`, `blood-next`, `compound`, `labs-gen`
- **Tools for agents:** `agent-kit`, `flywheel`, `god-questions`, `kb`, `radar`, `spells`, `think`, `vault`
- **Stay, minus one piece (above):** `fleet`, `host`

That is 49 + 2 = 51 stay; `store`, `packs`, `cockpit` and `knowledge` are the 4.

## Rules that follow

- A new package goes through the four questions before its first commit. "It is code" is not a yes to 1: `store` was code.
- A move keeps the package's tests and checks running where it lands, the way ui-bank and agent-stack moved into `packs/`.
- Moving code out of Bedrock (public) into Business OS (private) needs no sign-off. Moving it the other way follows
  SYSTEMS.md: what came from a client stays out until it is written again without them, or the founder says yes.
