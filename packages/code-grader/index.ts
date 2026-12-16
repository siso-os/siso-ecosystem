// code-grader's front door: grade a repo in 100 deterministic zero-AI signals, then render it as a scorecard,
// canonical JSON, HTML or an agent punch list. Host repos import from here, never from kit/ or signals/ directly.
export {
  AGENT_SCHEMA, CAPS, DEFAULT_FRONT_DOORS, LAYER_NAMES, SCHEMA, canonicalJson, collectFacts, fixGroups, isFrontDoor, letter, matchesId,
  renderAgent, renderHtml, renderText, scoreFacts,
} from './kit/index.ts';
export type {
  Advice, AgentContext, AgentView, BeadStub, CapDef, CapResult, Facts, FixGroup, FixSafety, GradeConfig, GradeReport, Hit, LayerId,
  LayerResult, Precision, Sample, Signal, SignalResult, TextExtras,
} from './kit/index.ts';
export { SIGNALS, gradeRepo, gradeRepoWithFacts } from './signals/index.ts';
export type { Graded } from './signals/index.ts';
export { main, parseArgs } from './bin/siso-grade.ts';
export type { Args } from './bin/siso-grade.ts';
