// SPDX-License-Identifier: MIT
// Public door for packages/knowledge — Layer-8 Compiled Knowledge Engine (WL-01).
export { audit, build, compileIndex, loadProfile, renderBriefing, renderView, transfer } from './compiler.ts';
export type { AuditInput, AuditResult, Built, CompiledClaim, CompiledEntry, CompiledIndex, Profile } from './compiler.ts';
export { buildMap, ingestStatus, lakeEntries, loadForensicProfile, successorIndex } from './forensic.ts';
export { aggregate, classifier, dispositionTotals, duplicates, groupKey, inventory, parseRules, tierTotals } from './inventory.ts';
export { format as formatKnowledgeAnswer, loadIndex, main as knowledgeQueryMain, measure as measureKnowledgeQuery, searcher } from './query.ts';
export type { Hit as KnowledgeHit, Measure as KnowledgeMeasure, Searcher as KnowledgeSearcher } from './query.ts';
export { citationOf, DISPOSITIONS, FINDING_CODES, parseCorpus, parseRetiredClaims, slug, TIER_NAMES, TIERS } from './schema.ts';
export type { Artifact as KnowledgeArtifact, Citation, Disposition, Finding as KnowledgeFinding, KnowledgeEntry, RetiredClaim, Tier } from './schema.ts';
export { bestLine, globToRegExp, redactor, tokensOfChars } from './text.ts';
export { projectWorld, sealWorld, worldBrief, worldChanges } from './world.ts';
export type { WorldEvidence, WorldInput, WorldProfile, WorldScene, WorldSource, WorldTable, WorldTour } from './world.ts';
export type {
  WorldBeats, WorldChaosTest, WorldDiagram, WorldExtras, WorldFilm,
  WorldHighlight, WorldMapData, WorldMapMarker, WorldMedia, WorldMetric,
  WorldNextStep, WorldProofLedger, WorldProofLink, WorldProofReceipt,
  WorldQuote, WorldReplacedSoftware, WorldReplayStep, WorldSiteRow,
  WorldSpatialLayer, WorldStatus, WorldTableCell, WorldTableColumn,
  WorldTableKpi, WorldTableRecord, WorldThesisCard, WorldTierConfig,
  WorldTimelineEvent, WorldWalkthroughStep,
} from './world-visuals.ts';
