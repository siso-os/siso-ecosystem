// code-grader's front door: grade a repo in 100 deterministic zero-AI signals, then render it as a scorecard,
// canonical JSON, HTML or an agent punch list. Host repos import from here, never from kit/ or signals/ directly.
export {
  AGENT_SCHEMA, CAPS, DEFAULT_FRONT_DOORS, LAYER_NAMES, SCHEMA, canonicalJson, checkConnectedParts, checkConnectedPartsAt,
  collectFacts, fixGroups, formatConnectedPartsText, isFrontDoor, isValidIsoDate, letter, matchesId, parseConnectedConfig,
  renderAgent, renderHtml, renderText, scoreFacts,
} from './kit/index.ts';
export type {
  Advice, AgentContext, AgentView, BeadStub, CapDef, CapResult, ConnectedPartsConfig, ConnectedPartsOptions,
  ConnectedPartsReport, DeclaredCaller, DeclaredPart, Facts, FixGroup, FixSafety, GradeConfig, GradeReport, Hit, LayerId, LayerResult,
  PartResult, PartStatus, PartWaiver, Precision, Sample, Signal, SignalResult, TextExtras,
} from './kit/index.ts';
export { SIGNALS, gradeRepo, gradeRepoWithFacts } from './signals/index.ts';
export type { Graded } from './signals/index.ts';
export { main, parseArgs } from './bin/siso-grade.ts';
export type { Args } from './bin/siso-grade.ts';
export { parseConnectedCheckArgs, runConnectedCheckCli } from './bin/siso-connected-check.ts';
export type { ConnectedCheckArgs } from './bin/siso-connected-check.ts';
