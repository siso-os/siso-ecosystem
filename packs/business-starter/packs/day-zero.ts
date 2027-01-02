// The Universal Day-0 kit every birth ships at commit #1, whatever the industry pack:
//   modules.json            siso.modules/2 starter bundle (ledger, auth-capabilities, audit-trail, support-inbox, approvals), twin mode
//   db/approvals.sql        one person asks, another says yes: the rules live in the business's own database (packages/app/approvals)
//   cockpit/*               client-owned roles.json + rendered T3 policy, Claude settings, Bifrost keys, upstream.lock
//   gates.config.json       prodEntrypoints, so wire-reachability and T4-REALITY run from the first commit
//   DISCOVERY-INTAKE.json   the 20-minute new-industry intake (pack's own, else the universal-starter default)
//   ui/design-dna.css       WCAG AA design tokens from the built-in ops DNA
//   test/day0.test.ts       client-owned Tier-A self-check (git, fs, SHA-256; no kit imports) run by package.json "test"
// The kit supplies the strict test runner, scripts and canonical gates config when it stamps these files.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRoles, renderCockpit, RENDERED_NAMES, ROLES_SCHEMA_ID, runExitDrill } from "../../../packages/think/cockpit/index.ts";
import { parseJson } from "../../../packages/contract/contract.api.ts";
import { hireBlock, loadCatalog } from "../store/index.ts";
import type { StoreCatalog } from "../store/index.ts";
import { emitDnaCss, OPS_DNA } from "../../../packages/ui-recipes/index.ts";
import { validateDiscoveryIntake } from "./discovery-intake.ts";
import { isRec } from "./pack-contract.ts";

/** Module id -> store block id. `auth-capabilities` is the catalog's capability-rbac block. */
export const STARTER_MODULES: readonly (readonly [string, string])[] = [
  ["ledger", "ledger"], ["auth-capabilities", "capability-rbac"], ["audit-trail", "audit-trail"], ["support-inbox", "support-inbox"],
  ["approvals", "approvals"],
];
export const STARTER_EXPORTS = { "./handler": "./edg/out/handler.ts", "./ui": "./ui/index.ts" };
export const PROD_ENTRYPOINTS: readonly string[] = Object.values(STARTER_EXPORTS).map((path) => path.slice(2));
const DEFAULT_INTAKE = fileURLToPath(new URL("./industries/universal-starter/discovery-intake.json", import.meta.url));
const DEFAULT_CATALOG = fileURLToPath(new URL("../../../corpus/store/starter-25-blocks.json", import.meta.url));
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
export const SELF_CHECK = "test/day0.test.ts";

const APPROVALS_SQL = readFileSync(new URL("../../../packages/app/approvals/approvals.pg.sql", import.meta.url), "utf8");
/** Runs in the client repo with plain `node --test`: it must never import the kit. */
const SELF_CHECK_SOURCE = readFileSync(new URL("./templates/day0.test.ts.tpl", import.meta.url), "utf8");

export interface DayZeroInputs { readonly intake: unknown; readonly catalog: StoreCatalog }

