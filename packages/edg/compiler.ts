// EDG compiler: graph spec -> plan -> static proof -> SQL + HTTP artifacts -> artifact read-back proof. A second prover reads the raw text.
import { createHash } from "node:crypto";
import { run } from "../blood-tools/index.ts";
import { buildPlan, isObject, parseGraph } from "./spec.ts";
import type { Graph, GraphPlan } from "./spec.ts";
import { emitPlatformSql, emitSql } from "./emit-sql.ts";
import type { SqlArtifacts } from "./emit-sql.ts";
import { emitHttp } from "./emit-http.ts";
import type { HttpArtifacts } from "./emit-http.ts";
import { formatCounterexample, prove, proveArtifacts, proveStatic } from "./prover.ts";
import type { Counterexample, Proof } from "./prover.ts";
export const OUTPUT_FILES = ["schema.sql", "policies.sql", "handler.ts", "proof.json"] as const;
export interface Compiled {
  readonly graph: Graph; readonly plan: GraphPlan; readonly sql: SqlArtifacts; readonly http: HttpArtifacts;
  readonly proof: Proof; readonly specSha256: string; readonly files: ReadonlyMap<string, string>;
}
export class EdgRefusal extends Error {
  readonly proof: Proof;
  constructor(proof: Proof) {
    super(`edg-compile REFUSED ${proof.spec}: ${proof.violations.length} violation(s)\n  ${proof.violations.map(formatCounterexample).join("\n  ")}`);
    this.name = "EdgRefusal"; this.proof = proof;
  }
}
export interface Tamper {
  readonly policySql?: (sql: string) => string; readonly schemaSql?: (sql: string) => string; readonly handlerSource?: (src: string) => string;
}

export function parseSpecText(specText: string): Graph {
  let json: unknown;
  try {
    const value: unknown = JSON.parse(specText);
    json = value;
  } catch (e) {
    throw new Error(`spec is not JSON: ${String(e)}`, { cause: e });
  }
  return parseGraph(json);
}

/**
 * The same text through edg_prove_fast (packages/blood-tools). It reads the raw JSON, so it sees a key that is there twice; JSON.parse
 * keeps the last one and says nothing. What it finds is added to the proof. It reads printable ASCII without escapes only: exit 2 means
 * it could not read this text, and then the proof stands on the TypeScript prover alone.
 */
function provenTwice(specText: string, proof: Proof): Proof {
  // One character per byte, or a letter above U+00FF would be cut down to some other one.
  const { exit, out } = run("edg_prove_fast", Buffer.from(specText, "utf8").toString("latin1"));
  if (exit !== 1) return proof;
  const said: unknown = JSON.parse(out);
  const found = isObject(said) && Array.isArray(said["violations"]) ? said["violations"] : [];
  const violations = found.map((v: unknown): Counterexample => {
    const [rule, at] = isObject(v) ? [String(v["rule"]), String(v["at"])] : ["unknown", "*"];
    const message = rule === "unique-id" ? "this name is there twice, and only one of the two would be compiled" : `the ${rule} rule does not hold here`;
    return { check: `EDG-BLOOD ${rule}`, entity: at, tier: "*", action: "*", evidence: `edg_prove_fast: ${rule} ${at}`, message };
  });
  return { ...proof, ok: false, violations: [...proof.violations, ...violations] };
}

/** Static half only: parse, plan and run the lattice. Refuses before any artifact exists. */
export function checkSpec(specText: string): Proof {
  const proof = provenTwice(specText, proveStatic(buildPlan(parseSpecText(specText))));
  if (!proof.ok) throw new EdgRefusal(proof);
  return proof;
}

export function compile(specText: string, tamper: Tamper = {}): Compiled {
  const graph = parseSpecText(specText);
  const plan = buildPlan(graph);
  const specSha256 = createHash("sha256").update(specText).digest("hex");
  const s0 = emitSql(plan);
  const sql: SqlArtifacts = {
    ...s0,
    policySql: tamper.policySql === undefined ? s0.policySql : tamper.policySql(s0.policySql),
    schemaSql: tamper.schemaSql === undefined ? s0.schemaSql : tamper.schemaSql(s0.schemaSql),
  };
  const h0 = emitHttp(plan, sql, specSha256);
  const http: HttpArtifacts = tamper.handlerSource === undefined ? h0 : { ...h0, source: tamper.handlerSource(h0.source) };
  const proof = provenTwice(specText, prove(plan, { schemaSql: sql.schemaSql, policySql: sql.policySql, handlerSource: http.source }));
  if (!proof.ok) throw new EdgRefusal(proof);
  const files = new Map<string, string>([
    ["schema.sql", sql.schemaSql],
    ["policies.sql", sql.policySql],
    ["handler.ts", http.source],
    ["proof.json", `${JSON.stringify({ ...proof, specSha256 }, null, 2)}\n`],
  ]);
  return { graph, plan, sql, http, proof, specSha256, files };
}

/**
 * Read-back prover for artifacts already on disk (or in a commit): re-plans from the spec and checks
 * the given files. A tampered schema, policy or handler fails closed with counterexamples.
 */
export function verifyEmitted(specText: string, files: { readonly schemaSql: string; readonly policySql: string; readonly handlerSource: string }): Proof {
  const plan = buildPlan(parseSpecText(specText));
  return provenTwice(specText, proveArtifacts(plan, files));
}

export { emitPlatformSql };
