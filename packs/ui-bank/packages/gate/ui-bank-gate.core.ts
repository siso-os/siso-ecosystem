/**
 * The anti-rewrite gate: a deterministic source scanner that flags hand-written UI the Bank already
 * ships as an organ. Pure: text in, findings + exception receipts out. The bin walks files.
 *
 *   UIB-01 raw <table> / role=grid|table          -> record-table organ
 *   UIB-02 useEffect(() => { fetch(...) }) in UI   -> typed EDG/contract hook
 *   UIB-03 .toFixed(2) near money words           -> formatMinorUnits
 *   UIB-04 hand-rolled modal/drawer               -> entity-detail-drawer organ
 *   UIB-05 hex / rgb() / hsl() colour literals     -> var(--siso-*) Design DNA tokens
 *   UIB-06 hand-rolled multi-step form state       -> form-wizard organ
 *   UIB-07 malformed escape hatch                  -> `ui-bank-exception: gap-<id> <reason>`
 *   UIB-08..20 craft (colour, motion, copy, figures, easing tokens, focus reveals, z-layers, slop gradients);
 *   UIB-21 opt-out contrast trap; UIB-22 abrupt/slow/stepped motion; UIB-23 layout-thrashing animation;
 *   UIB-24 AI-slop copy/emoji spam; UIB-25 neon glow shadows; UIB-26 100vh/viewport trap; UIB-27 positive tabindex;
 *   UIB-28 missing img alt text or unlabelled icon-only button (accessibility);
 *   UIB-29 unsafe raw HTML injection (XSS sink); UIB-30 target="_blank" missing rel="noopener" (opener leak);
 *   UIB-31 scaffold/placeholder copy or mass-stamped identical HTML template shells in a batch
 *   UIB-32 overlong UI sentence (>25 words) or bare code-only error message (microcopy clarity)
 *   UIB-33 form input missing accessible label or autocomplete on identity/contact fields
 *
 * Escape hatch: `// ui-bank-exception: gap-123 <reason>` (or `{/* ... *\/}` in JSX) on the line of
 * the finding or the line above suppresses it ONLY with a well-formed gap id and a reason, and every
 * suppression is returned as a GapReceipt input so each bypass feeds the self-iteration harvester.
 * An optional rule id first in the reason (`gap-123 UIB-01 vendor grid`) narrows it to that rule.
 *
 * Compiled organ output: a module whose line 1 is a valid `siso-ui-bank:sealed` seal (stamped by the
 * compiler over every byte below it) IS the organ, so the organ-shape rules (UIB-01/04/06) do not apply
 * to it; UIB-02/03/05/07 still do. One hand-edited byte breaks the seal and is itself a UIB-07 finding.
 */
import type { RawHit } from "./craft.core.ts";
import { craftHits } from "./craft.core.ts";
import { parseAttrs, scanTags } from "./tag-scan.core.ts";
import { GAP_ID, readModuleSeal } from "../shared/core/shared.api.ts";
import type { GapInput } from "../shared/index.ts";

export type RuleId = "UIB-01" | "UIB-02" | "UIB-03" | "UIB-04" | "UIB-05" | "UIB-06" | "UIB-07" | "UIB-08" | "UIB-09" | "UIB-10" | "UIB-11" | "UIB-12" |
  "UIB-13" | "UIB-14" | "UIB-15" | "UIB-16" | "UIB-17" | "UIB-18" | "UIB-19" | "UIB-20" | "UIB-21" | "UIB-22" | "UIB-23" | "UIB-24" | "UIB-25" | "UIB-26" |
    "UIB-27" | "UIB-28" | "UIB-29" | "UIB-30" | "UIB-31" | "UIB-32" | "UIB-33";
export type Finding = { rule: RuleId; file: string; line: number; message: string; suggest: string };
export type ExceptionUse = { gapId: string; reason: string; line: number; suppressed: Finding[] };
export type ScanResult = { file: string; sealed: boolean; findings: Finding[]; exceptions: ExceptionUse[]; gapInputs: GapInput[] };

