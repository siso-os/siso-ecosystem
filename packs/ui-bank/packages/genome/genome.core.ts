// The SISO App Genome verifier. Model-free and pure: file texts in, a verdict out.
// A genome is the whole declarative app: edg.json + brand.json + screens/*.spec.json + modules.json
// (+ data.json, the digital twin) sealed by genome.lock. "The Demo IS Genome v0": mode "twin" serves
// the same screens from data.json at zero cost; flipping to "live" only swaps each module's source.
//
// modules.json accepts:
//  - "siso.modules/1" ($schema): original strict schema ({ id, label?, screens, source? }).
//  - "siso.modules/2" ($schema or schema): backward-compatible extension that also pins Bedrock
//    Software Store blocks ({ id, block: "<id>@<semver>", tier?, mode?, placement?, capabilities?,
//    touchesMoney?, exitDrillCompliant?, schema?, screens?, source?, label? }).
//
// Checks, all reported together (fail closed):
//  1. Shape: required files present, JSON parses, modules.json is strictly typed.
//  2. Compile: the real compiler (compileApp) accepts the EDG, brand DNA, every screen and the twin data.
//  3. Modules: every screen belongs to exactly one module; twin needs data.json, live needs a source per module with screens.
//  4. 85/15 escape-hatch ceiling: a screen may claim "bank-screen" only if escapeSlotLoc / (estimatedRawLoc || 1)
//     <= 15%. Over it, the claim is rejected and the screen is honestly classified "hybrid".
//  5. genome.lock: SHA-256 of every genome file, plus a digest over all of them; any edit, extra or missing
//     file is reported.
import { isList, isRecord, isSafeLabel, isSlug, parseJson, sha256Hex } from "../contract/index.ts";
import { ScreenSpecError, compileApp } from "../compiler/core/compiler.api.ts";
import { ContrastViolationError, DnaError } from "../dna/core/dna.api.ts";

export const MODULES_SCHEMA = "siso.modules/1";
export const MODULES_SCHEMA_V2 = "siso.modules/2";
export const MODULES_SCHEMAS = [MODULES_SCHEMA, MODULES_SCHEMA_V2] as const;
export type ModulesSchema = (typeof MODULES_SCHEMAS)[number];
export const LOCK_SCHEMA = "siso.genome-lock/1";
/** The escape-hatch ceiling in basis points: 1500 bp = 15%. */
export const ESCAPE_CEILING_BP = 1500;
export const MODES = ["twin", "live"] as const;
export type Mode = (typeof MODES)[number];
export const BLOCK_TIERS = ["native", "adapter", "strangle"] as const;
export type BlockTier = (typeof BLOCK_TIERS)[number];
export const BLOCK_PLACEMENTS = ["client-box-only", "client-box-or-client-cloud", "build-time-only"] as const;
export type BlockPlacement = (typeof BLOCK_PLACEMENTS)[number];
export type ScreenClass = "bank-screen" | "hybrid";

export type GenomeIssueCode = "missing-file" | "bad-json" | "bad-modules" | "compile" | "unassigned-screen" | "unknown-screen" | "twin-needs-data" |
  "live-needs-source" | "escape-ceiling" | "escape-mismatch" | "lock-missing" | "lock-mismatch";
export interface GenomeIssue {
  readonly code: GenomeIssueCode;
  readonly path: string;
  readonly message: string;
}

export interface BlockRef {
  readonly id: string;
  readonly version: string;
}

export interface PinnedBlock {
  /** Module id holding this pin (may differ from blockId, e.g. "auth-capabilities" pinning "capability-rbac"). */
  readonly id: string;
  /** Canonical "<blockId>@<major>.<minor>.<patch>" pin string. */
  readonly block: string;
  readonly blockId: string;
  readonly version: string;
  readonly tier: BlockTier | null;
  readonly mode: Mode | null;
  readonly placement: BlockPlacement | null;
  readonly capabilities: readonly string[];
  readonly touchesMoney: boolean | null;
  readonly exitDrillCompliant: boolean | null;
}

export interface ModuleDecl {
  readonly id: string;
  readonly screens: readonly string[];
  readonly source: string | null;
  readonly mode: Mode | null;
  readonly block: PinnedBlock | null;
}

export interface ParsedModules {
  readonly schema: ModulesSchema | null;
  readonly mode: Mode | null;
  readonly modules: readonly ModuleDecl[];
  /** All pinned store blocks, sorted deterministically by module id. */
  readonly blocks: readonly PinnedBlock[];
  readonly issues: readonly GenomeIssue[];
}

