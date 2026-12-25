// A whole client app from three tiny inputs: edg.json, brand.json and screens/*.spec.json (+ optional data.json).
// Returns every page and React module as strings; writing them anywhere is the caller's job.
import { compileDna, isLookId, isPresetId, look, parseBrandDna, preset } from "../dna/core/dna.api.ts";
import type { DesignDna } from "../dna/index.ts";
import { escapeHtml, isRecord, titleCase } from "../contract/index.ts";
import { compileScreenToHtml } from "./emit-html.core.ts";
import type { NavLink } from "./emit-html.core.ts";
import { compileScreenToReact, pascal } from "./emit-react.core.ts";
import { parseEdg } from "./schema.core.ts";
import { takeShell } from "./shell.core.ts";
import { parseDataset, validateScreen } from "./validate.core.ts";

export interface AppSource {
  readonly edg: unknown;
  /** { "look": "<id>" } for a UI Hub look, { "preset": "<id>" } for a shipped Design DNA, or a full brand.json. Each may name a "shell". */
  readonly brand: unknown;
  readonly screens: readonly unknown[];
  readonly data?: unknown;
  readonly title?: string;
  /** Preview pages that answer when you use them. */
  readonly live?: boolean;
}

export interface CompiledApp {
  readonly dna: DesignDna;
  /** file name -> contents: `<screen>.html`, `<Screen>.tsx` and `index.html`. */
  readonly files: Readonly<Record<string, string>>;
}

export function resolveBrand(raw: unknown): DesignDna {
  if (isRecord(raw) && Object.keys(raw).length === 1 && isPresetId(raw["preset"])) return preset(raw["preset"]);
  if (isRecord(raw) && Object.keys(raw).length === 1 && isLookId(raw["look"])) return look(raw["look"]);
  return compileDna(parseBrandDna(raw));
}

export function compileApp(src: AppSource): CompiledApp {
  const edg = parseEdg(src.edg);
  const { shell, brand } = takeShell(src.brand), dna = resolveBrand(brand);
  const data = src.data === undefined ? {} : parseDataset(src.data, edg);
  const resolved = src.screens.map((s) => validateScreen(s, edg));
  const nav: NavLink[] = resolved.map((r) => ({ id: r.spec.id, title: r.spec.title, href: `${r.spec.id}.html`, organ: r.organ.id }));
  const appTitle = src.title ?? titleCase(edg.name);
  const files: Record<string, string> = {};
  for (const [i, raw] of src.screens.entries()) {
    const r = resolved[i];
    if (r === undefined) continue;
    files[`${r.spec.id}.html`] = compileScreenToHtml(raw, edg, dna, { data, nav, appTitle, shell, live: src.live === true });
    files[`${pascal(r.spec.id)}.tsx`] = compileScreenToReact(raw, edg, dna);
  }
  const first = nav[0];
  files["index.html"] = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(appTitle)}</title>${
    first === undefined ? "" : `<meta http-equiv="refresh" content="0; url=${escapeHtml(first.href)}">`}</head><body><ul>${nav.map((n) => `<li><a href="${
      escapeHtml(n.href)}">${escapeHtml(n.title)}</a></li>`).join("")}</ul></body></html>\n`;
  return { dna, files };
}