export const RULES: Readonly<Record<RuleId, { suggest: string; organ: string | null }>> = {
  "UIB-01": { suggest: "use the record-table organ (ui_bank_query 'table')", organ: "record-table" },
  "UIB-02": { suggest: "use a typed EDG/contract data hook, not fetch in useEffect", organ: null },
  "UIB-03": { suggest: "store money as integer minor units and render with formatMinorUnits()", organ: null },
  "UIB-04": { suggest: "use the entity-detail-drawer organ", organ: "entity-detail-drawer" },
  "UIB-05": { suggest: "use var(--siso-*) Design DNA tokens; colours live in brand.json", organ: null },
  "UIB-06": { suggest: "use the form-wizard organ", organ: "form-wizard" },
  "UIB-07": { suggest: "write `ui-bank-exception: gap-<id> <reason>` (log the gap with ui_bank_log_gap first)", organ: null },
  "UIB-08": { suggest: "use var(--ui-*) or var(--dna-*) colour tokens", organ: null },
  "UIB-09": { suggest: "enumerate transform and opacity", organ: null },
  "UIB-10": { suggest: "keep hover weight stable", organ: null },
  "UIB-11": { suggest: "use DNA body, display or mono tokens", organ: null },
  "UIB-12": { suggest: "allow copying, pasting and selecting data", organ: null },
  "UIB-13": { suggest: "use a DNA surface token", organ: null },
  "UIB-14": { suggest: "handle empty, loading and error states", organ: null },
  "UIB-15": { suggest: "subtract parent padding from the outer radius", organ: null },
  "UIB-16": { suggest: "enter from scale(0.95) with opacity, use spacing tokens, add tabular-nums or ui-num to figures", organ: null },
  "UIB-17": { suggest: "use named DNA easing tokens var(--ui-easing) or var(--ease-*) on UI state transitions", organ: null },
  "UIB-18": { suggest: "pair hover-only opacity reveals with focus-visible:opacity-100 or group-focus-within:opacity-100", organ: null },
  "UIB-19": { suggest: "use DNA z-layer tokens instead of arbitrary z-index >= 999 magic numbers", organ: null },
  "UIB-20": { suggest: "use DNA surface tokens instead of purple/indigo-to-pink linear gradients", organ: null },
  "UIB-21": { suggest: "give decline the same legibility as confirm: APCA Lc 45 or more, full opacity, 11px or larger", organ: null },
  "UIB-22": { suggest: "keep interactive transitions between 1ms and 650ms and never use stepped easing", organ: null },
  "UIB-23": { suggest: "animate transform and opacity, never width, height, top or left", organ: null },
  "UIB-24": { suggest: "replace AI-slop placeholder text, buzzwords, or decorative emoji with plain domain copy", organ: null },
  "UIB-25": { suggest: "use DNA elevation tokens var(--ui-shadow-card) or var(--ui-shadow-overlay) instead of neon glow shadows", organ: null },
  "UIB-26": { suggest: "use min-height: 100dvh or min-h-dvh instead of fixed 100vh, and include a viewport meta tag", organ: null },
  "UIB-27": { suggest: "use a native button for actions and keep natural focus order with tabindex 0 or -1", organ: null },
  "UIB-28": { suggest: "add alt=\"...\" (or alt=\"\" for decorative images) on images and aria-label on icon-only buttons", organ: null },
  "UIB-29": { suggest: "render structured React/DOM nodes instead of raw HTML sinks (or sanitize with a signed gap)", organ: null },
  "UIB-30": { suggest: "pair target=\"_blank\" links with rel=\"noopener noreferrer\" to block reverse tabnabbing", organ: null },
  "UIB-31": { suggest: "replace scaffold placeholder copy and stamped template clones with genuinely distinct domain layout and verified copy",
    organ: null },
  "UIB-32": { suggest: "keep UI sentences to 25 words or fewer and replace bare error codes with what happened and what to do next", organ: null },
  "UIB-33": { suggest: "associate every input with a label (or aria-label) and set autocomplete on email, phone, password, url, name and postcode fields",
    organ: null },
};

const UI_EXT = /\.(tsx|jsx|vue|svelte|html)$/i;
const STYLE_EXT = /\.(css|scss|sass|less)$/i;
const CODE_EXT = /\.(tsx|jsx|ts|js|mjs|cjs|vue|svelte|html)$/i;
/** The Bank's own organ source may implement tables, drawers and wizards. Repo names never exempt a path. */
export const isBankPath = (file: string): boolean => /(^|\/)packages\/organs\//.test(file);
/** Brand/DNA compiler files are where colour literals belong. */
export const isDnaPath = (file: string): boolean => /(^|\/)brand\.json$|(^|\/)(design-dna|dna)\/|\.dna\.(ts|css|json)$|(^|\/)tokens\.css$/.test(file);

