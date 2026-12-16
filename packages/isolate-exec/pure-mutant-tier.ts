// Multiplier #1: Self-Accelerating Verifier Pure Tier (lives in packages/isolate-exec/, never packages/truth/).
import { performance } from "node:perf_hooks";
import { createContext, runInContext } from "node:vm";
import { isRecord } from "../contract/contract.api.ts";
import { probeWorkerd, runWorkerdBatch, type WorkerdTask } from "./workerd-runner.ts";

export const DEFAULT_PURE_MUTANT_TIMEOUT_MS = 1_000;

export type PurityVerdict = Readonly<{
  pure: boolean;
  tier: "pure-isolate" | "stateful-fallback";
  reasons: readonly string[];
}>;
export type PureMutantCase = Readonly<{ id: string; mutatedSource: string }>;
export type PureMutantOutcome = Readonly<{
  id: string;
  status: "killed" | "survived" | "error";
  detail: string;
  durationMs: number;
}>;
export type StatefulMutantFallback = (
  req: Readonly<{
    moduleSource: string;
    testHarnessSource: string;
    mutants: readonly PureMutantCase[];
    reasons: readonly string[];
  }>,
) => Promise<readonly PureMutantOutcome[]>;
export type PureMutantBatchOptions = Readonly<{
  moduleSource: string;
  testHarnessSource: string;
  mutants: readonly PureMutantCase[];
  canary?: PureMutantCase;
  executionMode?: "auto" | "workerd" | "vm-isolate";
  workerdBinaryPath?: string;
  env?: NodeJS.ProcessEnv;
  poolSize?: number;
  timeoutMs?: number;
  statefulFallback?: StatefulMutantFallback;
}>;
export type PureMutantBatchReceipt = Readonly<{
  schema: "siso.isolate.pure-mutants/1";
  ok: boolean;
  routedTier: "pure-isolate" | "stateful-fallback";
  executor: "workerd" | "vm-isolate" | "stateful-fallback" | "none";
  fallbackRequired: boolean;
  purityReasons: readonly string[];
  baselinePassed: boolean;
  canaryKilled: boolean;
  killed: number;
  survived: number;
  killScorePct: number;
  results: readonly PureMutantOutcome[];
  reason?: string;
  durationMs: number;
}>;

const IO =
  "fs|fs\\/promises|child_process|net|http|https|dgram|tls|worker_threads|cluster|os|sqlite|process|stream|readline";
