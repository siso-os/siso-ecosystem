// Everything a graph compiles to: the four files of ../compiler.ts, the two contracts, the chaos tests, and the way here from the spec
// before. Pure: the same spec gives the same bytes, each stamped with the spec's sha256, so a file is checked by making it again.
import { compile } from "../compiler.ts";
import { EdgSpecError } from "../spec.ts";
import { planAlter } from "./alter-planner.ts";
import type { AlterOptions } from "./alter-planner.ts";
import { emitChaosTests } from "./chaos-tests.ts";
import type { ChaosImports } from "./chaos-tests.ts";
import { contractProblems, emitMcpTools, emitOpenApi } from "./openapi-mcp.ts";

export { contractProblems, emitChaosTests, emitMcpTools, emitOpenApi, planAlter };
export type { AlterOptions, AlterPlan } from "./alter-planner.ts";
export type { ChaosImports } from "./chaos-tests.ts";

export interface EmitOptions {
  readonly imports: ChaosImports;
  /** The spec the database has now. With it comes migration.sql, unless nothing in the database changes. */
  readonly prev?: AlterOptions & { readonly spec: string };
}

export function emitAll(specText: string, { imports, prev }: EmitOptions): ReadonlyMap<string, string> {
  const c = compile(specText), openApi = emitOpenApi(c), mcp = emitMcpTools(c), wrong = contractProblems(c, openApi, mcp);
  if (wrong.length > 0) throw new EdgSpecError("EDG_CONTRACT", wrong.join("; "));
  const migration = prev === undefined ? "" : planAlter(prev.spec, specText, prev).sql;
  return new Map([
    ...c.files, ["openapi.json", openApi], ["mcp-tools.json", mcp], ["chaos.test.ts", emitChaosTests(c, imports)],
    ...(migration === "" ? [] : [["migration.sql", migration]] as const),
  ]);
}

/** The files, as read from a disk or a commit, that are missing or are not what the spec compiles to. */
export function staleFiles(specText: string, files: ReadonlyMap<string, string>, options: EmitOptions): readonly string[] {
  return [...emitAll(specText, options)].filter(([name, text]) => files.get(name) !== text).map(([name]) => name);
}
