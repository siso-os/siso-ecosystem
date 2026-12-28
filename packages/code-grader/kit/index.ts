// kit's front door: everything signals, the CLI and a host repo may import. kit never imports signals/, so the
// slice graph stays a DAG (signals -> kit, bin -> signals + kit).
export { AGENT_SCHEMA, fixGroups, matchesId } from './agent.ts';
export type { AgentContext, BeadStub, FixGroup, Sample } from './agent.ts';
export { canonicalJson } from './canonical.ts';
export { focusedTests, lockProblems, plaintextSecrets, skippedTests, specsBoundary } from './detect.ts';
export { collectFacts, factsFrom } from './facts.ts';
export { DEFAULT_FRONT_DOORS, isFrontDoor } from './front-door.ts';
export { matchClose } from './functions.ts';
export {
  checkConnectedParts, checkConnectedPartsAt, formatConnectedPartsText, isValidIsoDate, parseConnectedConfig,
} from './connected-parts.ts';
export type {
  ConnectedPartsConfig, ConnectedPartsOptions, ConnectedPartsReport, DeclaredCaller, DeclaredPart, PartResult, PartStatus, PartWaiver,
} from './connected-parts.ts';
export { censusAt, censusData, censusOf, formatCensusText, parseCensusConfig } from './census.ts';
export type { CensusConfig, CensusFile, CensusGroup, CensusNote, CensusReport, CensusUse } from './census.ts';
export { cyclesOf } from './graph.ts';
export { lineOf } from './lines.ts';
export { parseLock, sha256File } from './lock.ts';
export { atLeast, byCount, byDensity, byParts, byRatio, filesWith, firstHit, hitsIn, na, out, scan } from './measure.ts';
export {
  SIGNER_FILES, boolAt, inputsDigest, latestDate, numAt, passRatio, receiptPayload, receiptsFor, strAt, stringsIn, verifyReceiptTrust
} from './receipts.ts';
export type { ReadRel, ReceiptTrust } from './receipts.ts';
export { renderAgent } from './report-agent.ts';
export type { AgentView } from './report-agent.ts';
export { renderHtml } from './report-html.ts';
export { renderText } from './report-text.ts';
export type { TextExtras } from './report-text.ts';
export { makeFile } from './walk.ts';
export { CAPS, LAYER_NAMES, SCHEMA, letter, scoreFacts } from './scorer.ts';
export type { CapDef } from './scorer.ts';
export { isRecord, round2 } from './types.ts';
export type {
  Advice, CapResult, Facts, FixSafety, GradeConfig, GradeReport, Hit, LayerId, LayerResult, Outcome, Precision, Signal, SignalResult, SourceFile,
} from './types.ts';
