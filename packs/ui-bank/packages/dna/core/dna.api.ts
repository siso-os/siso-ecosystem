// Door: Design DNA physics compiler (brand.json -> contrast-proven tokens -> CSS).
export { DnaError, ContrastViolationError, AA_TEXT, AA_LARGE_OR_UI, isHex, parseHex, relativeLuminance, contrastRatio, mix, toOklch, fromOklch, mixOklch,
  apcaContrast, apcaRgb, check, assertContrast } from "../contrast.core.ts";
export type { Hex, ContrastCheck, Oklch } from "../contrast.core.ts";
export { parseBrandDna, compileDna, concentricRadius, COLOR_TOKENS, POLARITIES, DENSITIES, RADII, BORDERS, ELEVATIONS, MOTIONS,
  SCALE_RATIOS } from "../brand.core.ts";
export type { BrandDnaSpec, BrandSeeds, RadiusPx, DesignDna, ColorToken, Polarity, Density, RadiusPhysics, BorderStyle, Elevation, Motion,
  ScaleRatio } from "../brand.core.ts";
export { emitCss, emitTokens } from "../css.core.ts";
export { PRESET_IDS, preset, presetSpec, isPresetId } from "../presets.core.ts";
export type { PresetId } from "../presets.core.ts";
export { extractDna } from "../extract.core.ts";
export type { Extraction } from "../extract.core.ts";
export { LOOK_IDS, look, lookSpec, isLookId, parseLooks, brandFromLook } from "../looks.core.ts";
export type { HubLook } from "../looks.core.ts";
