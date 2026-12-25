// UI Hub's looks as brands: 133 looks in the style of well-known products, each a plain BrandDnaSpec that is proven readable
// like any client's. The data is UI Hub's public file (looks.json, refreshed by bin/ui-hub-looks.ts); see NOTICE for its source.
import { isRecord } from "../contract/index.ts";
import { compileDna, parseBrandDna } from "./brand.core.ts";
import type { BrandDnaSpec, DesignDna } from "./brand.core.ts";
import { AA_TEXT, ContrastViolationError, DnaError, contrastRatio, mixOklch, parseHex } from "./contrast.core.ts";
import type { Hex } from "./contrast.core.ts";
import file from "./looks.json" with { type: "json" };

/** One row of UI Hub's looks.json. */
export interface HubLook {
  readonly id: string;
  readonly name: string;
  readonly dark: boolean;
  readonly canvas: Hex;
  readonly ink: Hex;
  readonly fill: Hex;
  readonly surface: Hex;
  readonly raised: Hex;
  readonly line: Hex;
  readonly card: number;
  readonly control: number;
  readonly head: string;
  readonly body: string;
  readonly weight: number;
  readonly tracking: number;
  /** What it looks like, in a few words. */
  readonly one: string;
}

const SANS = '"Geist Sans", "Inter", system-ui, "Helvetica Neue", Arial, sans-serif';
const FONT: Readonly<Record<string, string>> = {
  serif: '"Newsreader", ui-serif, Charter, Cambria, Georgia, serif',
  mono: '"Geist Mono", ui-monospace, Menlo, monospace',
  round: '"Nunito", ui-rounded, system-ui, sans-serif',
};
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Reads UI Hub's file. A row missing a name or a colour is refused, never guessed. */
export function parseLooks(v: unknown): readonly HubLook[] {
  if (!isRecord(v) || !Array.isArray(v["looks"])) throw new DnaError("looks: expected { looks: [...] }");
  return v["looks"].map((r: unknown, i) => {
    if (!isRecord(r) || typeof r["i"] !== "string" || typeof r["n"] !== "string") throw new DnaError(`looks[${i}]: expected an id and a name`);
    const hex = (k: string): Hex => parseHex(r[k], `looks.${String(r["i"])}.${k}`);
    return {
      id: r["i"], name: r["n"], dark: r["d"] === 1, canvas: hex("c"), ink: hex("t"), fill: hex("p"), surface: hex("s"), raised: hex("u"), line: hex("b"),
      card: Math.max(0, Math.round(num(r["r"], 8))), control: Math.max(0, Math.round(num(r["k"], 8))),
      head: typeof r["f"] === "string" ? (FONT[r["f"]] ?? SANS) : SANS,
      body: typeof r["g"] === "string" ? (FONT[r["g"]] ?? SANS) : SANS,
      weight: num(r["w"], 600), tracking: num(r["l"], 0), one: typeof r["one"] === "string" ? r["one"] : "",
    };
  });
}

const STATUS = {
  light: { positive: "#15803d", negative: "#b91c1c", caution: "#a16207" },
  dark: { positive: "#4ade80", negative: "#f87171", caution: "#fbbf24" },
} as const;

/** The same colour, moved towards the words only as far as it must go to be read on every ground given. */
function readable(c: Hex, ink: Hex, grounds: readonly Hex[]): Hex {
  for (let p = 0; p <= 1000; p += 25) {
    const now = mixOklch(c, ink, p);
    if (grounds.every((g) => contrastRatio(now, g) >= AA_TEXT)) return now;
  }
  return ink;
}

/** A look as a brand. Buttons keep the look's own colour. Any colour is moved only as far as it must go to be read. */
export function brandFromLook(l: HubLook): BrandDnaSpec {
  const status = STATUS[l.dark ? "dark" : "light"];
  const build = (own: boolean): BrandDnaSpec => {
    const grounds = own ? [l.canvas, l.surface, l.raised] : [l.canvas, mixOklch(l.canvas, l.ink, l.dark ? 105 : 60)];
    const read = (c: string): Hex => readable(parseHex(c, `looks.${l.id}`), l.ink, grounds);
    const accent = read(l.fill);
    return parseBrandDna({
      id: l.id.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: `In the style of ${l.name}`,
      polarity: l.dark ? "dark" : "light",
      seeds: {
        canvas: l.canvas, ink: l.ink, accent, focus: accent, fill: l.fill,
        positive: read(status.positive), negative: read(status.negative), caution: read(status.caution),
        ...(own ? { surface: l.surface, raised: l.raised, line: l.line } : {}),
      },
      typography: {
        display: l.head, body: l.body, mono: FONT["mono"],
        displayWeight: Math.min(900, Math.max(300, Math.round(l.weight / 100) * 100)),
        tracking: l.tracking < -0.005 ? "tight" : l.tracking > 0.02 ? "wide" : "normal", labelCase: "none",
      },
      typeScale: { basePx: 14, ratio: "minor-third" },
      density: "comfortable",
      radius: { control: Math.min(999, l.control), card: Math.min(16, l.card) },
      border: "hairline",
      elevation: "flat",
      motion: "snappy",
    });
  };
  const own = build(true);
  try {
    compileDna(own);
    return own;
  } catch (err) {
    if (!(err instanceof ContrastViolationError)) throw err;
    return build(false); // its own panels are too close to its words: keep the colours, work the panels out
  }
}

const LOOKS: ReadonlyMap<string, HubLook> = new Map(parseLooks(file).map((l) => [l.id, l]));
export const LOOK_IDS: readonly string[] = [...LOOKS.keys()];

export function isLookId(v: unknown): v is string {
  return typeof v === "string" && LOOKS.has(v);
}

export function lookSpec(id: string): BrandDnaSpec {
  const l = LOOKS.get(id);
  if (l === undefined) throw new DnaError(`look: ${id} is not one of UI Hub's looks (https://ui.sisolabs.space/looks)`);
  return brandFromLook(l);
}

export function look(id: string): DesignDna {
  return compileDna(lookSpec(id));
}
