// The door: the screen rules and the screenshot approval guard. The commands are `siso screen-rules` and `siso screen-bless`.
export { HIDE_WORDS, isScreenProbe, judgeScreen, newScreenFindings, SCREEN_PROBE, withBackgrounds } from './screen-rules.ts';
export type { ScreenFinding, ScreenProbe, ScreenRule } from './screen-rules.ts';
export { approve, checkApprovals, readApprovals } from './screen-bless.ts';
export type { Approval, Shot } from './screen-bless.ts';
export {
  checkA11y,
  checkContrastSample,
  compositeRgba,
  contrastRatio,
  isLargeText,
  parseCssColor,
  relativeLuminance,
} from './a11y-check.ts';
export type {
  A11yContrastSample,
  A11yFinding,
  A11yNode,
  A11yOptions,
  A11yReport,
  A11yRule,
  A11ySnapshot,
  RgbaColor,
} from './a11y-check.ts';
export { assertPageSettled, SettleError, settlePage } from './settle.ts';
export type { SettleDriver, SettleOptions, SettleResult } from './settle.ts';
export { BUILD_SETTLE_SCRIPT, buildSettleScript, cdpSettleDriver, FREEZE_CSS } from './cdp-settle.ts';
export { evaluateBackdropContrast, HIDE_GLYPHS_CSS, MARK_GLYPHS_CSS, sampleGlyphBackdrop } from './backdrop-contrast.ts';
export type { BackdropSample, BackdropVerdict, PixelBox } from './backdrop-contrast.ts';
