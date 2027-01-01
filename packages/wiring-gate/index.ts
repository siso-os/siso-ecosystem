// Validate shard evidence, check consumer pins and callers, and flag misplaced or duplicate files.
export { validateShard, validateStageTransition, validateShardDirectory, type Shard } from './src/shard-schema.ts';
export { checkLifecycle } from './src/checks/shard-lifecycle.ts';
export { checkPins } from './src/checks/pin-skew.ts';
export { checkOrphans } from './src/checks/orphan-packages.ts';
export { checkPlacement } from './src/checks/placement-and-dupes.ts';
export { buildIndex } from './src/query.ts';
export { audit } from './src/audit.ts';
export { buildCiWiringPlan, renderCiWiringPlan, scanModuleWiringDepth } from './src/ci-wiring-plan.ts';
export type { CiWiringPlan, ModuleDepthReport, ModuleStatus, ModuleWiring, RunCost, ShelvedPackage, WiringAction, WiringStep } from './src/ci-wiring-plan.ts';
export { auditUnwired, problemsOf, toMarkdown } from './unwired-ferraris.ts';
export type { PackageWiring, Start, Texts, UnwiredReport, Wiring } from './unwired-ferraris.ts';
