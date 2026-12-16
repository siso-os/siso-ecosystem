// The ui-hub MIT pack as typed data: the curated component catalogue (corpus/ui/catalogue.json), the licence fence
// (licence-fence.json), the planet library catalogue (corpus/ui/planet-libraries.json) and the 86-slot taxonomy.
// Every UI component a SISO product ships names a curated id; a blocked, Pro-tier, unknown or pending id never passes.
// JSON enters only through the contract's readJsonFile and is narrowed field by field: no casts, no `any`.
import { field, isRecord, readJsonFile, strings, textOf } from "../contract/contract.api.ts";

export type LibraryLicenceStatus = "permissive" | "blocked" | "unknown";
export interface LibraryLicenceVerdict {
  readonly status: LibraryLicenceStatus;
  readonly name: string | null;
  readonly repo: string | null;
  /** The exact SPDX id recorded by the live probe (NOASSERTION for blocked repos), or null when none was found. */
  readonly spdx: string | null;
  readonly verdict: string;
  readonly reason: string;
}

export interface CuratedComponent {
  readonly id: string;
  readonly kind: string;
  readonly lib: string | null;
  readonly title: string | null;
  readonly spdx: string | null;
  readonly sourceRepo: string | null;
  /** LF-7 note for siso-own rows derived from a third-party source, else null. */
  readonly attribution: string | null;
}
export interface CuratedPick { readonly category: string; readonly pick: string; readonly lib: string | null; readonly install: string | null }
export interface UiCatalogue {
  readonly schema: string;
  readonly components: ReadonlyMap<string, CuratedComponent>;
  readonly picks: readonly CuratedPick[];
}

export interface HubLibrary {
  readonly id: string;
  readonly name: string;
  readonly repo: string | null;
  readonly spdx: string | null;
  readonly verdict: string;
  readonly allowTiers: readonly string[];
  readonly note: string | null;
}
export interface PlanetLibrary {
  readonly name: string;
  readonly repo: string | null;
  readonly spdx: string;
  readonly verdict: string;
  readonly install: string | null;
  readonly note: string | null;
}
export interface LicenceFence {
  readonly schema: string;
  readonly allowedSpdx: readonly string[];
  readonly rules: readonly { readonly id: string; readonly rule: string }[];
  readonly findingCodes: readonly string[];
  readonly hubLibraries: readonly HubLibrary[];
  readonly planetBlocked: readonly PlanetLibrary[];
  readonly planetAllowed: readonly PlanetLibrary[];
}
export interface PlanetLibraries {
  readonly schema: string;
  readonly permissive: readonly PlanetLibrary[];
  readonly blocked: readonly PlanetLibrary[];
}
export interface UiTaxonomySlot { readonly category: string; readonly group: string; readonly match: readonly string[]; readonly pick: string | null }
export interface UiTaxonomy {
  readonly principles: readonly { readonly id: string; readonly slug: string }[];
  readonly taxonomy: readonly UiTaxonomySlot[];
}

export type ComponentRejection = "unknown-id" | "blocked-library" | "pro-tier";
export type ComponentVerdict =
  | { readonly id: string; readonly allowed: true; readonly component: CuratedComponent }
  | { readonly id: string; readonly allowed: false; readonly rejection: ComponentRejection; readonly reason: string };

const CATALOGUE_URL = new URL("../../corpus/ui/catalogue.json", import.meta.url);
const PLANET_URL = new URL("../../corpus/ui/planet-libraries.json", import.meta.url);
const FENCE_URL = new URL("./licence-fence.json", import.meta.url);
const TAXONOMY_URL = new URL("./taxonomy.json", import.meta.url);

