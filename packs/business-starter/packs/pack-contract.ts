// Zero-dep validator every industry pack must pass on commit #1.
// 2 says what these packs always meant: a currency value is whole minor units (720 is £7.20). Business OS hosts read 1 as
// whole units, so the number is what stops £7.20 from showing as £720. A pack here that says 1 already counts minor units.
export const PACK_CONTRACT = 2;
const READS: readonly unknown[] = [1, PACK_CONTRACT];
export const SCALE_ATTRIBUTES = ["staff-on-demand", "community-crowd", "algorithms", "leveraged-assets", "engagement"] as const;
export const IDEAS_ATTRIBUTES = ["interfaces", "dashboards", "experimentation", "autonomy", "social-technologies"] as const;
export type ScaleAttribute = (typeof SCALE_ATTRIBUTES)[number];
export type IdeasAttribute = (typeof IDEAS_ATTRIBUTES)[number];
const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CAP_RE = /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/;
const CLOCK_WORD = /^(every|cron|schedule|interval|at|daily|hourly|weekly|monthly|timer|tick|@\w+)\b/i;
const CRON_EXPR = /^[\d*/,-]+(\s+[\d*/,-]+){4,5}$/;
const ISO_DURATION = /^R?\d*\/?P(T?\d)/;
const RESERVED_IDS = new Set(["host", "packs", "api", "box", "sign-in", "sign-out", "assets", "home"]);
const FIELD_TYPES = new Set(["text", "number", "currency", "percent", "date", "boolean"]);
const VIEWS = new Set(["board", "list", "team"]);
const TONES = new Set(["ok", "warn", "bad", "idle", "live", "info"]);
const KINDS = new Set(["industry", "horizontal"]);
const BASE_CAPS = new Set(["people.read", "chat.read", "chat.write", "docs.read", "docs.write", "sheets.read", "spend.read", "atlas.read"]);
const LEAK_RE = new RegExp([
  String.raw`(\/home\/|\/Users\/|C:\\Users\\|sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY`,
  String.raw`|[a-zA-Z0-9._%+-]+@(?!example\.invalid\b|localhost\.invalid\b)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})`,
].join(""));
export interface PackField { readonly label: string; readonly type: string }
export interface PackStage { readonly id: string; readonly name: string; readonly tone?: string }
export interface PackObject {
  readonly name: string; readonly plural: string; readonly title: string; readonly subtitle?: string;
  readonly fields: Readonly<Record<string, PackField>>; readonly stages?: readonly PackStage[];
}
export interface PackPage {
  readonly id: string; readonly name: string; readonly title: string; readonly view: string;
  readonly object?: string; readonly columns?: readonly string[]; readonly capability?: string;
}
export interface PackRole { readonly name: string; readonly about?: string; readonly grants: readonly string[] }
export interface PackAgent {
  readonly id: string; readonly name: string; readonly about: string; readonly role: string;
  readonly capabilities: readonly string[]; readonly on: string;
}
export interface EconomicsPoint { readonly cccDays: number; readonly grossMarginBps: number }
export interface Economics {
  readonly baseline: EconomicsPoint; readonly target: EconomicsPoint; readonly wedge: string;
  readonly scale: readonly { readonly attribute: ScaleAttribute; readonly hook: string }[];
  readonly ideas: readonly { readonly attribute: IdeasAttribute; readonly hook: string }[];
}
export interface PackSpec {
  readonly contract: number; readonly kind: "industry" | "horizontal"; readonly id: string; readonly version: string;
  readonly name: string; readonly industry: string; readonly currency: string;
  readonly capabilities: Readonly<Record<string, string>>; readonly roles: Readonly<Record<string, PackRole>>;
  readonly tiers?: Readonly<Record<string, string>>; readonly objects: Readonly<Record<string, PackObject>>;
  readonly pages: readonly PackPage[]; readonly agents: readonly PackAgent[]; readonly economics?: Economics;
}
export interface CostCapSpec {
  readonly schema: "siso.bifrost-cost-cap/1"; readonly client: string; readonly currency: "USD";
  readonly dailyCapCents: number; readonly monthlyCapCents: number;
  readonly onExceed: "refuse"; readonly requireAttribution: true; readonly listPriceBilling: true;
}

