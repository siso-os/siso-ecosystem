// The front door of compliance-os: data residency, erasure, consent and live schema-vs-PII inventory checks.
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
export type { Finding, SourceFile } from './finding.ts';