/** Code-point order, so sorted output never depends on the host locale. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const str = (v: unknown): string | null =>(typeof v === "string" && v.length > 0 ? v : null);
const rows = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
function need(v: unknown, what: string): string {
  const s = str(v);
  if (s === null) throw new Error(`ui-recipes catalogue: ${what} is missing or not a string`);
  return s;
}
function schemaOf(doc: unknown, expected: string, file: string): string {
  const schema = textOf(field(doc, "schema"));
  if (schema !== expected) throw new Error(`ui-recipes catalogue: ${file} has schema "${schema}", expected "${expected}"`);
  return schema;
}

function planetRow(v: unknown): PlanetLibrary {
  return {
    name: need(field(v, "name"), "library name"),
    repo: str(field(v, "repo")),
    spdx: textOf(field(v, "spdxLicense"), "NONE"),
    verdict: textOf(field(v, "licenceVerdict") ?? field(v, "verdict"), "UNKNOWN"),
    install: str(field(v, "install")),
    note: str(field(v, "note")),
  };
}

/** Parse an already-read catalogue document (exported so tests and the gate can feed planted fixtures). */
export function parseUiCatalogue(doc: unknown): UiCatalogue {
  const schema = schemaOf(doc, "siso.ui-curated-components/v1", "catalogue.json");
  const components = new Map<string, CuratedComponent>();
  for (const v of rows(field(doc, "libraryItems"))) {
    const id = need(field(v, "id"), "libraryItems[].id");
    components.set(id, {
      id, kind: textOf(field(v, "kind"), "component"), lib: str(field(v, "lib")), title: str(field(v, "title")),
      spdx: str(field(v, "spdxLicense")), sourceRepo: str(field(v, "sourceRepo")), attribution: null,
    });
  }
  for (const v of rows(field(doc, "sisoOwn"))) {
    const id = need(field(v, "id"), "sisoOwn[].id");
    components.set(id, { id, kind: "siso-own", lib: null, title: null, spdx: "MIT", sourceRepo: null, attribution: str(field(v, "attribution")) });
  }
  const picks = rows(field(doc, "picks")).map((v): CuratedPick => ({
    category: need(field(v, "category"), "picks[].category"), pick: need(field(v, "pick"), "picks[].pick"),
    lib: str(field(v, "lib")), install: str(field(v, "install")),
  }));
  return { schema, components, picks };
}

export function parseLicenceFence(doc: unknown): LicenceFence {
  const schema = schemaOf(doc, "siso.ui-licence-fence/v1", "licence-fence.json");
  const codes = field(doc, "findingCodes");
  return {
    schema,
    allowedSpdx: strings(field(doc, "allowedSpdx")),
    rules: rows(field(doc, "rules")).map((v) => ({ id: need(field(v, "id"), "rules[].id"), rule: need(field(v, "rule"), "rules[].rule") })),
    findingCodes: isRecord(codes) ? Object.keys(codes).toSorted(byText) : [],
    hubLibraries: rows(field(doc, "hubLibraries")).map((v): HubLibrary => ({
      id: need(field(v, "id"), "hubLibraries[].id"), name: need(field(v, "name"), "hubLibraries[].name"), repo: str(field(v, "repo")),
      spdx: str(field(v, "liveSpdx")), verdict: need(field(v, "verdict"), "hubLibraries[].verdict"),
      allowTiers: strings(field(v, "allowTiers")), note: str(field(v, "note")),
    })),
    planetBlocked: rows(field(doc, "planetBlocked")).map(planetRow),
    planetAllowed: rows(field(doc, "planetAllowedRepos")).map(planetRow),
  };
}

export function parsePlanetLibraries(doc: unknown): PlanetLibraries {
  const schema = schemaOf(doc, "siso.ui-libraries-planet/v1", "planet-libraries.json");
  return { schema, permissive: rows(field(doc, "permissiveEntries")).map(planetRow), blocked: rows(field(doc, "blockedEntries")).map(planetRow) };
}

export function parseUiTaxonomy(doc: unknown): UiTaxonomy {
  return {
    principles: rows(field(doc, "principles")).map((v) => ({ id: need(field(v, "id"), "principles[].id"), slug: need(field(v, "slug"), "principles[].slug") })),
    taxonomy: rows(field(doc, "taxonomy")).map((v): UiTaxonomySlot => ({
      category: need(field(v, "category"), "taxonomy[].category"), group: textOf(field(v, "group")),
      match: strings(field(v, "match")), pick: str(field(v, "pick")),
    })),
  };
}

