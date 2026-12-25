// Four deliberately unlike Design DNAs. Each is a plain brand.json value, parsed and contrast-proven like any client's.
import { compileDna, parseBrandDna } from "./brand.core.ts";
import type { BrandDnaSpec, DesignDna } from "./brand.core.ts";

export const PRESET_IDS = ["obsidian-studio", "warm-atelier", "clinical-grid", "signal-commerce"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

const RAW: Readonly<Record<PresetId, unknown>> = {
  // Luxury dark ops: near-black lacquer, ivory ink, champagne accent, serif display, deep shadows, slow easing.
  "obsidian-studio": {
    id: "obsidian-studio",
    name: "Obsidian Studio",
    polarity: "dark",
    seeds: { canvas: "#0c0b10", ink: "#f2ece0", accent: "#d8b26e", positive: "#6fd49a", negative: "#ff8a7a", caution: "#f2c063", focus: "#f6d48f" },
    typography: { display: "\"Cormorant Garamond\", \"Iowan Old Style\", Georgia, serif", body: "\"Inter\", \"Helvetica Neue\", Arial, sans-serif",
      mono: "\"JetBrains Mono\", Menlo, monospace", displayWeight: 500, tracking: "wide", labelCase: "upper" },
    typeScale: { basePx: 15, ratio: "perfect-fourth" },
    density: "balanced",
    radius: "soft",
    border: "hairline",
    elevation: "deep",
    motion: "smooth",
  },
  // Editorial light craft: warm paper, espresso ink, terracotta accent, bookish serif, airy rhythm.
  "warm-atelier": {
    id: "warm-atelier",
    name: "Warm Atelier",
    polarity: "light",
    seeds: { canvas: "#f8f2e9", ink: "#2b1d14", accent: "#9c3d16", positive: "#2f6b33", negative: "#a32a1c", caution: "#7a5300", focus: "#9c3d16" },
    typography: { display: "\"Fraunces\", \"Iowan Old Style\", Georgia, serif", body: "\"Source Serif 4\", Charter, Georgia, serif",
      mono: "\"IBM Plex Mono\", Menlo, monospace", displayWeight: 600, tracking: "tight", labelCase: "none" },
    typeScale: { basePx: 17, ratio: "major-third" },
    density: "airy",
    radius: "soft",
    border: "solid",
    elevation: "soft",
    motion: "smooth",
  },
  // High-density precision SaaS: white grid, slate ink, signal blue, tight sans, square corners, instant motion.
  "clinical-grid": {
    id: "clinical-grid",
    name: "Clinical Grid",
    polarity: "light",
    seeds: { canvas: "#ffffff", ink: "#0f1729", accent: "#0b57b8", positive: "#0f6b3c", negative: "#b42318", caution: "#8a4b00", focus: "#0b57b8" },
    typography: { display: "\"Inter Tight\", \"Inter\", \"Segoe UI\", Arial, sans-serif", body: "\"Inter\", \"Segoe UI\", Arial, sans-serif",
      mono: "\"SF Mono\", Menlo, Consolas, monospace", displayWeight: 650, tracking: "normal", labelCase: "upper" },
    typeScale: { basePx: 13, ratio: "minor-third" },
    density: "compact",
    radius: "sharp",
    border: "solid",
    elevation: "flat",
    motion: "snappy",
  },
  // Bold high-conversion storefront: cream canvas, jet ink, hot magenta accent, heavy grotesk, pill controls.
  "signal-commerce": {
    id: "signal-commerce",
    name: "Signal Commerce",
    polarity: "light",
    seeds: { canvas: "#fffaf0", ink: "#111111", accent: "#c8104f", positive: "#0a6b37", negative: "#b3001b", caution: "#7c4a00", focus: "#1d4ed8" },
    typography: { display: "\"Archivo Black\", \"Arial Black\", Impact, sans-serif", body: "\"Archivo\", \"Helvetica Neue\", Arial, sans-serif",
      mono: "\"Space Mono\", Menlo, monospace", displayWeight: 900, tracking: "tight", labelCase: "upper" },
    typeScale: { basePx: 16, ratio: "golden" },
    density: "balanced",
    radius: "pill",
    border: "none",
    elevation: "deep",
    motion: "snappy",
  },
};

export function presetSpec(id: PresetId): BrandDnaSpec {
  return parseBrandDna(RAW[id]);
}

export function preset(id: PresetId): DesignDna {
  return compileDna(presetSpec(id));
}

export function isPresetId(v: unknown): v is PresetId {
  return PRESET_IDS.some((id) => id === v);
}
