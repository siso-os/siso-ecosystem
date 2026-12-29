// The front door of compliance-os: data residency, erasure, consent, schema-vs-PII inventory, WCAG 2.2 AA accessibility and breach notice gates.
export { PROFILES, auditSovereignty, checkFlows, checkSource, parseSovereigntyPolicy } from './sovereignty-fence.ts';
export type { DataTag, Destination, Flow, ProfileId, ResidencyProfile, Resource, SovereigntyPolicy } from './sovereignty-fence.ts';
export { checkErasure, checkHandlers, checkSchema, parseErasureManifest, proveErasure } from './erasure-proof.ts';
export type { DataStore, ErasureManifest, ErasureMethod, ErasureProbe } from './erasure-proof.ts';
export { auditConsent, parseConsentPolicy, verifyConsentTrace } from './consent-audit.ts';
export type { ConsentEvent, ConsentPolicy } from './consent-audit.ts';
export {
  PII_COLUMN_TOKENS,
  PII_INVENTORY_SCHEMA,
  RESIDENCY_RULEPACKS,
  SUPPORTED_RESIDENCY_REGIMES,
  auditSchemaPiiInventory,
  extractSchemaTables,
  isPiiColumn,
  normalizeIdentifier,
  parsePiiInventory,
} from './schema-pii-map.ts';
export type {
  ErasureStrategy,
  LegalBasis,
  PiiClassification,
  PiiInventoryEntry,
  PiiInventoryManifest,
  ResidencyRegimeId,
  ResidencyRulepack,
  SchemaColumn,
  SchemaTable,
  TransferMechanism,
} from './schema-pii-map.ts';
export {
  A11Y_GATE_SCHEMA,
  DEFAULT_A11Y_CONFIG,
  auditAccessibility,
  contrastRatio,
  parseA11yConfig,
  parseColor,
  relativeLuminance,
} from './accessibility-gate.ts';
export type { A11yColorPair, A11yGateConfig, A11yLevel, A11yTextSize, RgbColor } from './accessibility-gate.ts';
export {
  BREACH_NOTICE_SCHEMA,
  BREACH_REGIME_CLOCKS,
  SUPPORTED_BREACH_REGIMES,
  evaluateBreachNotice,
  parseBreachNotice,
  parseIsoTimestampMs,
} from './breach-notice-gate.ts';
export type {
  BreachDataCategory,
  BreachEncryptionExemption,
  BreachEvaluationOptions,
  BreachNoticeRecord,
  BreachRegimeClock,
  BreachRegimeId,
  BreachRiskLevel,
  BreachTimelineEvent,
} from './breach-notice-gate.ts';
export type { Finding, SourceFile } from './finding.ts';