let catalogueMemo: UiCatalogue | undefined;
let fenceMemo: LicenceFence | undefined;
let planetMemo: PlanetLibraries | undefined;
let taxonomyMemo: UiTaxonomy | undefined;

export function loadUiCatalogue(): UiCatalogue {
  catalogueMemo ??= parseUiCatalogue(readJsonFile(CATALOGUE_URL.pathname));
  return catalogueMemo;
}
export function loadLicenceFence(): LicenceFence {
  fenceMemo ??= parseLicenceFence(readJsonFile(FENCE_URL.pathname));
  return fenceMemo;
}
export function loadPlanetLibraries(): PlanetLibraries {
  planetMemo ??= parsePlanetLibraries(readJsonFile(PLANET_URL.pathname));
  return planetMemo;
}
export function loadUiTaxonomy(): UiTaxonomy {
  taxonomyMemo ??= parseUiTaxonomy(readJsonFile(TAXONOMY_URL.pathname));
  return taxonomyMemo;
}

/** Lower-case slug: "React Bits" -> "react-bits", "DavidHDev/react-bits" -> "davidhdev-react-bits". */
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Every key a library answers to: its full repo, the repo's last segment, the name's slug and (hub rows) its id. */
function keysOf(name: string, repo: string | null, id: string | null = null): string[] {
  const keys = [slug(name)];
  if (repo !== null) keys.push(repo.toLowerCase(), slug(repo.split("/").at(-1) ?? repo));
  if (id !== null) keys.push(slug(id));
  return keys.filter((k) => k.length > 0);
}

/** The lookup key for a caller's text: a GitHub URL, `owner/repo`, an npm-ish `@scope/name` or a display name. */
function lookupKeys(raw: string): string[] {
  const t = raw.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const lower = t.toLowerCase().replace(/^@/, "");
  const out = new Set<string>([lower, slug(t)]);
  if (lower.includes("/")) out.add(slug(lower.split("/").at(-1) ?? lower));
  return [...out].filter((k) => k.length > 0);
}

const permissiveVerdict = (verdict: string): boolean => verdict === "ALLOW" || verdict.startsWith("PERMISSIVE");

/**
 * Licence status of a library named by repo (`owner/repo`, GitHub URL) or name (`React Bits`, `react-bits`, `kobra`).
 * Blocked rows win over permissive ones, so a name shared by both resolves to blocked (fail closed).
 */
export function checkLibraryLicence(repoOrName: string): LibraryLicenceVerdict {
  const keys = lookupKeys(repoOrName);
  const hit = (cands: readonly string[]): boolean => cands.some((c) => keys.includes(c));
  const fence = loadLicenceFence();
  const planet = loadPlanetLibraries();
  const blocked: PlanetLibrary[] = [...planet.blocked, ...fence.planetBlocked];
  for (const b of blocked) {
    if (hit(keysOf(b.name, b.repo))) {
      return { status: "blocked", name: b.name, repo: b.repo, spdx: b.spdx, verdict: b.verdict, reason: `${b.verdict}: ${b.note ?? "reference-only (LF-2)"}` };
    }
  }
  for (const h of fence.hubLibraries) {
    if (!hit(keysOf(h.name, h.repo, h.id))) continue;
    const reason = `${h.verdict}${h.note === null ? "" : `: ${h.note}`}`;
    if (h.verdict === "ALLOW") return { status: "permissive", name: h.name, repo: h.repo, spdx: h.spdx, verdict: h.verdict, reason };
    if (h.verdict.startsWith("PENDING")) return { status: "unknown", name: h.name, repo: h.repo, spdx: h.spdx, verdict: h.verdict, reason };
    return { status: "blocked", name: h.name, repo: h.repo, spdx: h.spdx, verdict: h.verdict, reason };
  }
  for (const p of [...planet.permissive, ...fence.planetAllowed]) {
    if (hit(keysOf(p.name, p.repo)) && fence.allowedSpdx.includes(p.spdx) && permissiveVerdict(p.verdict === "UNKNOWN" ? "PERMISSIVE" : p.verdict)) {
      return { status: "permissive", name: p.name, repo: p.repo, spdx: p.spdx, verdict: p.verdict, reason: `${p.spdx} (live-verified, LF-1)` };
    }
  }
  const reason = `"${repoOrName}" is not in the planet catalogue or the hub fence`;
  return { status: "unknown", name: null, repo: null, spdx: null, verdict: "UNKNOWN", reason };
}

