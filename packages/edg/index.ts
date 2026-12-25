// Public surface of the multi-entity EDG compiler.
export { checkSpec, compile, EdgRefusal, emitPlatformSql, OUTPUT_FILES, parseSpecText, verifyEmitted } from "./compiler.ts";
export type { Compiled, Tamper } from "./compiler.ts";
export { buildPlan, EdgSpecError, parseGraph, roleName } from "./spec.ts";
export type { Action, FieldSpec, Graph, GraphPlan, Plan, RelationSpec, Sensitivity, Spec, TierPlan, TierSpec } from "./spec.ts";
export { CHECKS, formatCounterexample, mayAccess, prove, proveArtifacts, proveStatic } from "./prover.ts";
export type { Counterexample, Proof } from "./prover.ts";
export { pascal, tsType } from "./emit-http.ts";
export { createGraphHandler } from "./http-runtime.ts";
export { contractProblems, emitAll, emitChaosTests, emitMcpTools, emitOpenApi, planAlter, staleFiles } from "./emitters/index.ts";
export type { AlterOptions, AlterPlan, ChaosImports, EmitOptions } from "./emitters/index.ts";
