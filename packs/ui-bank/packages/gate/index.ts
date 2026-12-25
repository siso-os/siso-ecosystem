// Door: the anti-rewrite gate (UIB-01..31): pure source scanner, batch template-clone detector, signed escape hatches, seals and self-tests.
export { RULES, isBankPath, isDnaPath, maskComments, scanSource, isScannable, domSkeleton, skeletonSimilarity,
  checkBatchTemplates } from "./ui-bank-gate.core.ts";
export { UI_GATE_CAST_SCHEMA, runGateSelfTest } from "./self-test.core.ts";
export type { RuleId, Finding, ExceptionUse, ScanResult } from "./ui-bank-gate.core.ts";
export type { GateSelfTestCase, GateSelfTestReport } from "./self-test.core.ts";