type Rec = { readonly [key: string]: unknown };
export const isRec = (x: unknown): x is Rec => typeof x === "object" && x !== null && !Array.isArray(x);
const nonEmpty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const isInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);
export const rolePrefixOf = (id: string): string => `${id.toUpperCase().replaceAll("-", "_")}_`;

export function scanLeaks(rawText: string, label: string): string[] {
  const m = LEAK_RE.exec(rawText);
  return m === null ? [] : [`${label}: private path, secret, or non-example email pattern matched (${m[0].slice(0, 24)})`];
}

/** Agents react to asks and domain events only. A clock or cron trigger is refused. */
export function triggerError(agentId: string, trigger: string, stages: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  const t = trigger.trim();
  if (CLOCK_WORD.test(t) || CRON_EXPR.test(t) || ISO_DURATION.test(t)) {
    return `agent "${agentId}" trigger "${trigger}": clock trigger forbidden (use ask, stage:<object>.<stage> or event:<object>.<created|updated|deleted>)`;
  }
  if (t === "ask") return null;
  const stage = /^stage:([a-z][a-zA-Z0-9_-]*)\.([a-z][a-z0-9_-]*)$/.exec(t);
  if (stage !== null) {
    return stages.get(stage[1] ?? "")?.has(stage[2] ?? "") === true ? null : `agent "${agentId}" trigger "${trigger}" names an undeclared stage`;
  }
  const event = /^event:([a-z][a-zA-Z0-9_-]*)\.(created|updated|deleted)$/.exec(t);
  if (event !== null) return stages.has(event[1] ?? "") ? null : `agent "${agentId}" trigger "${trigger}" names an undeclared object`;
  return `agent "${agentId}" trigger "${trigger}" is not ask, stage:<object>.<stage> or event:<object>.<verb>`;
}

function validateEconomicsPoint(v: unknown, label: string, errs: string[]): EconomicsPoint | null {
  if (!isRec(v)) { errs.push(`economics.${label} must be an object`); return null; }
  const ccc = v["cccDays"], margin = v["grossMarginBps"];
  if (!isInt(ccc) || ccc < -365 || ccc > 365) errs.push(`economics.${label}.cccDays must be an integer day count (-365..365)`);
  if (!isInt(margin) || margin < 0 || margin > 10_000) errs.push(`economics.${label}.grossMarginBps must be integer basis points 0..10000`);
  return isInt(ccc) && isInt(margin) ? { cccDays: ccc, grossMarginBps: margin } : null;
}

function validateHooks(v: unknown, label: string, allowed: readonly string[], errs: string[]): void {
  if (!Array.isArray(v)) { errs.push(`economics.${label} must be an array of { attribute, hook }`); return; }
  const seen = new Set<string>();
  for (const h of v) {
    if (!isRec(h) || typeof h["attribute"] !== "string" || !allowed.includes(h["attribute"]) || !nonEmpty(h["hook"]) || h["hook"].trim().length < 12) {
      errs.push(`economics.${label}: each hook needs attribute in {${allowed.join(", ")}} and a concrete hook (>= 12 chars)`);
      continue;
    }
    if (seen.has(h["attribute"])) errs.push(`economics.${label}: duplicate attribute ${h["attribute"]}`);
    seen.add(h["attribute"]);
  }
  if (seen.size < 4) errs.push(`economics.${label}: ExO gate needs >= 4 distinct ${label.toUpperCase()} hooks, found ${seen.size}`);
}

