// The Immortal Vault's front door (Blueprint §3): check specs/, ingest audits as scar stubs, admit kit promotions.
export { MAX_UNENFORCED_RATIO, checkVault, fixtureExists, parseIdeas } from './check.ts';
export type { VaultFinding, VaultOptions, VaultReport, VaultStats } from './check.ts';
export { findInVault, findMain, readLedger, renderFound } from './find.ts';
export type { Family, FindIo, Found, Ledger, Question, VaultItem } from './find.ts';
export { ingestAudit, initVault, parseAudit } from './ingest.ts';
export type { AuditFinding, IngestResult } from './ingest.ts';
export { checkPromotionCandidate, networkUses, privateHits } from './promote.ts';
export type { FixtureRun, PromoteFinding, PromoteOptions, PromoteReport } from './promote.ts';
export { main as vaultMain } from './bin/siso-vault.ts';
export { main as promoteGateMain } from './bin/siso-promote-gate.ts';
