// siso.discovery-intake/1: the 20-minute new-industry intake every birth carries as DISCOVERY-INTAKE.json.
// Fail closed: a missing CCC wedge, an empty harvester contract, float money anywhere, personal data placed off the
// client's own box, or a brief rule that lets a stall word through are each a refusal, never a warning.
import { IDEAS_ATTRIBUTES, isRec, SCALE_ATTRIBUTES, scanLeaks } from "./pack-contract.ts";

export const DISCOVERY_INTAKE_SCHEMA = "siso.discovery-intake/1";
/** Incumbent capability kinds packages/rewrite-gates feature-parity harvests; each needs a floor >= 1 (vacuity guard). */
export const HARVESTER_KINDS = ["routes", "jobs", "screens", "webhooks", "cli"] as const;

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const BLOCK_RE = /^[a-z][a-z0-9-]{1,47}$/;
const MONEY_KEY = /(?:Minor|_minor|Cents|_cents)$/;
const LEVERAGE: ReadonlySet<string> = new Set<string>([...SCALE_ATTRIBUTES, ...IDEAS_ATTRIBUTES]);

const nonEmpty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const isInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);
const list = (x: unknown): readonly unknown[] => (Array.isArray(x) ? x : []);

export interface IntakeOptions {
  /** Block ids of the store catalog; when given, every storeBlockPicker block must be one of them. */
  readonly knownBlocks?: ReadonlySet<string>;
}

/** Every money-named key, at any depth, must be integer minor units. */
function floatMoney(v: unknown, path: string, errs: string[]): void {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) floatMoney(x, `${path}[${i}]`, errs);
    return;
  }
  if (!isRec(v)) return;
  for (const [k, x] of Object.entries(v)) {
    const at = path === "" ? k : `${path}.${k}`;
    if (MONEY_KEY.test(k) && (!isInt(x) || x < 0)) errs.push(`${at} = ${JSON.stringify(x)}: money must be integer minor units >= 0 (float money rejected)`);
    floatMoney(x, at, errs);
  }
}

function questions(v: unknown, label: string, min: number, errs: string[]): void {
  const qs = list(v);
  if (qs.length < min) errs.push(`${label} needs >= ${min} question(s), found ${qs.length}`);
  const ids = new Set<string>();
  for (const q of qs) {
    if (!isRec(q) || !nonEmpty(q["id"]) || !nonEmpty(q["ask"]) || q["ask"].trim().length < 12) {
      errs.push(`${label}: each question needs an id and a concrete ask (>= 12 chars)`);
      continue;
    }
    if (ids.has(q["id"])) errs.push(`${label}: duplicate question id "${q["id"]}"`);
    ids.add(q["id"]);
  }
}

function cccPoint(v: unknown, label: string, errs: string[]): number | null {
  if (!isRec(v)) { errs.push(`exoWedgeQuestions.cccWedge.${label} must be an object`); return null; }
  const ccc = v["cccDays"];
  if (!isInt(ccc) || ccc < -365 || ccc > 365) {
    errs.push(`exoWedgeQuestions.cccWedge.${label}.cccDays must be an integer day count (-365..365)`);
    return null;
  }
  const [dso, dio, dpo] = [v["dsoDays"], v["dioDays"], v["dpoDays"]];
  if (dso !== undefined || dio !== undefined || dpo !== undefined) {
    if (!isInt(dso) || !isInt(dio) || !isInt(dpo)) errs.push(`exoWedgeQuestions.cccWedge.${label}: dsoDays, dioDays and dpoDays must all be integers`);
    else if (dso + dio - dpo !== ccc) errs.push(`exoWedgeQuestions.cccWedge.${label}: cccDays ${ccc} must equal dso + dio - dpo (${dso + dio - dpo})`);
  }
  return ccc;
}

function validateExo(raw: unknown, errs: string[]): void {
  if (!isRec(raw)) { errs.push("exoWedgeQuestions must be an object (mtp, cccWedge, tenXLeverage)"); return; }
  questions(raw["mtp"], "exoWedgeQuestions.mtp (ExO 2.0 MTP)", 1, errs);
  const ccc = raw["cccWedge"];
  if (!isRec(ccc)) errs.push("exoWedgeQuestions.cccWedge is missing: every intake must find the Cash Conversion Cycle wedge");
  else {
    questions(ccc["questions"], "exoWedgeQuestions.cccWedge", 2, errs);
    const base = cccPoint(ccc["baseline"], "baseline", errs);
    const target = cccPoint(ccc["target"], "target", errs);
    if (base !== null && target !== null && target >= base) {
      errs.push(`exoWedgeQuestions.cccWedge: target cccDays ${target} must beat baseline ${base} (no wedge declared)`);
    }
  }
  const lev = list(raw["tenXLeverage"]);
  const seen = new Set<string>();
  for (const l of lev) {
    const attr = isRec(l) ? l["attribute"] : undefined;
    if (!isRec(l) || typeof attr !== "string" || !LEVERAGE.has(attr) || !nonEmpty(l["ask"])) {
      errs.push("exoWedgeQuestions.tenXLeverage: each entry needs an ExO SCALE/IDEAS attribute and an ask");
      continue;
    }
    if (seen.has(attr)) errs.push(`exoWedgeQuestions.tenXLeverage: duplicate attribute ${attr}`);
    seen.add(attr);
  }
  if (seen.size < 3) errs.push(`exoWedgeQuestions.tenXLeverage needs >= 3 distinct 10x leverage attributes, found ${seen.size}`);
}