/** ExO 2.0 economics gate. Industry packs must name the wedge they drive, in integers. */
export function validateEconomics(raw: unknown, kind: string): string[] {
  const errs: string[] = [];
  if (raw === undefined) {
    return kind === "industry" ? ["economics: ExO gate requires industry packs to declare economics (baseline, target, wedge, scale, ideas)"] : [];
  }
  if (!isRec(raw)) return ["economics must be an object"];
  const base = validateEconomicsPoint(raw["baseline"], "baseline", errs);
  const target = validateEconomicsPoint(raw["target"], "target", errs);
  if (base !== null && target !== null) {
    const notWorse = target.cccDays <= base.cccDays && target.grossMarginBps >= base.grossMarginBps;
    const better = target.cccDays < base.cccDays || target.grossMarginBps > base.grossMarginBps;
    if (!notWorse || !better) errs.push("economics: target must beat baseline (shorter CCC or higher margin) and worsen neither — no wedge declared");
  }
  if (!nonEmpty(raw["wedge"]) || raw["wedge"].trim().length < 20) errs.push("economics.wedge must explain the CCC/margin wedge (>= 20 chars)");
  validateHooks(raw["scale"], "scale", SCALE_ATTRIBUTES, errs);
  validateHooks(raw["ideas"], "ideas", IDEAS_ATTRIBUTES, errs);
  return errs;
}

interface Shape {
  readonly capSet: Set<string>;
  readonly grantMap: Map<string, Set<string>>;
  readonly objFields: Map<string, Map<string, string>>;
  readonly objStages: Map<string, Set<string>>;
}

function validateCapsAndRoles(raw: Rec, id: string, errs: string[]): Pick<Shape, "capSet" | "grantMap"> {
  const capSet = new Set<string>();
  const caps = raw["capabilities"];
  if (!isRec(caps)) errs.push("capabilities object is required");
  else {
    if (!nonEmpty(caps[`${id}.read`])) errs.push(`required capability "${id}.read" is missing`);
    for (const [k, v] of Object.entries(caps)) {
      if (!CAP_RE.test(k) || !k.startsWith(`${id}.`)) errs.push(`capability "${k}" must match "${id}.<verb>"`);
      if (!nonEmpty(v)) errs.push(`capability "${k}" description must be non-empty`);
      capSet.add(k);
    }
  }
  const prefix = rolePrefixOf(id);
  const grantMap = new Map<string, Set<string>>();
  const roles = raw["roles"];
  if (!isRec(roles) || Object.keys(roles).length === 0) errs.push("at least one role is required");
  else {
    for (const [rName, rVal] of Object.entries(roles)) {
      if (!rName.startsWith(prefix)) errs.push(`role "${rName}" must start with "${prefix}"`);
      const grants = isRec(rVal) ? rVal["grants"] : undefined;
      if (!Array.isArray(grants)) { errs.push(`role "${rName}" must have grants[]`); continue; }
      const gSet = new Set<string>();
      for (const g of grants) {
        if (typeof g !== "string") { errs.push(`role "${rName}" grant must be string`); continue; }
        if (g === "*" || g.startsWith("*.")) { errs.push(`role "${rName}" wildcard "${g}" is forbidden`); continue; }
        if (g === `${id}.*`) { for (const c of capSet) gSet.add(c); continue; }
        if (!capSet.has(g) && !BASE_CAPS.has(g)) errs.push(`role "${rName}" references unknown capability "${g}"`);
        gSet.add(g);
      }
      grantMap.set(rName, gSet);
    }
  }
  return { capSet, grantMap };
}