const RULES: readonly { readonly code: string; readonly re: RegExp }[] = [
  { code: "impure/node-io-import", re: new RegExp(`\\bfrom\\s+['"](?:node:)?(?:${IO})['"]`) },
  { code: "impure/dynamic-import", re: /\b(?:import|require)\s*\(/ },
  { code: "impure/process-io", re: /\bprocess\s*\.\s*(?:env|exit|kill|cwd|chdir|stdout|stderr|stdin|argv)\b/ },
  { code: "impure/network-global", re: /\b(?:fetch\s*\(|WebSocket\b|XMLHttpRequest\b)/ },
  { code: "impure/ambient-clock-or-rng", re: /\b(?:Date\.now|performance\.now|Math\.random)\s*\(|\bnew\s+Date\s*\(/ },
];

export function classifyMutantPurity(source: string): PurityVerdict {
  const s = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const reasons = RULES.filter((r) => r.re.test(s)).map((r) => r.code);
  return { pure: reasons.length === 0, tier: reasons.length === 0 ? "pure-isolate" : "stateful-fallback", reasons };
}

export function synthesizeCanaryMutant(src: string): PureMutantCase {
  const rep = src.replace(/\breturn\s+([^;}\n]+)/, "return undefined /* SISO_CANARY */");
  return {
    id: "__siso_canary__",
    mutatedSource: rep !== src ? rep : `${src}\nthrow new Error("SISO_CANARY_ACTIVE");\n`,
  };
}

const stripEx = (s: string): string =>
  s.replace(/^\s*export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|const|let|class)\b)/gm, "");
const workerMod = (src: string, h: string): string =>
  `export default{async fetch(){try{\n${stripEx(src)}\n${stripEx(h)}\nreturn Response.json({passed:true});}` +
  "catch(e){return Response.json({passed:false,error:e instanceof Error?e.message:String(e)});}}};\n";
const toOutcome = (
  id: string,
  r: Readonly<{ passed: boolean; detail: string; durationMs: number }>,
): PureMutantOutcome => ({ id, status: r.passed ? "survived" : "killed", detail: r.detail, durationMs: r.durationMs });

function runVm(src: string, h: string, ms: number) {
  const t0 = performance.now();
  try {
    runInContext(
      `(()=>{'use strict';\n${stripEx(src)}\n${stripEx(h)}\nreturn true;})()`,
      createContext(Object.create(null) as Record<string, unknown>),
      { timeout: ms },
    );
    return { passed: true, detail: "passed", durationMs: Math.round(performance.now() - t0) };
  } catch (e) {
    return {
      passed: false,
      detail: e instanceof Error ? e.message : String(e),
      durationMs: Math.round(performance.now() - t0),
    };
  }
}

function scoreOf(res: readonly PureMutantOutcome[]) {
  const killed = res.filter((r) => r.status === "killed").length,
    survived = res.filter((r) => r.status === "survived").length;
  return { killed, survived, killScorePct: res.length === 0 ? 100 : Math.round((killed / res.length) * 1000) / 10 };
}

function runInWorkerd(opts: PureMutantBatchOptions, bin: string, canary: PureMutantCase, ms: number) {
  const tasks: WorkerdTask[] = [
    { id: "__base__", src: opts.moduleSource },
    { id: canary.id, src: canary.mutatedSource },
    ...opts.mutants.map((m) => ({ id: m.id, src: m.mutatedSource })),
  ].map((c) => ({ id: c.id, code: workerMod(c.src, opts.testHarnessSource), mainModule: "mutant.js", poolKey: c.id }));
  const batch = runWorkerdBatch(tasks, {
    binaryPath: bin,
    ...(opts.poolSize !== undefined ? { poolSize: opts.poolSize } : {}),
    timeoutMs: Math.max(ms * 4, 5_000),
    reuseMode: "ephemeral",
  });
  const byId = new Map(batch.results.map((r) => [r.id, r]));
  const chk = (id: string) => {
    const r = byId.get(id);
    if (!r || !r.ok) return { passed: false, detail: r?.error ?? "WORKERD_FAILED", durationMs: r?.durationMs ?? 0 };
    const passed = isRecord(r.data) && r.data["passed"] === true;
    const detail =
      isRecord(r.data) && typeof r.data["error"] === "string" ? r.data["error"] : passed ? "passed" : "failed";
    return { passed, detail, durationMs: r.durationMs };
  };
  return {
    baselinePassed: chk("__base__").passed,
    canaryKilled: !chk(canary.id).passed,
    results: opts.mutants.map((m) => toOutcome(m.id, chk(m.id))),
  };
}

export async function runPureMutantBatch(o: PureMutantBatchOptions): Promise<PureMutantBatchReceipt> {
  const t0 = performance.now(),
    mP = classifyMutantPurity(o.moduleSource),
    hP = classifyMutantPurity(o.testHarnessSource);
  const reasons = [...new Set([...mP.reasons, ...hP.reasons])].toSorted();
  const mk = (f: Omit<PureMutantBatchReceipt, "schema" | "durationMs">): PureMutantBatchReceipt => ({
    schema: "siso.isolate.pure-mutants/1",
    ...f,
    durationMs: Math.round(performance.now() - t0),
  });
  const fail = (
    tier: PureMutantBatchReceipt["routedTier"],
    exec: PureMutantBatchReceipt["executor"],
    fb: boolean,
    bp: boolean,
    ck: boolean,
    reason: string,
  ) =>
    mk({
      ok: false,
      routedTier: tier,
      executor: exec,
      fallbackRequired: fb,
      purityReasons: fb ? reasons : [],
      baselinePassed: bp,
      canaryKilled: ck,
      killed: 0,
      survived: o.mutants.length,
      killScorePct: 0,
      results: [],
      reason,
    });

  if (!mP.pure || !hP.pure) {
    if (!o.statefulFallback)
      return fail("stateful-fallback", "none", true, false, false, `STATEFUL_FALLBACK_REQUIRED: ${reasons.join(", ")}`);
    const res = await o.statefulFallback({
      moduleSource: o.moduleSource,
      testHarnessSource: o.testHarnessSource,
      mutants: o.mutants,
      reasons,
    });
    return mk({
      ok: true,
      routedTier: "stateful-fallback",
      executor: "stateful-fallback",
      fallbackRequired: true,
      purityReasons: reasons,
      baselinePassed: true,
      canaryKilled: true,
      ...scoreOf(res),
      results: res,
    });
  }

  const canary = o.canary ?? synthesizeCanaryMutant(o.moduleSource),
    mode = o.executionMode ?? "auto";
  const ms = Math.max(50, Math.floor(o.timeoutMs ?? DEFAULT_PURE_MUTANT_TIMEOUT_MS));
  const probe = mode === "vm-isolate" ? null : probeWorkerd(o.workerdBinaryPath, o.env ?? process.env);
  if (mode === "workerd" && (!probe?.available || !probe.binaryPath))
    return fail("pure-isolate", "none", false, false, false, probe?.reason ?? "UNAVAILABLE");
  const useW = Boolean(probe?.available && probe.binaryPath),
    exec: "workerd" | "vm-isolate" = useW ? "workerd" : "vm-isolate";
  const run =
    useW && probe?.binaryPath
      ? runInWorkerd(o, probe.binaryPath, canary, ms)
      : (() => {
          const bp = runVm(o.moduleSource, o.testHarnessSource, ms).passed;
          const ck = !runVm(canary.mutatedSource, o.testHarnessSource, ms).passed;
          const results =
            bp && ck ? o.mutants.map((m) => toOutcome(m.id, runVm(m.mutatedSource, o.testHarnessSource, ms))) : [];
          return { baselinePassed: bp, canaryKilled: ck, results };
        })();
  if (!run.baselinePassed) return fail("pure-isolate", exec, false, false, run.canaryKilled, "BASELINE_FAILED");
  if (!run.canaryKilled) return fail("pure-isolate", exec, false, true, false, "ANTI_CHEAT_CANARY_SURVIVED");
  return mk({
    ok: true,
    routedTier: "pure-isolate",
    executor: exec,
    fallbackRequired: false,
    purityReasons: [],
    baselinePassed: true,
    canaryKilled: true,
    ...scoreOf(run.results),
    results: run.results,
  });
}
