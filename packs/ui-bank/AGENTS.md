# siso-ui-bank: commands, walls, layout

A `pack` (`ECOSYSTEM.role.json`): Design DNA, screen compiler, six organs, App Genome, MCP, gate, crucible.
Node >= 22.18 runs `.ts`. Zero runtime deps; dev tools exact-pinned.

## Commands

- `npm run verify`: laws + strict tsc + every non-Chrome test (0 failed, 0 skipped, 0 todo).
- `npm run build:examples`: compile `examples/*` into `.out/examples/` (HTML + sealed React .tsx).
- `npm run genome`: verify every example App Genome (`bin/genome.ts check|lock`).
- `npm run gate -- <path>`: gate, 31 rules UIB-01..31; `siso-ui-gate --self-test` = 11/11. `npm run mcp`.
- `npm run crucible:examples`: Chrome, `390/768/1440` in light/dark; sha256 seal, HMAC if `SISO_CRUCIBLE_KEY`.
- DNA v2 uses OKLCH + APCA. `node bin/ui-dna-extract.ts samples.json` emits a brand.
- `bin/ui-tournament.ts`: 50 variants in Chrome (`spells/ui-sorcery/SPELL.md`). Cold-Living 73-pair deck
  is synthetic; real deck pending.
- `SISO_OSS_DENY_FILE=<file> npm run laws` adds private terms.

## Walls

1. Cross packages via `index.ts` or pure `*.api.ts` doors only.
2. `*.core.ts` is pure: no clock, randomness, I/O or `node:` imports. I/O lives in `bin/` only.
3. Untrusted JSON enters via `parseJson` / `parseEdg` / `parseScreenSpec` / `parseBrandDna`; all fail closed.
   `edg.json` is Bedrock EDG v2. `packages/edg/spec.ts` is Bedrock's, kept in step by a job: fix it there
4. Money is integer minor units (`bigint`). Permissions are `entity:action` capabilities from EDG rules, never roles.
5. Every write declares a capability and `idempotent: true`; its request carries an `Idempotency-Key`.
6. Brand DNA that misses WCAG AA throws `ContrastViolationError`; never lower a threshold to pass.
7. No `any`, `!`, suppressions, `.only`/`.skip`, fixed sleeps or `useEffect` fetching.
8. Generic tenants only (`acme`, `atelier`, `clinic`, `roastery`). No secrets, no client data.
9. Generated output goes to `.out/` (gitignored). Never hand-edit a sealed `.tsx`: recompile its spec.
10. A crucible failure is fixed in organ/DNA/compiler source, never by loosening the crucible.

## Layout

- `contract`: money, fields, capabilities, idempotency, JSON, dates, text safety, pure SHA-256/HMAC.
- `dna`: brand or UI Hub look (`looks.json`) -> proven tokens -> CSS. `organs/<organ>`: state core + `render.core.ts`; `registry.core.ts`.
- `compiler`: EDG v2 + spec -> validate -> emit-html (`live`: a script; `shell.core.ts`) / emit-react (seal line 1).
- `shared`: canonical JSON, seals, module seals, GapReceipt. Evolution lives in Bedrock `evolve`, not here.
- `genome`: edg + brand + screens + modules.json (twin|live) + genome.lock; 85/15 escape ceiling.
- `mcp`: catalog from the organ registry; <=180-token query; real-compiler validation.
- `gate`: UIB-01..31. `crucible`: probe, judgement, receipt, UICrit, saliency (driver `bin/run-crucible.ts`).
- `examples/<app>`: edg, brand, data, modules, genome.lock, `screens/*.spec.json`.
- `test/`: one suite per package; `test/chrome/*.chrome.spec.ts` runs only under `crucible:examples`.