export interface ScreenVerdict {
  readonly id: string;
  readonly organ: string;
  readonly module: string;
  readonly claim: ScreenClass;
  readonly class: ScreenClass;
  readonly escapeSlotLoc: number;
  readonly estimatedRawLoc: number;
  /** escapeSlotLoc / (estimatedRawLoc || 1) in whole basis points (floor). */
  readonly escapeBp: number;
}

export interface GenomeReport {
  readonly ok: boolean;
  readonly schema: ModulesSchema | null;
  readonly mode: Mode | null;
  readonly dna: string | null;
  readonly screens: readonly ScreenVerdict[];
  /** All pinned store blocks, sorted deterministically by module id (empty for siso.modules/1). */
  readonly blocks: readonly PinnedBlock[];
  readonly issues: readonly GenomeIssue[];
  /** SHA-256 over the canonical file-digest table; equal genomes have equal digests. */
  readonly digest: string;
}

/** Path -> text for one genome directory (paths relative, `/`-separated). */
export type GenomeFiles = Readonly<Record<string, string>>;

interface Claim {
  readonly claim: ScreenClass;
  readonly escapeSlotLoc: number;
  readonly estimatedRawLoc: number;
}

const SPEC_FILE = /^screens\/[a-z0-9][a-z0-9-]*\.spec\.json$/;
const SOURCE = /^\/[A-Za-z0-9/_.-]{0,200}$/;
const STORE_BLOCK_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+){0,4}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STORE_CAPABILITY = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const LOC_MAX = 1_000_000;
const BLOCK_ID_MAX = 40;

const V1_ROOT_KEYS: readonly string[] = ["$schema", "mode", "modules", "screens"];
const V2_ROOT_KEYS: readonly string[] = ["$schema", "schema", "mode", "modules", "screens"];
const V1_MODULE_KEYS: readonly string[] = ["id", "label", "screens", "source"];
const V2_MODULE_KEYS: readonly string[] = ["id", "label", "screens", "source", "schema", "block", "tier", "mode", "placement", "capabilities",
  "touchesMoney", "exitDrillCompliant"];
const BLOCK_ONLY_KEYS: readonly string[] = ["schema", "tier", "placement", "capabilities", "touchesMoney", "exitDrillCompliant"];
const CLAIM_KEYS = new Set(["claim", "escapeSlotLoc", "estimatedRawLoc"]);

/** The files the lock covers: everything in the genome except the lock itself, sorted. */
export function genomeFileNames(files: GenomeFiles): string[] {
  return Object.keys(files).filter((p) => p !== "genome.lock" && p.endsWith(".json")).toSorted();
}

/** The genome.lock text for these files (what `genome lock` writes). */
export function lockGenome(files: GenomeFiles): string {
  const table: Record<string, string> = {};
  for (const p of genomeFileNames(files)) table[p] = sha256Hex(files[p] ?? "");
  return `${JSON.stringify({ $schema: LOCK_SCHEMA, genome: digestOf(table), files: table }, null, 2)}\n`;
}

const digestOf = (table: Readonly<Record<string, string>>): string => sha256Hex(Object.keys(table).toSorted().map((k) => `${k}\n${
  table[k] ?? ""}\n`).join(""));

const isLoc = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= LOC_MAX;
const sortBlocks = (blocks: readonly PinnedBlock[]): PinnedBlock[] => blocks.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Parses a store block pin reference of the form "<block-id>@<major>.<minor>.<patch>". */
export function parseBlockRef(value: unknown): BlockRef | null {
  if (typeof value !== "string") return null;
  const parts = value.split("@");
  if (parts.length !== 2) return null;
  const [id, version] = parts;
  if (id === undefined || version === undefined) return null;
  if (id.length > BLOCK_ID_MAX || !STORE_BLOCK_ID.test(id)) return null;
  if (!SEMVER.test(version)) return null;
  return { id, version };
}

