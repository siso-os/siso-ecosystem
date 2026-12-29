// The front door of compliance-os: data residency, erasure and consent, checked without a model or a network call.
export { PROFILES, auditSovereignty, checkFlows, checkSource, parseSovereigntyPolicy } from './sovereignty-fence.ts';
export type { DataTag, Destination, Flow, ProfileId, ResidencyProfile, Resource, SovereigntyPolicy } from './sovereignty-fence.ts';
export { checkErasure, checkHandlers, checkSchema, parseErasureManifest, proveErasure } from './erasure-proof.ts';
export type { DataStore, ErasureManifest, ErasureMethod, ErasureProbe } from './erasure-proof.ts';
export { auditConsent, parseConsentPolicy, verifyConsentTrace } from './consent-audit.ts';
export type { ConsentEvent, ConsentPolicy } from './consent-audit.ts';
export type { Finding, SourceFile } from './finding.ts';