function validateHarvester(raw: unknown, errs: string[]): void {
  if (!isRec(raw)) { errs.push("rewriteHarvesterContract must be an object"); return; }
  if (!nonEmpty(raw["gate"]) || !raw["gate"].startsWith("packages/rewrite-gates/")) {
    errs.push("rewriteHarvesterContract.gate must name a packages/rewrite-gates gate");
  }
  const kinds = isRec(raw["kinds"]) ? raw["kinds"] : {};
  if (Object.keys(kinds).length === 0) {
    errs.push("rewriteHarvesterContract.kinds is empty: a harvester with no capability kinds reports a vacuous 0/0");
    return;
  }
  for (const k of HARVESTER_KINDS) if (!(k in kinds)) errs.push(`rewriteHarvesterContract.kinds.${k} is missing (required: ${HARVESTER_KINDS.join(", ")})`);
  for (const [k, v] of Object.entries(kinds)) {
    const floor = isRec(v) ? v["floor"] : undefined;
    if (!isInt(floor) || floor < 1) errs.push(`rewriteHarvesterContract.kinds.${k}.floor must be an integer >= 1 (below it the harvester is assumed broken)`);
    if (!isRec(v) || !nonEmpty(v["harvest"])) errs.push(`rewriteHarvesterContract.kinds.${k}.harvest must say what is harvested`);
  }
}

function validateResidency(raw: unknown, errs: string[]): void {
  if (!isRec(raw)) { errs.push("residencyAndComplianceGate must be an object"); return; }
  const pii = raw["holdsPersonalData"];
  if (typeof pii !== "boolean") errs.push("residencyAndComplianceGate.holdsPersonalData must be true or false");
  if (!nonEmpty(raw["placement"])) errs.push("residencyAndComplianceGate.placement is required");
  else if (pii === true && raw["placement"] !== "client-box-only") {
    errs.push(`residencyAndComplianceGate: personal data placed "${raw["placement"]}" is off the client box (must be "client-box-only")`);
  }
  if (pii === true && list(raw["piiEntities"]).filter(nonEmpty).length === 0) {
    errs.push("residencyAndComplianceGate.piiEntities must name the entities holding personal data");
  }
  if (list(raw["regimes"]).filter(nonEmpty).length === 0) errs.push("residencyAndComplianceGate.regimes must name at least one regime");
  questions(raw["questions"], "residencyAndComplianceGate", 1, errs);
}

function validatePicker(raw: unknown, opts: IntakeOptions, errs: string[]): void {
  const picks = list(raw);
  if (picks.length === 0) { errs.push("storeBlockPicker must map at least one business need to a store block"); return; }
  const seen = new Set<string>();
  for (const p of picks) {
    const block = isRec(p) ? p["block"] : undefined;
    if (!isRec(p) || !nonEmpty(p["need"]) || typeof block !== "string" || !BLOCK_RE.test(block)) {
      errs.push("storeBlockPicker: each entry needs a need and a block id");
      continue;
    }
    if (seen.has(block)) errs.push(`storeBlockPicker: duplicate block "${block}"`);
    seen.add(block);
    const command = `siso store hire ${block} --mode twin`;
    if (p["command"] !== command) errs.push(`storeBlockPicker.${block}: command must be "${command}" (twin first)`);
    if (opts.knownBlocks !== undefined && !opts.knownBlocks.has(block)) errs.push(`storeBlockPicker.${block}: not a block in the store catalog`);
  }
}

function validateBriefRules(raw: unknown, errs: string[]): void {
  if (!isRec(raw)) { errs.push("dispatchBriefRules must be an object"); return; }
  if (raw["singleDeliverable"] !== true) errs.push("dispatchBriefRules.singleDeliverable must be true (one brief, one deliverable)");
  if (raw["machineCheckableOracle"] !== true) errs.push("dispatchBriefRules.machineCheckableOracle must be true");
  if (raw["readBackRequired"] !== true) errs.push("dispatchBriefRules.readBackRequired must be true (unread dispatches fail loudly)");
  const words = list(raw["bannedStallWords"]);
  if (words.length < 3 || !words.every(nonEmpty)) errs.push("dispatchBriefRules.bannedStallWords needs >= 3 non-empty stall words");
  if (list(raw["rules"]).filter(nonEmpty).length === 0) errs.push("dispatchBriefRules.rules must state at least one rule");
}

/** Every reason a discovery intake is refused; [] means it is fit to ship at commit #1. */
export function validateDiscoveryIntake(raw: unknown, opts: IntakeOptions = {}): string[] {
  if (!isRec(raw)) return ["discovery intake must be a JSON object"];
  const errs: string[] = [];
  if (raw["schema"] !== DISCOVERY_INTAKE_SCHEMA) errs.push(`schema must be "${DISCOVERY_INTAKE_SCHEMA}"`);
  if (typeof raw["id"] !== "string" || !ID_RE.test(raw["id"])) errs.push("id must be a lowercase kebab slug");
  const box = raw["timeboxMinutes"];
  if (!isInt(box) || box < 5 || box > 20) errs.push("timeboxMinutes must be an integer 5..20 (a 20-minute intake)");
  if (typeof raw["currency"] !== "string" || !/^[A-Z]{3}$/.test(raw["currency"])) errs.push("currency must be an ISO 4217 code");
  floatMoney(raw, "", errs);
  validateExo(raw["exoWedgeQuestions"], errs);
  validateHarvester(raw["rewriteHarvesterContract"], errs);
  validateResidency(raw["residencyAndComplianceGate"], errs);
  validatePicker(raw["storeBlockPicker"], opts, errs);
  validateBriefRules(raw["dispatchBriefRules"], errs);
  errs.push(...scanLeaks(JSON.stringify(raw), "discovery intake"));
  return errs;
}