function readBlockMetadata(
  m: Readonly<Record<string, unknown>>,
  p: string,
  moduleId: string,
  ref: BlockRef,
  effectiveMode: Mode | null,
  add: (code: GenomeIssueCode, path: string, message: string) => void,
): PinnedBlock {
  const entrySchema = m["schema"];
  if (entrySchema !== undefined && entrySchema !== MODULES_SCHEMA_V2) {
    add("bad-modules", `${p}.schema`, `must be "${MODULES_SCHEMA_V2}"`);
  }
  const tierRaw = m["tier"];
  const tier = tierRaw === undefined ? null : (BLOCK_TIERS.find((t) => t === tierRaw) ?? null);
  if (tierRaw !== undefined && tier === null) {
    add("bad-modules", `${p}.tier`, `tier must be ${BLOCK_TIERS.join("|")}`);
  }
  const placementRaw = m["placement"];
  const placement = placementRaw === undefined ? null : (BLOCK_PLACEMENTS.find((pl) => pl === placementRaw) ?? null);
  if (placementRaw !== undefined && placement === null) {
    add("bad-modules", `${p}.placement`, `placement must be ${BLOCK_PLACEMENTS.join("|")}`);
  }
  const capsRaw = m["capabilities"];
  const capabilities: string[] = [];
  if (capsRaw !== undefined) {
    if (!isList(capsRaw) || capsRaw.length === 0) {
      add("bad-modules", `${p}.capabilities`, "expected a non-empty array of noun.verb capabilities");
    } else {
      const seen = new Set<string>();
      for (const [ci, cap] of capsRaw.entries()) {
        if (typeof cap !== "string" || !STORE_CAPABILITY.test(cap)) {
          add("bad-modules", `${p}.capabilities[${ci}]`, `capability must match noun.verb (got ${String(cap)})`);
        } else if (seen.has(cap)) {
          add("bad-modules", `${p}.capabilities[${ci}]`, `duplicate capability "${cap}"`);
        } else {
          seen.add(cap);
          capabilities.push(cap);
        }
      }
    }
  }
  const touchesMoneyRaw = m["touchesMoney"];
  if (touchesMoneyRaw !== undefined && typeof touchesMoneyRaw !== "boolean") {
    add("bad-modules", `${p}.touchesMoney`, "touchesMoney must be a boolean");
  }
  const exitDrillRaw = m["exitDrillCompliant"];
  if (exitDrillRaw !== undefined && typeof exitDrillRaw !== "boolean") {
    add("bad-modules", `${p}.exitDrillCompliant`, "exitDrillCompliant must be a boolean");
  }
  return {
    id: moduleId,
    block: `${ref.id}@${ref.version}`,
    blockId: ref.id,
    version: ref.version,
    tier,
    mode: effectiveMode,
    placement,
    capabilities,
    touchesMoney: typeof touchesMoneyRaw === "boolean" ? touchesMoneyRaw : null,
    exitDrillCompliant: typeof exitDrillRaw === "boolean" ? exitDrillRaw : null,
  };
}