/**
 * Blanks out comment bodies (keeping line structure) so code rules never match inside comments.
 * Quote state resets at each newline for ' and ", which keeps a JSX apostrophe ("Don't") from
 * swallowing the rest of the file.
 */
export function maskComments(source: string): string {
  let out = "";
  let mode: "code" | "line" | "block" | "'" | '"' | "`" = "code";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charAt(i);
    const next = source.charAt(i + 1);
    if (ch === "\n") {
      out += ch;
      if (mode === "line" || mode === "'" || mode === '"') mode = "code";
      continue;
    }
    switch (mode) {
      case "code":
        if (ch === "/" && next === "/" && source.charAt(i - 1) !== ":") { mode = "line"; out += "  "; i += 1; }
        else if (ch === "/" && next === "*") { mode = "block"; out += "  "; i += 1; }
        else { if (ch === "'" || ch === '"' || ch === "`") mode = ch; out += ch; }
        break;
      case "line": out += " "; break;
      case "block":
        if (ch === "*" && next === "/") { mode = "code"; out += "  "; i += 1; } else out += " ";
        break;
      default:
        if (ch === "\\") { out += ch + next; i += 1; break; }
        if (ch === mode) mode = "code";
        out += ch;
    }
  }
  return out;
}

const MONEY = /\$(?!\{)|price|amount|payout|total|balance|cost|fee|revenue|salary|wage|£|€/i;
const HEX = /(^|[\s:"'`([,=])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/;
const FUNC_COLOR = /\b(rgba?|hsla?)\(\s*\d/;
/** Only inside a comment opener: a string that happens to contain the phrase is not a hatch. */
const EXCEPTION = /(?:\/\/|\/\*|<!--)\s*ui-bank-exception:?(.*)$/;
const RAW_HTML_SINK = /\bdangerouslySetInnerHTML\b|\.(?:inner|outer)HTML\s*=|\bdocument\.write\s*\(/;
const SCAFFOLD_COPY = /\bconcept section\b|\bfinal copy comes from\b|\breplace with real\b|\bplaceholder copy\b|\[(?:company|client|brand) name\]/i;
const BARE_ERROR_CODE = /<(?:p|span|div|strong|em)\b[^>]*>\s*(?:ERR_[A-Z0-9_]{3,}|(?:Error|HTTP)\s+[45]\d{2})\s*<\//i;
const PARA_COPY = /<p\b[^>]*>([^<]+)<\/p>/gi;
const AUTOFILL_TYPES = new Set(["email", "tel", "password", "url"]);
const AUTOFILL_NAMES = new Set(["email", "phone", "tel", "fullname", "firstname", "lastname", "postalcode", "zip"]);
const NON_TEXT_TYPES = new Set(["hidden", "submit", "button", "reset", "image"]);

function isPropSuppliedId(source: string, idExpr: string, isDynamic: boolean): boolean {
  if (!isDynamic || idExpr === "") return false;
  if (/^props\.[A-Za-z_$][\w$]*$/.test(idExpr)) return true;
  if (!/^[A-Za-z_$][\w$]*$/.test(idExpr)) return false;
  if (new RegExp(`\\b${idExpr}\\s*=\\s*(?:React\\.)?useId\\s*\\(`).test(source)) return false;
  return new RegExp(`\\(\\s*\\{[^}]*\\b${idExpr}\\b`).test(source);
}

function detect(file: string, lines: readonly string[], sealedOrgan: boolean, brand = true): RawHit[] {
  const hits: RawHit[] = [];
  const ui = UI_EXT.test(file);
  const style = STYLE_EXT.test(file);
  const code = CODE_EXT.test(file);
  const bank = !brand || sealedOrgan || isBankPath(file);
  const window = (i: number, before: number, after: number): string => lines.slice(Math.max(0, i - before), i + after + 1).join("\n");

  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    if (ui && !bank && (/<table[\s>]/i.test(line) || /role\s*=\s*\{?["'](grid|table)["']/.test(line))) {
      hits.push({ rule: "UIB-01", line: n, message: "hand-written table/grid" });
    }
    if (brand && ui && /\buseEffect\s*\(/.test(line) && /\bfetch\s*\(|\baxios\s*[.(]/.test(window(i, 0, 8))) {
      hits.push({ rule: "UIB-02", line: n, message: "raw fetch inside useEffect" });
    }
    if (brand && code && /\.toFixed\(\s*2\s*\)/.test(line) && MONEY.test(window(i, 1, 1))) {
      hits.push({ rule: "UIB-03", line: n, message: "float money formatting with toFixed(2)" });
    }
    if (ui && !bank) {
      const overlay = /\bfixed\b/.test(line) && /\binset-0\b/.test(line) && /\bz-(50|\[\d+\])/.test(window(i, 1, 1));
      const dialog = /role\s*=\s*\{?["'](dialog|alertdialog)["']|aria-modal\s*=/.test(line);
      if (overlay || dialog) hits.push({ rule: "UIB-04", line: n,
        message: overlay ? "hand-rolled fixed overlay modal/drawer" : "hand-rolled role=dialog" });
    }
    if (brand && (ui || style) && !isDnaPath(file)) {
      const outside = line.replace(/--(?:ui|dna)-[\w-]+\s*:[^;{}]+;?|(?:-webkit-)?mask-image\s*:[^;{}]+;?/gi, "");
      const hex = HEX.exec(outside);
      const isAnchor = hex !== null && /(href|to|id)\s*=\s*["'{`]*$/.test(outside.slice(0, hex.index + (hex[1]?.length ?? 0)));
      if ((hex && !isAnchor) || FUNC_COLOR.test(outside)) hits.push({ rule: "UIB-05", line: n, message: "hard-coded colour literal" });
    }
    if (code && RAW_HTML_SINK.test(line)) {
      hits.push({ rule: "UIB-29", line: n, message: "unsafe raw HTML injection sink" });
    }
    if (ui && SCAFFOLD_COPY.test(line)) {
      hits.push({ rule: "UIB-31", line: n, message: "scaffold/placeholder copy left in UI markup" });
    }
  }

  const joined = lines.join("\n");
  if (ui) {
    const lineAtIdx = (idx: number): number => joined.slice(0, idx).split("\n").length;
    const tags = scanTags(joined);
    const labelledIds = new Set<string>();
    for (const tag of tags) {
      if (tag.closing) continue;
      const lower = tag.name.toLowerCase();
      if (lower === "a") {
        const parsed = parseAttrs(tag.attrs);
        const rel = parsed.values.get("rel") ?? "";
        if ((parsed.values.get("target") ?? "").toLowerCase() === "_blank" && !/\bnoopener\b/i.test(rel)) {
          hits.push({ rule: "UIB-30", line: lineAtIdx(tag.start), message: 'target="_blank" link missing rel="noopener"' });
        }
      } else if (lower === "label") {
        const parsed = parseAttrs(tag.attrs);
        const forVal = parsed.values.get("htmlfor") ?? parsed.values.get("for") ?? "";
        if (forVal !== "") labelledIds.add(forVal);
      }
    }
    if (BARE_ERROR_CODE.test(joined)) {
      for (const m of joined.matchAll(new RegExp(BARE_ERROR_CODE.source, "gi"))) {
        hits.push({ rule: "UIB-32", line: lineAtIdx(m.index), message: "bare error code with no explanation or next step" });
      }
    }
    for (const m of joined.matchAll(PARA_COPY)) {
      const text = (m[1] ?? "").replace(/\{[^}]*\}/g, " ").replace(/\s+/g, " ").trim();
      for (const sentence of text.split(/[.!?]+\s+/)) {
        const wc = sentence.trim().split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
        if (wc > 25) {
          hits.push({ rule: "UIB-32", line: lineAtIdx(m.index), message: `UI sentence has ${wc} words (limit 25)` });
          break;
        }
      }
    }
    let labelDepth = 0;
    for (const tag of tags) {
      const lower = tag.name.toLowerCase();
      if (lower === "label") {
        if (tag.closing) labelDepth = Math.max(0, labelDepth - 1);
        else if (!tag.selfClosing) labelDepth += 1;
        continue;
      }
      if (tag.closing || tag.name !== "input") continue;
      const parsed = parseAttrs(tag.attrs);
      const typeVal = (parsed.values.get("type") ?? "").toLowerCase();
      const hiddenAttr = parsed.values.get("hidden");
      const ariaHidden = (parsed.values.get("aria-hidden") ?? "").toLowerCase();
      const unreachable = NON_TEXT_TYPES.has(typeVal) || (hiddenAttr !== undefined && hiddenAttr !== "false") ||
        (parsed.values.has("aria-hidden") && (ariaHidden === "" || ariaHidden === "true"));
      if (unreachable || parsed.hasSpread) continue;
      const idVal = parsed.values.get("id") ?? "";
      const hasLabel = labelDepth > 0 || parsed.values.has("aria-label") || parsed.values.has("aria-labelledby") ||
        parsed.values.has("title") || (idVal !== "" && (labelledIds.has(idVal) || isPropSuppliedId(joined, idVal, parsed.dynamic.has("id"))));
      if (!hasLabel) hits.push({ rule: "UIB-33", line: lineAtIdx(tag.start), message: "form input lacks associated label or aria-label" });
      const nameVal = (parsed.values.get("name") ?? "").toLowerCase();
      if ((AUTOFILL_TYPES.has(typeVal) || AUTOFILL_NAMES.has(nameVal)) && !parsed.values.has("autocomplete") && !parsed.values.has("auto-complete")) {
        hits.push({ rule: "UIB-33", line: lineAtIdx(tag.start), message: "identity/contact input missing autocomplete attribute" });
      }
    }
  }
  if (ui && !bank && /<form[\s>]/.test(joined)) {
    const at = lines.findIndex((l) => /\b(step|currentStep|activeStep)\s*===?\s*\d|\bsetStep\s*\(|\b(currentStep|activeStep)\b/.test(l));
    if (at >= 0) hits.push({ rule: "UIB-06", line: at + 1, message: "hand-rolled multi-step form state" });
  }
  if (isScannable(file)) {
    const legacyLines = new Set(hits.filter((hit) => hit.rule === "UIB-05").map((hit) => hit.line));
    hits.push(...craftHits(joined, isDnaPath(file), sealedOrgan, legacyLines, bank, brand));
  }
  return hits;
}

// External code has no module seals, organ contracts, or exception comments. New rules are opt-in.
const UNIVERSAL = new Set<RuleId>([
  "UIB-09", "UIB-10", "UIB-12", "UIB-18", "UIB-21", "UIB-22", "UIB-23", "UIB-24",
  "UIB-26", "UIB-27", "UIB-28", "UIB-29", "UIB-30", "UIB-31", "UIB-32", "UIB-33",
]);

export function scanUniversal(file: string, source: string): Finding[] {
  const hits = detect(file, maskComments(source).split("\n"), false, false);
  return hits.filter(hit => UNIVERSAL.has(hit.rule))
    .map(hit => ({ ...hit, file, suggest: RULES[hit.rule].suggest }))
    .toSorted((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

const HATCHABLE: readonly RuleId[] = (Object.keys(RULES) as RuleId[]).filter((r) => r !== "UIB-07");

type Hatch = { line: number; gapId: string; reason: string; rule: RuleId | null; valid: boolean; problem: string };

function readHatches(lines: readonly string[]): Hatch[] {
  const out: Hatch[] = [];
  for (const [i, line] of lines.entries()) {
    const m = EXCEPTION.exec(line);
    if (!m) continue;
    const body = (m[1] ?? "").replace(/\*\/\s*\}?\s*$/, "").replace(/-->\s*$/, "").trim();
    const [first = "", ...rest] = body.split(/\s+/);
    const gapId = GAP_ID.test(first) ? first : "";
    const words = gapId ? rest : [first, ...rest].filter(Boolean);
    const ruleWord = words[0] ?? "";
    const rule = HATCHABLE.find((r) => r === ruleWord) ?? null;
    const reason = (rule ? words.slice(1) : words).join(" ").trim();
    const problem = !gapId ? "missing or malformed gap id" : reason.length < 3 ? "missing reason" : "";
    out.push({ line: i + 1, gapId, reason, rule, valid: problem === "", problem });
  }
  return out;
}

export function scanSource(file: string, source: string, repoId = "local"): ScanResult {
  const lines = maskComments(source).split("\n");
  const rawLines = source.split("\n");
  const seal = readModuleSeal(source);
  const hits = detect(file, lines, seal.state === "valid");
  if (seal.state === "broken") hits.push({ rule: "UIB-07", line: 1,
    message: "broken siso-ui-bank seal: a compiled module was edited by hand (recompile from its spec, or log a gap)" });
  const hatches = readHatches(rawLines);
  const findings: Finding[] = [];
  const uses = new Map<number, ExceptionUse>();

  for (const hit of hits) {
    const finding: Finding = { rule: hit.rule, file, line: hit.line, message: hit.message, suggest: RULES[hit.rule].suggest };
    const hatch = hatches.find((h) => h.valid && (h.line === hit.line || h.line === hit.line - 1) && (h.rule === null || h.rule === hit.rule));
    if (!hatch) { findings.push(finding); continue; }
    const use = uses.get(hatch.line) ?? { gapId: hatch.gapId, reason: hatch.reason, line: hatch.line, suppressed: [] };
    use.suppressed.push(finding);
    uses.set(hatch.line, use);
  }
  for (const hatch of hatches) {
    if (!hatch.valid) findings.push({ rule: "UIB-07", file, line: hatch.line,
      message: `unsigned escape hatch: ${hatch.problem}`, suggest: RULES["UIB-07"].suggest });
  }
  const ordered = findings.toSorted((a, b) => a.line - b.line || (a.rule < b.rule ? -1 : 1));
  const exceptions = [...uses.values()].toSorted((a, b) => a.line - b.line);
  const gapInputs: GapInput[] = exceptions.map((use) => {
    const first = use.suppressed[0];
    return {
      gapId: use.gapId, repoId, screenIntent: `${file}:${use.line}`.slice(-200),
      blockedOrgan: first ? RULES[first.rule].organ : null,
      reason: `${use.suppressed.map((f) => f.rule).join(",")} ${use.reason}`.slice(0, 500),
      // Upper bound: the size of the file carrying the bypass.
      customLocWritten: Math.max(1, rawLines.length), tokensSpentEst: null,
    };
  });
  return { file, sealed: seal.state === "valid", findings: ordered, exceptions, gapInputs };
}

export const isScannable = (file: string): boolean => CODE_EXT.test(file) || STYLE_EXT.test(file);

const HTML_EXT = /\.html$/i;
const TAG_TOKEN = /<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi;

/** Extracts normalized HTML tag skeleton tokens for structural template-clone detection. */
export function domSkeleton(html: string): string[] {
  const withoutHead = html.replace(/<head\b[\s\S]*?<\/head>/gi, "").replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)>/gi, "");
  const tokens: string[] = [];
  for (const m of withoutHead.matchAll(TAG_TOKEN)) {
    const raw = m[0];
    const tag = (m[1] ?? "").toLowerCase();
    if (tag !== "") tokens.push(raw.startsWith("</") ? `/${tag}` : tag);
  }
  return tokens;
}

/** Multiset Dice similarity over ordered tag trigrams (0..1); pure, O(n). */
export function skeletonSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length < 12 || b.length < 12) return 0;
  const trigrams = (seq: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let i = 0; i <= seq.length - 3; i += 1) {
      const k = `${seq[i] ?? ""}>${seq[i + 1] ?? ""}>${seq[i + 2] ?? ""}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  };
  const ma = trigrams(a);
  const mb = trigrams(b);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const [k, count] of ma) {
    totalA += count;
    const other = mb.get(k);
    if (other !== undefined) overlap += Math.min(count, other);
  }
  for (const count of mb.values()) totalB += count;
  return totalA + totalB === 0 ? 0 : (2 * overlap) / (totalA + totalB);
}

/**
 * Flags sibling standalone HTML pages in the same scan batch that share >= threshold (default 0.90)
 * identical DOM skeleton trigrams — catching mass-stamped template swaps that pass single-file rules.
 */
export function checkBatchTemplates(
  entries: readonly { readonly file: string; readonly source: string }[],
  threshold = 0.9,
): Finding[] {
  const docs = entries
    .filter((e) => HTML_EXT.test(e.file) && /<!doctype\s+html|<html\b/i.test(e.source) && !readModuleSeal(e.source).state.startsWith("valid"))
    .map((e) => ({ file: e.file, skeleton: domSkeleton(e.source) }))
    .filter((d) => d.skeleton.length >= 16);
  const findings: Finding[] = [];
  for (let i = 1; i < docs.length; i += 1) {
    const cur = docs[i];
    if (cur === undefined) continue;
    let bestSim = 0;
    let bestPeer = "";
    for (let j = 0; j < i; j += 1) {
      const prev = docs[j];
      if (prev === undefined) continue;
      const sim = skeletonSimilarity(cur.skeleton, prev.skeleton);
      if (sim > bestSim) { bestSim = sim; bestPeer = prev.file; }
    }
    if (bestSim >= threshold && bestPeer !== "") {
      findings.push({
        rule: "UIB-31",
        file: cur.file,
        line: 1,
        message: `stamped template clone (${Math.round(bestSim * 100)}% DOM skeleton similarity to ${bestPeer})`,
        suggest: RULES["UIB-31"].suggest,
      });
    }
  }
  return findings;
}
