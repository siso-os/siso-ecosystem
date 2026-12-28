// Front door for packages/ui-verify/press: press every button on every page (single-build or two-build compare).
export {
  cut,
  DEFAULT_LIMITS,
  DEFAULT_VIEWPORTS,
  EVERY_LIMITS,
  explorePage,
  formatPressReport,
  frameOf,
  normalizePages,
  pressAll,
  signedOut,
  spot,
  stepName,
  walkTo,
} from './crawl.ts';
export type {
  Limits,
  OmittedControl,
  OmittedReason,
  PageCoverageStatus,
  PagePressReport,
  PageTarget,
  PressAllOptions,
  PressFault,
  PressFaultCode,
  PressReport,
  PressViewport,
  SeenStep,
  Slice,
  Step,
  Visitor,
} from './crawl.ts';
export {
  classifyAccepted,
  comparePress,
  compareShots,
  compareVerdict,
  readAccepted,
} from './compare.ts';
export type {
  AcceptedDifference,
  AcceptedRow,
  ComparePressOptions,
  ComparePressReport,
  CompareVerdict,
  DiffRow,
} from './compare.ts';
export {
  analyzeUiImpact,
  classifyPageImpact,
  contentSha256,
  hashEntryMap,
  isUiInputPath,
} from './impact.ts';
export type {
  AnalyzeUiImpactOptions,
  ClassifyPageImpactInput,
  ImpactRule,
  NotMeasuredPage,
  UiImpactReport,
} from './impact.ts';
export {
  determinismInitScript,
  ESCAPE,
  FILL,
  NetIdle,
  PressPage,
  thingFor,
  told,
} from './page.ts';
export type {
  CutoffIssue,
  DialogState,
  DomSummary,
  FailedRequest,
  Found,
  PressEffect,
  PressPageOptions,
  Screen,
  Shot,
  Target,
} from './page.ts';
export {
  assertLoopbackOrigin,
  blockReason,
  DEFAULT_BLOCKED_WORDS,
  isLoopbackRequestUrl,
} from './safety.ts';
export type { PressBlockPolicy } from './safety.ts';
export { pageWords } from './words.ts';
export { TIME_LIMITS } from './clock.ts';