function readModules(
  raw: unknown,
  add: (code: GenomeIssueCode, path: string, message: string) => void,
): { schema: ModulesSchema | null; mode: Mode | null; modules: ModuleDecl[]; blocks: PinnedBlock[]; claims: Map<string, Claim> } {
  const modules: ModuleDecl[] = [];
  const blocks: PinnedBlock[] = [];
  const claims = new Map<string, Claim>();
  if (!isRecord(raw)) { add("bad-modules", "modules", "expected an object"); return { schema: null, mode: null, modules, blocks, claims }; }

  const hasDollar = raw["$schema"] !== undefined;
  const hasPlain = raw["schema"] !== undefined;
  if (hasDollar && hasPlain) add("bad-modules", "modules.schema", "use either $schema or schema, not both");
  const schemaRaw = hasDollar ? raw["$schema"] : raw["schema"];
  const schema: ModulesSchema | null = schemaRaw === MODULES_SCHEMA && hasDollar && !hasPlain
    ? MODULES_SCHEMA
    : schemaRaw === MODULES_SCHEMA_V2
      ? MODULES_SCHEMA_V2
      : null;
  if (schema === null) {
    if (!(hasDollar && hasPlain)) {
      const field = hasPlain && !hasDollar ? "modules.schema" : "modules.$schema";
      const msg = hasPlain && !hasDollar && schemaRaw === MODULES_SCHEMA
        ? `"${MODULES_SCHEMA}" must use "$schema"; use "${MODULES_SCHEMA_V2}" for "schema"`
        : `must be "${MODULES_SCHEMA}" or "${MODULES_SCHEMA_V2}"`;
      add("bad-modules", field, msg);
    }
    return { schema: null, mode: null, modules, blocks, claims };
  }

  const isV2 = schema === MODULES_SCHEMA_V2;
  const rootKeys = isV2 ? V2_ROOT_KEYS : V1_ROOT_KEYS;
  for (const k of Object.keys(raw)) if (!rootKeys.includes(k)) add("bad-modules", `modules.${k}`, `unknown key "${k}"`);

  const modeRaw = raw["mode"];
  const topMode = MODES.find((m) => m === modeRaw) ?? null;
  if (modeRaw !== undefined && topMode === null) add("bad-modules", "modules.mode", `mode must be ${MODES.join("|")}`);
  else if (!isV2 && modeRaw === undefined) add("bad-modules", "modules.mode", `mode must be ${MODES.join("|")}`);

  const moduleKeys = isV2 ? V2_MODULE_KEYS : V1_MODULE_KEYS;
  let anyScreensDeclared = false;
  const list = raw["modules"];
  if (!isList(list) || list.length === 0) add("bad-modules", "modules.modules", "expected a non-empty array of modules");
  else for (const [i, m] of list.entries()) {
    const p = `modules.modules[${i}]`;
    if (!isRecord(m)) { add("bad-modules", p, isV2 ? "expected { id, screens?, block?, source? }" : "expected { id, screens, source? }"); continue; }
    for (const k of Object.keys(m)) if (!moduleKeys.includes(k)) add("bad-modules", `${p}.${k}`, `unknown key "${k}"`);
    const id = m["id"], label = m["label"], screens = m["screens"], source = m["source"];
    const validId = isSlug(id);
    const duplicate = validId && modules.some((x) => x.id === id);
    if (!validId) add("bad-modules", `${p}.id`, "module id must be a slug");
    if (duplicate) add("bad-modules", `${p}.id`, `duplicate module "${id}"`);
    if (isV2 && label !== undefined && (typeof label !== "string" || !isSafeLabel(label))) {
      add("bad-modules", `${p}.label`, "label must be safe plain text (<= 200 chars)");
    }
    if (source !== undefined && (typeof source !== "string" || !SOURCE.test(source))) {
      add("bad-modules", `${p}.source`, "source must be a same-origin path starting with /");
    }

    const hasBlockKey = isV2 && m["block"] !== undefined;
    if (isV2 && !hasBlockKey) {
      for (const k of BLOCK_ONLY_KEYS) {
        if (m[k] !== undefined) add("bad-modules", `${p}.${k}`, `"${k}" is only allowed when "block" is pinned`);
      }
    }

    if (screens !== undefined) {
      anyScreensDeclared = true;
      if (!isList(screens) || screens.length === 0 || !screens.every(isSlug)) {
        add("bad-modules", `${p}.screens`, "expected a non-empty array of screen ids");
      }
    } else if (!hasBlockKey) {
      add("bad-modules", `${p}.screens`, isV2 ? "expected a non-empty array of screen ids or a block pin" : "expected a non-empty array of screen ids");
    }

    let modMode: Mode | null = null;
    if (isV2) {
      const modModeRaw = m["mode"];
      modMode = modModeRaw === undefined ? null : (MODES.find((mm) => mm === modModeRaw) ?? null);
      if (modModeRaw !== undefined && modMode === null) {
        add("bad-modules", `${p}.mode`, `mode must be ${MODES.join("|")}`);
      } else if (modModeRaw === undefined && topMode === null && modeRaw === undefined) {
        add("bad-modules", `${p}.mode`, `mode must be ${MODES.join("|")} (or set top-level mode)`);
      }
    }
    const effectiveMode = modMode ?? topMode;

    let pinned: PinnedBlock | null = null;
    if (hasBlockKey) {
      const ref = parseBlockRef(m["block"]);
      if (ref === null) {
        add("bad-modules", `${p}.block`, 'block must be "<block-id>@<major>.<minor>.<patch>"');
      } else {
        pinned = readBlockMetadata(m, p, validId ? id : "invalid", ref, effectiveMode, add);
        if (validId && !duplicate) blocks.push(pinned);
      }
    }

    modules.push({
      id: validId ? id : "invalid",
      screens: isList(screens) ? screens.filter(isSlug) : [],
      source: typeof source === "string" ? source : null,
      mode: modMode,
      block: pinned,
    });
  }

  const screens = raw["screens"];
  if (screens === undefined) {
    if (!isV2 || anyScreensDeclared) {
      add("bad-modules", "modules.screens", "expected { <screenId>: { claim, escapeSlotLoc, estimatedRawLoc } }");
    }
  } else if (!isRecord(screens)) {
    add("bad-modules", "modules.screens", "expected { <screenId>: { claim, escapeSlotLoc, estimatedRawLoc } }");
  } else for (const [id, c] of Object.entries(screens)) {
    const p = `modules.screens.${id}`;
    if (!isRecord(c)) { add("bad-modules", p, "expected a claim object"); continue; }
    for (const k of Object.keys(c)) if (!CLAIM_KEYS.has(k)) add("bad-modules", `${p}.${k}`, `unknown key "${k}"`);
    const claim = c["claim"] === "bank-screen" || c["claim"] === "hybrid" ? c["claim"] : null;
    if (claim === null) add("bad-modules", `${p}.claim`, "claim must be bank-screen|hybrid");
    if (!isLoc(c["escapeSlotLoc"]) || !isLoc(c["estimatedRawLoc"])) add("bad-modules", p,
      `escapeSlotLoc and estimatedRawLoc must be integers 0..${LOC_MAX}`);
    claims.set(id, { claim: claim ?? "hybrid", escapeSlotLoc: isLoc(c["escapeSlotLoc"]) ? c["escapeSlotLoc"] : 0,
      estimatedRawLoc: isLoc(c["estimatedRawLoc"]) ? c["estimatedRawLoc"] : 0 });
  }

  let mode: Mode | null = topMode;
  if (isV2 && mode === null && modeRaw === undefined && modules.length > 0) {
    const first = modules[0]?.mode ?? null;
    if (first !== null && modules.every((m) => m.mode === first)) mode = first;
  }
  return { schema, mode, modules, blocks: sortBlocks(blocks), claims };
}