function validateObjects(raw: Rec, errs: string[]): Pick<Shape, "objFields" | "objStages"> {
  const objFields = new Map<string, Map<string, string>>();
  const objStages = new Map<string, Set<string>>();
  const objs = raw["objects"];
  if (!isRec(objs) || Object.keys(objs).length === 0) { errs.push("at least one object is required"); return { objFields, objStages }; }
  for (const [oKey, oVal] of Object.entries(objs)) {
    const fields = isRec(oVal) ? oVal["fields"] : undefined;
    if (!isRec(oVal) || !isRec(fields)) { errs.push(`object "${oKey}" missing fields`); continue; }
    const fMap = new Map<string, string>();
    for (const [fKey, fVal] of Object.entries(fields)) {
      const type = isRec(fVal) ? fVal["type"] : undefined;
      if (!isRec(fVal) || !nonEmpty(fVal["label"]) || typeof type !== "string" || !FIELD_TYPES.has(type)) {
        errs.push(`object "${oKey}" field "${fKey}" has invalid label or type`);
      }
      fMap.set(fKey, typeof type === "string" ? type : "");
    }
    if (typeof oVal["title"] !== "string" || !fMap.has(oVal["title"])) errs.push(`object "${oKey}" title must name a field`);
    objFields.set(oKey, fMap);
    const sSet = new Set<string>();
    const stages = oVal["stages"];
    for (const st of Array.isArray(stages) ? stages : []) {
      if (!isRec(st) || !nonEmpty(st["id"]) || !nonEmpty(st["name"])) { errs.push(`object "${oKey}" has invalid stage`); continue; }
      const tone = st["tone"];
      if (tone !== undefined && (typeof tone !== "string" || !TONES.has(tone))) errs.push(`object "${oKey}" stage "${st["id"]}" has invalid tone`);
      if (sSet.has(st["id"])) errs.push(`object "${oKey}" duplicate stage "${st["id"]}"`);
      sSet.add(st["id"]);
    }
    objStages.set(oKey, sSet);
  }
  return { objFields, objStages };
}

function validatePages(raw: Rec, shape: Shape, errs: string[]): void {
  const pages = raw["pages"];
  if (!Array.isArray(pages) || pages.length === 0) { errs.push("at least one page is required"); return; }
  const ids = new Set<string>();
  for (const pg of pages) {
    if (!isRec(pg) || !nonEmpty(pg["id"]) || typeof pg["view"] !== "string" || !VIEWS.has(pg["view"])) { errs.push("invalid page entry"); continue; }
    if (ids.has(pg["id"])) errs.push(`duplicate page "${pg["id"]}"`);
    ids.add(pg["id"]);
    if (pg["view"] !== "team") {
      const obj = typeof pg["object"] === "string" ? pg["object"] : "";
      const fields = shape.objFields.get(obj);
      const columns = pg["columns"];
      if (fields === undefined) errs.push(`page "${pg["id"]}" references unknown object "${obj}"`);
      else if (Array.isArray(columns)) {
        for (const col of columns) if (typeof col !== "string" || !fields.has(col)) errs.push(`page "${pg["id"]}" column "${String(col)}" not on "${obj}"`);
      }
    }
    const cap = pg["capability"];
    if (cap !== undefined && (typeof cap !== "string" || !shape.capSet.has(cap))) errs.push(`page "${pg["id"]}" references unknown capability`);
  }
}

function validateAgents(raw: Rec, shape: Shape, errs: string[]): void {
  const agents = raw["agents"];
  for (const ag of Array.isArray(agents) ? agents : []) {
    if (!isRec(ag) || !nonEmpty(ag["id"]) || !nonEmpty(ag["role"]) || !nonEmpty(ag["on"])) { errs.push("invalid agent entry"); continue; }
    const t = triggerError(ag["id"], ag["on"], shape.objStages);
    if (t !== null) errs.push(t);
    const grants = shape.grantMap.get(ag["role"]);
    const caps = ag["capabilities"];
    if (grants === undefined) errs.push(`agent "${ag["id"]}" references unknown role "${ag["role"]}"`);
    else if (Array.isArray(caps)) {
      for (const c of caps) {
        if (typeof c !== "string" || !grants.has(c)) errs.push(`agent "${ag["id"]}" capability "${String(c)}" not held by role "${ag["role"]}"`);
      }
    }
  }
}