/** Reads the pack's discovery intake (or the universal default) and the store catalog, and validates the intake. */
export function loadDayZeroInputs(packDir: string, catalogPath: string | undefined, errs: string[]): DayZeroInputs | null {
  const intakePath = existsSync(join(packDir, "discovery-intake.json")) ? join(packDir, "discovery-intake.json") : DEFAULT_INTAKE;
  let catalog: StoreCatalog;
  let intake: unknown;
  try {
    catalog = loadCatalog(catalogPath ?? DEFAULT_CATALOG);
  } catch (e) {
    errs.push(`store catalog: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  try {
    intake = parseJson(readFileSync(intakePath, "utf8"));
  } catch (e) {
    errs.push(`discovery-intake.json: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  const knownBlocks = new Set(catalog.blocks.map((b) => b.id));
  const intakeErrs = validateDiscoveryIntake(intake, { knownBlocks }).map((e) => `discovery-intake.json: ${e}`);
  errs.push(...intakeErrs);
  return intakeErrs.length > 0 ? null : { intake, catalog };
}

const rolesFor = (client: string, dailyCapCents: number, monthlyCapCents: number): unknown => ({
  schema: ROLES_SCHEMA_ID, orgDisplayName: client, orgRepo: `${client}/agent-stack`, defaultTier: "S",
  seats: [
    { seatId: "seat-o1", tier: "O", dailyCapCents, monthlyCapCents, allowedDrivers: ["claude"], skillPacks: [], connectAllowed: false },
    { seatId: "seat-s1", tier: "S", dailyCapCents, monthlyCapCents, allowedDrivers: ["claude", "codex"], skillPacks: [], connectAllowed: false },
  ],
});

/** The Day-0 files, or every reason they cannot be produced. */
export interface DayZeroCaps { readonly daily: number; readonly monthly: number }

export function dayZeroFiles(client: string, caps: DayZeroCaps, inputs: DayZeroInputs, errs: string[]): Map<string, string> {
  const files = new Map<string, string>();
  try {
    const modules = STARTER_MODULES.map(([id, block]) => ({ ...hireBlock(inputs.catalog, block, "twin"), id }));
    files.set("modules.json", json({ schema: "siso.modules/2", modules }));
  } catch (e) {
    errs.push(`modules.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  const rolesText = json(rolesFor(client, caps.daily, caps.monthly));
  const parsed = parseRoles(rolesText);
  if (!parsed.ok) errs.push(...parsed.errors.map((e) => `cockpit/roles.json: ${e}`));
  else {
    const rendered = renderCockpit(parsed.roles);
    const drill = runExitDrill(rendered, rolesText);
    if (!drill.pass || drill.sisoRuntimeDeps !== 0) errs.push(...drill.failures.map((f) => `cockpit exit drill: ${f}`));
    files.set("cockpit/roles.json", rolesText);
    for (const name of RENDERED_NAMES) files.set(`cockpit/${name}`, rendered[name] ?? "");
  }
  files.set("gates.config.json", json({ prodEntrypoints: [...PROD_ENTRYPOINTS], exclude: [], exemptions: { max: 0 } }));
  files.set("DISCOVERY-INTAKE.json", json(inputs.intake));
  files.set("ui/design-dna.css", emitDnaCss(OPS_DNA));
  files.set(SELF_CHECK, SELF_CHECK_SOURCE);
  files.set("db/approvals.sql", APPROVALS_SQL);
  files.set("gates.local.json", json({ layout: { slices: ["edg/out", "ui", "test"] } }));
  return files;
}

/** Read-back of the Day-0 kit from commit #1 (`show` reads HEAD:<path>). */
export function verifyDayZero(show: (rel: string) => string, committed: readonly string[]): string[] {
  const errs: string[] = [];
  const parse = (rel: string): unknown => parseJson(show(rel));
  const mods = parse("modules.json");
  const list = isRec(mods) && Array.isArray(mods["modules"]) ? mods["modules"] : [];
  const ids = list.map((m) => (isRec(m) && m["schema"] === "siso.modules/2" && m["mode"] === "twin" ? String(m["id"]) : "?"));
  if (!isRec(mods) || mods["schema"] !== "siso.modules/2" || ids.join(",") !== STARTER_MODULES.map(([id]) => id).join(",")) {
    errs.push(`HEAD modules.json is not the siso.modules/2 twin starter bundle (got ${ids.join(",")})`);
  }
  const rendered: Record<string, string> = {};
  for (const name of RENDERED_NAMES) rendered[name] = show(`cockpit/${name}`);
  const drill = runExitDrill(rendered, show("cockpit/roles.json"));
  if (!drill.pass || drill.sisoRuntimeDeps !== 0) errs.push(...drill.failures.map((f) => `HEAD cockpit exit drill: ${f}`));
  const gates = parse("gates.config.json");
  const entries = isRec(gates) && Array.isArray(gates["prodEntrypoints"]) ? gates["prodEntrypoints"] : [];
  for (const p of PROD_ENTRYPOINTS) if (!entries.includes(p)) errs.push(`HEAD gates.config.json is missing prodEntrypoint ${p}`);
  for (const p of entries) {
    if (typeof p !== "string" || !committed.includes(p)) errs.push(`HEAD gates.config.json prodEntrypoint ${String(p)} is not in commit #1`);
  }
  errs.push(...validateDiscoveryIntake(parse("DISCOVERY-INTAKE.json")).map((e) => `HEAD DISCOVERY-INTAKE.json: ${e}`));
  if (show("ui/design-dna.css") !== emitDnaCss(OPS_DNA)) errs.push("HEAD ui/design-dna.css differs from the ops Design DNA");
  if (show("db/approvals.sql") !== APPROVALS_SQL) errs.push("HEAD db/approvals.sql is not the approvals part");
  if (show(SELF_CHECK) !== SELF_CHECK_SOURCE) errs.push(`HEAD ${SELF_CHECK} differs from the Day-0 self-check`);
  return errs;
}