/** Validates a parsed modules.json object and returns its modules and deterministically sorted pinned blocks. */
export function parseModules(raw: unknown): ParsedModules {
  const issues: GenomeIssue[] = [];
  const add = (code: GenomeIssueCode, path: string, message: string): void => { issues.push({ code, path, message }); };
  const parsed = readModules(raw, add);
  return { schema: parsed.schema, mode: parsed.mode, modules: parsed.modules, blocks: parsed.blocks, issues };
}

/** Classifies one screen under the 85/15 ceiling. Integer maths only: escape * 10000 vs ceiling * raw. */
export function classify(escapeSlotLoc: number, estimatedRawLoc: number): { class: ScreenClass; escapeBp: number } {
  const raw = estimatedRawLoc === 0 ? 1 : estimatedRawLoc;
  return { class: escapeSlotLoc * 10_000 > ESCAPE_CEILING_BP * raw ? "hybrid" : "bank-screen", escapeBp: Math.floor((escapeSlotLoc * 10_000) / raw) };
}

/** Verifies a whole genome. Never throws for bad input; every problem is an issue with a path. */
export function checkGenome(files: GenomeFiles): GenomeReport {
  const issues: GenomeIssue[] = [];
  const add = (code: GenomeIssueCode, path: string, message: string): void => { issues.push({ code, path, message }); };
  const json = (name: string): unknown => {
    const text = files[name];
    if (text === undefined) return undefined;
    try { return parseJson(text, name); } catch (err) { add("bad-json", name, err instanceof Error ? err.message : "invalid JSON"); return undefined; }
  };
  for (const req of ["edg.json", "brand.json", "modules.json",
    "genome.lock"]) if (files[req] === undefined) add(req === "genome.lock" ? "lock-missing" : "missing-file", req, `${req} is required`);
  const specNames = Object.keys(files).filter((p) => SPEC_FILE.test(p)).toSorted();
  if (specNames.length === 0) add("missing-file", "screens/", "at least one screens/<id>.spec.json is required");
  for (const p of Object.keys(files)) if (p.startsWith("screens/") && !SPEC_FILE.test(p)) add("missing-file", p,
    "screen files must be screens/<slug>.spec.json");

  const edg = json("edg.json"), brand = json("brand.json"), data = json("data.json"), mods = json("modules.json");
  const specs = specNames.map((p) => json(p));
  const { schema, mode, modules, blocks, claims } = files["modules.json"] === undefined || mods === undefined
    ? { schema: null, mode: null, modules: [], blocks: [], claims: new Map<string, Claim>() }
    : readModules(mods, add);

  let dna: string | null = null;
  const organs = new Map<string, string>();
  const slots = new Map<string, number>();
  if (edg !== undefined && brand !== undefined && specs.every((s) => s !== undefined) && specs.length > 0) {
    try {
      const app = compileApp({ edg, brand, screens: specs, ...(data === undefined ? {} : { data }) });
      dna = app.dna.id;
      for (const s of specs) {
        if (!isRecord(s) || typeof s["id"] !== "string") continue;
        organs.set(s["id"], typeof s["organ"] === "string" ? s["organ"] : "");
        slots.set(s["id"], isList(s["escapeSlots"]) ? s["escapeSlots"].length : 0);
      }
    } catch (err) {
      if (err instanceof ScreenSpecError) for (const i of err.issues) add("compile", i.path, `[${i.code}] ${i.message}`);
      else if (err instanceof ContrastViolationError || err instanceof DnaError) add("compile", "brand.json", err.message);
      else throw err;
    }
  }

  const owner = new Map<string, string>();
  for (const [i, m] of modules.entries()) {
    for (const s of m.screens) {
      if (owner.has(s)) add("bad-modules", `modules.modules[${i}].screens`, `screen "${s}" is already in module "${owner.get(s) ?? ""}"`);
      else owner.set(s, m.id);
      if (organs.size > 0 && !organs.has(s)) add("unknown-screen", `modules.modules[${i}].screens`, `no screen "${s}" in screens/`);
    }
    const effectiveMode = m.mode ?? mode;
    if (effectiveMode === "live" && m.screens.length > 0 && m.source === null) {
      add("live-needs-source", `modules.modules[${i}].source`, `live module "${m.id}" needs a source path`);
    }
  }
  const needsTwinData = mode === "twin" || modules.some((m) => m.mode === "twin" && m.screens.length > 0);
  if (needsTwinData && files["data.json"] === undefined) add("twin-needs-data", "data.json", "twin mode serves the demo from data.json; it is missing");

  const screens: ScreenVerdict[] = [];
  for (const [id, organ] of organs) {
    const module = owner.get(id);
    if (module === undefined) add("unassigned-screen", "modules.modules", `screen "${id}" belongs to no module`);
    const c = claims.get(id);
    if (c === undefined) { add("bad-modules", `modules.screens.${id}`, `screen "${id}" needs an escape-hatch claim`); continue; }
    const v = classify(c.escapeSlotLoc, c.estimatedRawLoc);
    if (c.claim === "bank-screen" && v.class === "hybrid") add("escape-ceiling", `modules.screens.${id}`, `claims bank-screen but escape slots are ${
      (v.escapeBp / 100).toString()}% of raw LOC (ceiling ${(ESCAPE_CEILING_BP / 100).toString()}%): it is a hybrid`);
    if ((slots.get(id) ?? 0) === 0 && c.escapeSlotLoc > 0) add("escape-mismatch",
      `modules.screens.${id}.escapeSlotLoc`, `screen "${id}" declares no escapeSlots but claims ${c.escapeSlotLoc.toString()} escape LOC`);
    screens.push({ id, organ, module: module ?? "", claim: c.claim, class: v.class, escapeSlotLoc: c.escapeSlotLoc, estimatedRawLoc: c.estimatedRawLoc,
      escapeBp: v.escapeBp });
  }
  for (const id of claims.keys()) if (organs.size > 0 && !organs.has(id)) add("unknown-screen", `modules.screens.${id}`, `no screen "${id}" in screens/`);

  const table: Record<string, string> = {};
  for (const p of genomeFileNames(files)) table[p] = sha256Hex(files[p] ?? "");
  const digest = digestOf(table);
  const lockText = files["genome.lock"];
  if (lockText !== undefined) {
    let lock: unknown = null;
    try { lock = parseJson(lockText, "genome.lock"); } catch { add("lock-mismatch", "genome.lock", "genome.lock is not JSON"); }
    const locked = isRecord(lock) && isRecord(lock["files"]) ? lock["files"] : null;
    if (!isRecord(lock) || lock["$schema"] !== LOCK_SCHEMA || locked === null) add("lock-mismatch", "genome.lock", `expected { $schema: ${LOCK_SCHEMA},
      genome, files }`);
    else {
      for (const p of Object.keys(table)) if (locked[p] === undefined) add("lock-mismatch", `genome.lock.files.${p}`, `${
        p} is not in the lock (run genome lock)`);
      for (const [p, h] of Object.entries(locked)) {
        if (table[p] === undefined) add("lock-mismatch", `genome.lock.files.${p}`, `${p} is locked but missing`);
        else if (h !== table[p]) add("lock-mismatch", `genome.lock.files.${p}`, `${p} changed since it was locked`);
      }
      if (lock["genome"] !== digest && issues.every((i) => i.code !== "lock-mismatch")) add("lock-mismatch", "genome.lock.genome",
        "genome digest does not match the files");
    }
  }
  return { ok: issues.length === 0, schema, mode, dna, screens, blocks, issues, digest };
}