function validateDemo(demoRaw: unknown, shape: Shape, errs: string[]): void {
  const records = isRec(demoRaw) ? demoRaw["records"] : undefined;
  if (!isRec(demoRaw) || demoRaw["demo"] !== true || !isRec(records)) { errs.push("demo.json must set demo: true and records{}"); return; }
  for (const [oKey, list] of Object.entries(records)) {
    const fields = shape.objFields.get(oKey);
    if (fields === undefined || !Array.isArray(list)) { errs.push(`demo records target unknown object "${oKey}"`); continue; }
    const stages = shape.objStages.get(oKey);
    for (const rec of list) {
      if (!isRec(rec) || !nonEmpty(rec["id"])) { errs.push(`demo "${oKey}" record missing id`); continue; }
      const stage = rec["stage"];
      if (stage !== undefined && (typeof stage !== "string" || stages?.has(stage) !== true)) {
        errs.push(`demo "${oKey}" record "${rec["id"]}" has unknown stage ${JSON.stringify(stage)}`);
      }
      for (const [f, type] of fields) {
        const v = rec[f];
        if (type === "currency" && v !== undefined && !isInt(v)) {
          errs.push(`demo "${oKey}.${f}" = ${JSON.stringify(v)}: money must be integer minor units (float money rejected)`);
        }
      }
    }
  }
}

export function validatePack(raw: unknown, demoRaw?: unknown): string[] {
  const errs: string[] = [];
  if (!isRec(raw)) return ["pack must be a JSON object"];
  if (!READS.includes(raw["contract"])) errs.push(`contract must be ${READS.join(" or ")}`);
  const kind = typeof raw["kind"] === "string" ? raw["kind"] : "";
  if (!KINDS.has(kind)) errs.push('kind must be "industry" or "horizontal"');
  const id = typeof raw["id"] === "string" ? raw["id"] : "";
  if (!ID_RE.test(id) || RESERVED_IDS.has(id)) errs.push(`invalid or reserved pack id "${id}"`);
  if (typeof raw["version"] !== "string" || !SEMVER_RE.test(raw["version"])) errs.push("version must be semver x.y.z");
  if (!nonEmpty(raw["name"])) errs.push("name is required");
  if (!nonEmpty(raw["industry"])) errs.push("industry is required");
  if (typeof raw["currency"] !== "string" || !/^[A-Z]{3}$/.test(raw["currency"])) errs.push("currency must be an ISO 4217 code");
  const shape: Shape = { ...validateCapsAndRoles(raw, id, errs), ...validateObjects(raw, errs) };
  validatePages(raw, shape, errs);
  validateAgents(raw, shape, errs);
  const tiers = raw["tiers"];
  if (tiers !== undefined) {
    if (!isRec(tiers)) errs.push("tiers must map pack roles to EDG tiers");
    else for (const [role, tier] of Object.entries(tiers)) {
      if (!shape.grantMap.has(role)) errs.push(`tiers maps unknown role "${role}"`);
      if (typeof tier !== "string" || !/^[a-z_][a-z0-9_]*$/.test(tier)) errs.push(`tiers.${role} must name an EDG tier`);
    }
  }
  errs.push(...validateEconomics(raw["economics"], kind));
  if (demoRaw !== undefined) validateDemo(demoRaw, shape, errs);
  return errs;
}

// ---- overlays: additive only ----

const OVERLAY_KEYS = new Set(["extends", "name", "objects", "pages"]);

function caretSatisfied(range: string, version: string): boolean {
  const r = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const v = SEMVER_RE.exec(version);
  if (r === null || v === null) return false;
  const [rM, rm, rp] = [Number(r[1]), Number(r[2]), Number(r[3])];
  const [vM, vm, vp] = [Number(v[1]), Number(v[2]), Number(v[3])];
  if (vM !== rM) return false;
  if (rM === 0 && vm !== rm) return false;
  return vm > rm || (vm === rm && vp >= rp);
}