/** A Pro/paid tier marker as a whole id segment: `arc:pro-dashboard`, `heroui-pro:x`, `@mui/x-data-grid-pro`, `pro/table`. */
export const PRO_TIER = /(^|[-:/@_.])pro($|[-:/_.])/i;

/** The full verdict for a `// uihub: <id>` provenance id (LF-4, LF-6). */
export function classifyComponent(id: string): ComponentVerdict {
  const clean = id.trim();
  if (PRO_TIER.test(clean)) return { id: clean, allowed: false, rejection: "pro-tier", reason: `"${clean}" names a Pro/paid tier item (LF-4)` };
  const lib = clean.includes(":") ? clean.slice(0, clean.indexOf(":")) : clean;
  const licence = lib === "siso" ? null : checkLibraryLicence(lib);
  if (licence !== null && licence.status === "blocked") {
    return { id: clean, allowed: false, rejection: "blocked-library", reason: `library "${lib}" is blocked: ${licence.reason}` };
  }
  const component = loadUiCatalogue().components.get(clean);
  if (component === undefined) return { id: clean, allowed: false, rejection: "unknown-id", reason: `"${clean}" is not in corpus/ui/catalogue.json` };
  if (component.lib !== null) {
    const hub = loadLicenceFence().hubLibraries.find((h) => h.id === component.lib);
    if (hub === undefined || hub.verdict !== "ALLOW" || !hub.allowTiers.includes("free")) {
      return { id: clean, allowed: false, rejection: "blocked-library", reason: `library "${component.lib}" is not ALLOW with a free tier in the fence` };
    }
  }
  return { id: clean, allowed: true, component };
}

export const isAllowedComponent = (id: string): boolean => classifyComponent(id).allowed;

/** The curated pick id for a taxonomy category, or null (no pick, or the pick is pending verification). */
export function pickForCategory(category: string): string | null {
  const want = category.trim().toLowerCase();
  const pick = loadUiCatalogue().picks.find((p) => p.category.toLowerCase() === want);
  return pick !== undefined && isAllowedComponent(pick.pick) ? pick.pick : null;
}

const NOTICE_DUTY: Readonly<Record<string, string>> = {
  "MIT": "Keep the upstream copyright notice and the MIT permission notice with every derived component.",
  "ISC": "Keep the upstream copyright notice and the ISC permission notice with every derived component.",
  "BSD-2-Clause": "Keep the upstream copyright notice, the conditions and the disclaimer (BSD-2-Clause).",
  "BSD-3-Clause": "Keep the upstream copyright notice, the conditions and the disclaimer; do not use upstream names to endorse (BSD-3-Clause).",
  "Apache-2.0": "Keep the upstream LICENSE and NOTICE files and mark modified files (Apache-2.0 section 4).",
  "MPL-2.0": "Modified upstream files stay MPL-2.0 (file-level copyleft) and keep their licence header.",
  "CC0-1.0": "No attribution is required (CC0-1.0); the source is listed for provenance.",
};

/**
 * THIRD_PARTY_NOTICES text for the given component ids (LF-7). Deterministic: ids are de-duplicated and sorted, sources
 * are grouped by repo and printed in code-point order. Throws when an id is not allowed, so no notice can launder one.
 */
