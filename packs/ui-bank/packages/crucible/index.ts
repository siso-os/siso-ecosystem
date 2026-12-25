// Door: the real-Chrome crucible's pure half (viewports, in-page probe, AX reading, judgement, sealed receipt).
// The browser driver lives in bin/ (bin/cdp.ts + bin/run-crucible.ts): I/O never enters a package.
export { VIEWPORTS, THEMES, isTheme, cap, CONTRAST_JS, contrastRatio, parseColor, INTERACTIVE_SELECTOR, measureExpression, readMeasure, horizontalOverflow,
  missingAxLabels, judge, CRUCIBLE_SCHEMA, buildReceipt, verifyReceipt, pageStem } from "./crucible.core.ts";
export type { ViewportName, Viewport, Theme, PageMetrics, PageEvidence, PageRun, JudgedRun, RawMeasure, CrucibleReceipt } from "./crucible.core.ts";
export { verticalRails, inkBalance, lintMicrocopy } from "./craft.core.ts";
export type { InkBox, Balance, CraftMetrics, CraftEvidence } from "./craft.core.ts";
export { tortureFixtures, TORTURE_STATES } from "./torture.core.ts";
export type { TortureFixture } from "./torture.core.ts";
export { variants, scoreRuns, cull, swiss, validateCalibration, renderRound, shareRuns } from "./tournament.core.ts";
export type { Variant, Entry, Match } from "./tournament.core.ts";
export { MIN_TARGET_PX, MIN_GAP_PX, PRIMARY_AREA_RATIO, RAIL_TOLERANCE_PX, MAX_MEASURE_CPL, neighbourGap, crowdedTargets, weakHierarchy, orphanedRails,
  textWalls, auditLayout, readLayout, layoutExpression } from "./uicrit.core.ts";
export type { Rect, Tier, Target, TextBlock, RailItem, UicLayout, UicRule, UicFinding } from "./uicrit.core.ts";
export { GRID, importance, attentionGrid, topQuartileThreshold, verifySaliency, readSalient } from "./saliency.core.ts";
export type { SalientKind, SalientElement, FocusResult, Saliency } from "./saliency.core.ts";