export type OverlayResult = { readonly ok: true; readonly pack: Rec } | { readonly ok: false; readonly errors: readonly string[] };

/** Merge a client overlay into a validated base pack. Additive only; the merged pack is re-validated. */
export function mergeOverlay(base: unknown, overlay: unknown): OverlayResult {
  if (!isRec(base)) return { ok: false, errors: ["base pack must be an object"] };
  if (!isRec(overlay)) return { ok: false, errors: ["overlay must be an object"] };
  const errs: string[] = [];
  for (const k of Object.keys(overlay)) if (!OVERLAY_KEYS.has(k)) errs.push(`overlay may not change "${k}" (only name, objects and pages can be extended)`);
  const ext = typeof overlay["extends"] === "string" ? overlay["extends"] : "";
  const at = ext.lastIndexOf("@");
  const version = typeof base["version"] === "string" ? base["version"] : "";
  if (at < 1 || ext.slice(0, at) !== base["id"] || !caretSatisfied(ext.slice(at + 1), version)) {
    errs.push(`overlay extends "${ext}" does not match ${String(base["id"])}@${version} (use ${String(base["id"])}@^x.y.z)`);
  }
  const baseObjs = isRec(base["objects"]) ? base["objects"] : {};
  const objects: { [k: string]: unknown } = { ...baseObjs };
  const ovObjs = overlay["objects"];
  if (ovObjs !== undefined && !isRec(ovObjs)) errs.push("overlay.objects must be an object");
  for (const [oKey, oVal] of Object.entries(isRec(ovObjs) ? ovObjs : {})) {
    const b = baseObjs[oKey];
    if (!isRec(b) || !isRec(oVal)) { errs.push(`overlay object "${oKey}" does not extend a base object (overlays cannot add objects)`); continue; }
    for (const k of Object.keys(oVal)) if (k !== "fields" && k !== "stages") errs.push(`overlay object "${oKey}" may only add fields or stages, not "${k}"`);
    const bFields = isRec(b["fields"]) ? b["fields"] : {};
    const addFields = isRec(oVal["fields"]) ? oVal["fields"] : {};
    for (const f of Object.keys(addFields)) if (Object.hasOwn(bFields, f)) errs.push(`overlay redefines "${oKey}.${f}" (existing fields are immutable)`);
    const bStages = Array.isArray(b["stages"]) ? b["stages"] : [];
    const addStages = Array.isArray(oVal["stages"]) ? oVal["stages"] : [];
    const stageIds = new Set(bStages.map((s) => (isRec(s) ? s["id"] : undefined)));
    for (const s of addStages) if (isRec(s) && stageIds.has(s["id"])) errs.push(`overlay redefines stage "${oKey}.${String(s["id"])}"`);
    objects[oKey] = { ...b, fields: { ...bFields, ...addFields }, stages: [...bStages, ...addStages] };
  }
  const basePages = Array.isArray(base["pages"]) ? base["pages"] : [];
  const ovPages = overlay["pages"];
  if (ovPages !== undefined && !Array.isArray(ovPages)) errs.push("overlay.pages must be an array");
  const pageIds = new Set(basePages.map((p) => (isRec(p) ? p["id"] : undefined)));
  for (const p of Array.isArray(ovPages) ? ovPages : []) if (isRec(p) && pageIds.has(p["id"])) errs.push(`overlay redefines page "${String(p["id"])}"`);
  if (errs.length > 0) return { ok: false, errors: errs };
  const merged: Rec = {
    ...base, objects, pages: [...basePages, ...(Array.isArray(ovPages) ? ovPages : [])],
    ...(nonEmpty(overlay["name"]) ? { name: overlay["name"] } : {}),
  };
  const after = validatePack(merged);
  return after.length > 0 ? { ok: false, errors: after.map((e) => `after overlay: ${e}`) } : { ok: true, pack: merged };
}