export function generateThirdPartyNotices(componentIds: readonly string[]): string {
  const ids = [...new Set(componentIds.map((i) => i.trim()))].toSorted(byText);
  const verdicts = ids.map(classifyComponent);
  const bad = verdicts.filter((v) => !v.allowed).map((v) => v.id);
  if (bad.length > 0) throw new Error(`generateThirdPartyNotices: not allowed by the licence fence: ${bad.join(", ")}`);
  const bySource = new Map<string, { spdx: string; ids: string[] }>();
  const derived: string[] = [];
  for (const v of verdicts) {
    if (!v.allowed) continue;
    const c = v.component;
    if (c.sourceRepo !== null) {
      const key = `${c.sourceRepo}\u0000${c.spdx ?? "UNKNOWN"}`;
      const row = bySource.get(key) ?? { spdx: c.spdx ?? "UNKNOWN", ids: [] };
      row.ids.push(c.id);
      bySource.set(key, row);
    } else if (c.attribution !== null) derived.push(`- ${c.id}: ${c.attribution}`);
  }
  const lines = [
    "THIRD-PARTY NOTICES",
    "Generated from corpus/ui/catalogue.json (siso.ui-curated-components/v1) under licence-fence rule LF-7.",
    `Components: ${ids.length}. Upstream sources: ${bySource.size}. SISO-own rows with upstream attribution: ${derived.length}.`,
  ];
  for (const key of [...bySource.keys()].toSorted(byText)) {
    const row = bySource.get(key);
    if (row === undefined) continue;
    const repo = key.slice(0, key.indexOf("\u0000"));
    lines.push("", `== ${repo} (${row.spdx}) ==`, `Source: https://github.com/${repo}`, `Components: ${row.ids.join(", ")}`);
    lines.push(NOTICE_DUTY[row.spdx] ?? `Licence ${row.spdx}: follow the upstream licence terms.`);
  }
  if (derived.length > 0) lines.push("", "== SISO-own components derived from upstream sources ==", ...derived);
  return `${lines.join("\n")}\n`;
}

/** npm package roots each blocked library ships under, read from its `npm i` install line, sorted by root. */
export function blockedPackageRoots(): readonly { readonly root: string; readonly library: PlanetLibrary }[] {
  const out = new Map<string, PlanetLibrary>();
  for (const b of [...loadPlanetLibraries().blocked, ...loadLicenceFence().planetBlocked]) {
    const m = /\bnpm\s+(?:i|install|add)\s+(.+)$/.exec(b.install ?? "");
    for (const pkg of (m?.[1] ?? "").split(/\s+/)) if (/^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg) && !out.has(pkg)) out.set(pkg, b);
  }
  return [...out.entries()].toSorted(([a], [b]) => byText(a, b)).map(([root, library]) => ({ root, library }));
}

const asVerdict = (b: PlanetLibrary, why: string): LibraryLicenceVerdict =>
  ({ status: "blocked", name: b.name, repo: b.repo, spdx: b.spdx, verdict: b.verdict, reason: `${b.verdict}: ${b.note ?? why}` });

/**
 * The blocked library an import specifier pulls in, or null. Matches the package root (`gsap`, `react-icons/fa`), its scope
 * (`@tldraw/editor`, `@blocknote/core`), a Pro tier (`@mui/x-data-grid-pro`) and the package family of a blocked install
 * (`ag-grid-enterprise` from `ag-grid-react`). A scoped package is judged by its scope, never by its bare name alone
 * (`@radix-ui/react-icons` is MIT, not React Icons).
 */
export function blockedImport(specifier: string): LibraryLicenceVerdict | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("#")) return null;
  const parts = specifier.toLowerCase().split("/");
  const scope = specifier.startsWith("@") ? (parts[0] ?? "").slice(1) : null;
  const root = scope === null ? (parts[0] ?? "") : parts.slice(0, 2).join("/");
  if (PRO_TIER.test(root)) {
    return { status: "blocked", name: root, repo: null, spdx: null, verdict: "BLOCKED_PRO_TIER", reason: `package "${root}" is a Pro/paid tier (LF-4)` };
  }
  const byName = checkLibraryLicence(scope ?? root);
  if (byName.status === "blocked") return byName;
  for (const { root: r, library } of blockedPackageRoots()) {
    const stem = r.replace(/-(community|react|core|vue|angular)$/, "");
    if (root === r || root.startsWith(`${stem}-`)) return asVerdict(library, `package family of ${r} (LF-3)`);
  }
  return null;
}
