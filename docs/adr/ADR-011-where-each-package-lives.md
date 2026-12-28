# ADR-011 · Where each of Bedrock's packages lives

> **Status: Superseded by [ADR-012](ADR-012-bedrock-two-kernels-three-artifacts.md) (2026-12-26).** Package placement, artifact boundaries, and the shrink-only import ratchet are now governed by ADR-012 and machine-verified via `artifacts.manifest.json`.

Adopted 2026-12-25 (task T-365). The founder, 11 Dec: "Bedrock isn't the immune system." Bedrock is what helps us **build** the
best, non-slop code. Each package was asked the questions in `sisodias/siso` `agency/hq/direction/SYSTEMS.md`, "Where a
new thing goes", in that order. The first yes decides:

1. Would a software team with no business in sight need it? **Bedrock**: checks, rules for data and sign-in, tools for agents, small parts.
2. Would any business need it? **Business OS** (private, in `sisodias/siso`; ADR-010 keeps it out of `packs/`).
3. Would one trade or one country need it? **That pack**.
4. Would one client need it? **Their own folder.**

Machines (SISO OS, Disk OS), work (Task OS) and papers (Data OS) run the four and are none of them.

## Answer: 52 stay (plus `cockpit` shim), 2 move to `packs/business-starter/`, 2 lose one piece

Amended 2026-12-25 (T-365): `store` and `packs` became public pack `packs/business-starter/` instead of waiting on a move to private Business OS — the join already exists via hash-locked copies (`siso adopt`), and public code stays public. Generic `resilience` guards stayed in `packages/contract/resilience/` (used by `scar-promote` and `contract` tests) and `horizontal-physics.ts` moved to `packages/contract/` (used by `packages/kit/adopt.ts`, which ships in the kit runtime tarball without `packs/`).

### Leave or merge

| Package | Where it goes | Why | Status |
|---|---|---|---|
| `store` | `packs/business-starter/store/` (public pack); `resilience/` stays in `packages/contract/resilience/` | CRM, invoicing, commerce, booking, storefront, e-sign, timesheets, staff SSO, WhatsApp and support inboxes are business starter code, not software-build tools (2). The two generic resilience guards (`egress-relay-guard`, `external-write-guard`) serve `scar-promote` and `contract`, so they stay in core | Moved 2026-12-25 (T-365). `bin/siso.ts` dynamically loads the pack and says plainly when `packs/` is absent. |
| `packs` | `packs/business-starter/packs/` (public pack); `horizontal-physics.ts` stays in `packages/contract/` | Trade packs (`cafe-ops`, `clinic-ops`, `law-firm-ops`, `retail-pos-ops`, `universal-starter`) and client birth (`birth.ts`, `day-zero.ts`, `discovery-intake.ts`) belong in the business starter pack. `horizontal-physics.ts` is grafted by `packages/kit/adopt.ts` (`business-core`), which ships in the runtime tarball without `packs/` | Moved 2026-12-25 (T-365). `bin/siso-new.ts` dynamically loads the pack and says plainly when `packs/` is absent. |
| `cockpit` | One copy, merged with `packs/agent-stack/src/cockpit.ts` | It is a tool for agents, so it stays in Bedrock (1), but there are two copies | Deduplicated 2026-12-25 (#487). Since 2026-12-28 the kit lives only in Agent OS; the four files the cockpit needs are in `packages/cockpit/kit/`, pinned by checksum. |
| `knowledge` | Stays in `packages/knowledge/` | `packages/kb/ask.ts` and `siso ask` run on its searcher, so it stays in core | Stays (T-365, 2026-12-25). |

### Stay, but lose one piece

| Package | The piece | Where it goes |
|---|---|---|
| `host` | `bin/siso-disk.ts` (`siso-bedrock-disk`) | Disk OS, with the `packs/disk-os` fold. Its probes of the machine a check runs on stay. |
| `fleet` | The RAM guard | Disk OS / SISO OS. Leaf worktree scopes, the merge train and preflight stay. |

### Stay in Bedrock (question 1: a software team with no business in sight needs it)

- **Checks and gates:** `cachelint`, `ci`, `code-grader`, `docgc`, `engine`, `fix`, `gates`, `healer`, `lint`, `live-types`,
  `proved-skip`, `rewrite-gates`, `scan`, `scar-promote`, `teeth`, `testloop`, `truth`, `vaccines`
- **Proof and testing:** `bench`, `dst`, `equiv`, `evolve`, `formal`, `harness`, `race`, `shadow`
- **Rules for data and sign-in, small parts:** `approvals`, `archive`, `boundary-contract`, `contract` (includes `resilience/` and `horizontal-physics.ts`), `db`, `edg`,
  `hear-users`, `trace-compile`, `ui-recipes`, `ui-verify`
- **Shipping code:** `deploy`, `kit`, `blood-next`, `compound`, `labs-gen`
- **Tools for agents:** `agent-kit`, `flywheel`, `god-questions`, `kb`, `knowledge`, `radar`, `spells`, `think`, `vault`
- **Stay, minus one piece (above):** `fleet`, `host`

That is 52 stay in `packages/` (18 + 8 + 10 + 5 + 9 + 2 = 52, including `knowledge`), plus `cockpit` as a re-export of its pinned Agent OS files (53 dirs total). `store` and `packs` live in `packs/business-starter/`.

## Rules that follow

- A new package goes through the four questions before its first commit. "It is code" is not a yes to 1: `store` was code.
- A move keeps the package's tests and checks running where it lands, the way ui-bank and agent-stack moved into `packs/`.
- Moving code out of Bedrock (public) into Business OS (private) needs no sign-off. Moving it the other way follows
  SYSTEMS.md: what came from a client stays out until it is written again without them, or the founder says yes.