// ---- Bifrost cost caps: integer cents, fail closed ----

export function validateCostCap(raw: unknown, expectedClient: string): string[] {
  const errs: string[] = [];
  if (!isRec(raw)) return ["cost-cap must be an object"];
  if (raw["schema"] !== "siso.bifrost-cost-cap/1") errs.push("cost-cap schema must be siso.bifrost-cost-cap/1");
  if (raw["client"] !== expectedClient) errs.push(`cost-cap client mismatch (expected ${expectedClient})`);
  if (raw["currency"] !== "USD") errs.push('cost-cap currency must be "USD" (Bifrost bills in USD cents)');
  const daily = raw["dailyCapCents"];
  const monthly = raw["monthlyCapCents"];
  if (!isInt(daily) || daily <= 0) errs.push("dailyCapCents must be a positive integer (cents, never a float)");
  if (!isInt(monthly) || monthly <= 0) errs.push("monthlyCapCents must be a positive integer (cents, never a float)");
  if (isInt(daily) && isInt(monthly) && daily > monthly) errs.push("dailyCapCents cannot exceed monthlyCapCents");
  if (raw["onExceed"] !== "refuse") errs.push('onExceed must be "refuse" (fail-closed)');
  if (raw["requireAttribution"] !== true) errs.push("requireAttribution must be true");
  if (raw["listPriceBilling"] !== true) errs.push("listPriceBilling must be true");
  return errs;
}

export interface SpendLedger { readonly day: string; readonly dayCents: number; readonly monthCents: number }
export interface SpendRequest {
  /** UTC calendar day of the charge, YYYY-MM-DD (the caller's clock, injected). */
  readonly day: string;
  readonly cents: unknown;
  readonly attribution: unknown;
}
export type SpendDecision = { readonly ok: true; readonly ledger: SpendLedger } | { readonly ok: false; readonly reason: string };

/**
 * Runtime Bifrost gate. Every model call is admitted against the cap before it runs. Anything that
 * cannot be proven inside the cap (bad cap, float cents, missing attribution, over cap) is refused.
 */
export function admitSpend(cap: unknown, client: string, ledger: SpendLedger, req: SpendRequest): SpendDecision {
  const capErrs = validateCostCap(cap, client);
  if (capErrs.length > 0 || !isRec(cap)) return { ok: false, reason: `invalid cost cap: ${capErrs.join("; ")}` };
  const daily = cap["dailyCapCents"], monthly = cap["monthlyCapCents"];
  if (!isInt(daily) || !isInt(monthly)) return { ok: false, reason: "invalid cost cap" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.day) || req.day < ledger.day) return { ok: false, reason: "charge day is missing or runs backwards" };
  if (!isInt(req.cents) || req.cents <= 0) return { ok: false, reason: "charge must be a positive integer number of cents" };
  const a = req.attribution;
  const attributed = isRec(a) && a["client"] === client && ["packId", "agentId", "requestId"].every((k) => nonEmpty(a[k]));
  if (!attributed) return { ok: false, reason: "unattributed spend refused (client, packId, agentId, requestId required)" };
  const sameMonth = req.day.slice(0, 7) === ledger.day.slice(0, 7);
  const dayCents = (req.day === ledger.day ? ledger.dayCents : 0) + req.cents;
  const monthCents = (sameMonth ? ledger.monthCents : 0) + req.cents;
  if (dayCents > daily) return { ok: false, reason: `daily cap exceeded (${dayCents} > ${daily} cents)` };
  if (monthCents > monthly) return { ok: false, reason: `monthly cap exceeded (${monthCents} > ${monthly} cents)` };
  return { ok: true, ledger: { day: req.day, dayCents, monthCents } };
}
