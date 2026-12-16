// Flywheel radar.json bridge + fail-closed siso.radar.pr-bundle/1 promotion bundler.
import { isRecord } from "../../contract/contract.api.ts";
import { DENIED_SPDX, licenseTrapFor, type LicenseTrap } from "../license-deny.api.ts";
import { classifyFence, classifyRail, parseGithubRepo } from "./harvest.ts";
import type { Candidate, Grade, Radar, Receipt, Status } from "./registry.ts";
import type { Trial } from "./trial.ts";

export type TargetRepo = "siso-ecosystem" | "siso-omarchy" | "harness-hooks";
export type LicenseFence = "DIRECT" | "PROCESS";
export interface FlywheelRadarDocument {
  schema: "siso.radar.flywheel/1";
  generatedAt: string;
  candidates: readonly {
    id: string;
    name: string;
    dimension: string;
    bottleneck: string | null;
    stage: string | null;
    status: Status;
    grade: Grade;
    receipt: string | null;
    verdict: string | null;
    measuredAt: string | null;
    ttlDays: number;
    falsifier: string;
    note: string;
    repo?: string;
    trial?: Trial;
  }[];
}
export type PrBundleRejectionCode =
  | "RUN_REJECTED"
  | "MISSING_RECEIPT"
  | "RECEIPT_OWNER_MISMATCH"
  | "UNMEASURED_RECEIPT"
  | "VERDICT_NOT_PROMOTE"
  | "INSUFFICIENT_RUNS"
  | "FALSE_POSITIVES_EXCEEDED"
  | "PLANTED_CHECK_MISSING"
  | "PLANTED_CHECK_FAILED"
  | "ARCHIVED_LICENSE_TRAP"
  | "MISSING_EVIDENCE";
export interface PrBundleRejection {
  candidateId: string;
  reasonCode: PrBundleRejectionCode;
  detail: string;
}
export interface PrBundle {
  candidateId: string;
  name: string;
  targetRepo: TargetRepo;
  fence: LicenseFence;
  branchName: string;
  prTitle: string;
  repoUrl: string | null;
  evidence: {
    source: "run" | "receipt";
    verdict: string;
    receiptId: string | null;
    runs: number;
    speedup: number | null;
    plantedCaught: number | null;
    falsePositives: number;
    machine: string;
    falsifier: string;
  };
  filesToTouch: readonly string[];
  licenseChecklist: readonly string[];
}
export interface PrBundleReport {
  schema: "siso.radar.pr-bundle/1";
  generatedAt: string;
  eligibleCount: number;
  rejectedCount: number;
  bundles: readonly PrBundle[];
  rejected: readonly PrBundleRejection[];
}

type ParsedRun = {
  verdict: string | null;
  runs: number | null;
  fp: number | null;
  speedup: number | null;
  machine: string;
  measuredAt: string | null;
  codes: readonly number[] | null;
  sum: { caught: number; missed: number; wrong: number; infra: number } | null;
};
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const extractDate = (t: string | undefined): string | null => {
  if (!t) return null;
  const d = /\b(20\d{2}-\d{2}-\d{2})\b/u.exec(t);
  if (d?.[1]) return d[1];
  const c = /\b(20\d{2})(\d{2})(\d{2})\b/u.exec(t);
  return c?.[1] && c[2] && c[3] ? `${c[1]}-${c[2]}-${c[3]}` : null;
};

function parseRun(raw: unknown): ParsedRun | null {
  if (!isRecord(raw)) return null;
  const m = isRecord(raw["metrics"]) ? raw["metrics"] : null,
    pr = isRecord(raw["plantedRun"]) ? raw["plantedRun"] : null;
  const codes =
    pr && Array.isArray(pr["exitCodes"])
      ? pr["exitCodes"].filter((x): x is number => typeof x === "number" && Number.isFinite(x))
      : null;
  let sum: ParsedRun["sum"] = null;
  if (m && isRecord(m["planted"])) {
    const p = m["planted"],
      caught = num(p["caught"]),
      missed = num(p["missed"]),
      wrong = num(p["wrong-failure"]),
      infra = num(p["infra"]);
    if (caught !== null && missed !== null && wrong !== null && infra !== null) sum = { caught, missed, wrong, infra };
  }
  return {
    verdict: typeof raw["verdict"] === "string" ? raw["verdict"] : null,
    runs: num(raw["runs"]) ?? num(m?.["runs"]),
    fp: num(raw["falsePositives"]) ?? num(m?.["falsePositives"]),
    speedup: num(m?.["speedup"]),
    machine: typeof raw["machine"] === "string" && raw["machine"].trim() ? raw["machine"] : "unknown",
    measuredAt: typeof raw["measuredAt"] === "string" ? extractDate(raw["measuredAt"]) : null,
    codes,
    sum,
  };
}

function measuredAtOf(c: Candidate, rc: Receipt | undefined, run: ParsedRun | null, nowIso: string): string | null {
  if (run?.measuredAt) return run.measuredAt;
  if (rc) {
    const d = extractDate(rc.provenance) ?? extractDate(rc.id) ?? extractDate(rc.source);
    if (d) return d;
    if (rc.grade === "MEASURED") return nowIso.slice(0, 10);
  }
  return (run && run.verdict !== null) || (c.grade === "MEASURED" && c.receipt !== null) ? nowIso.slice(0, 10) : null;
}

export function buildFlywheelRadarJson(radar: Radar, nowIso: string, ttlDays = 30): FlywheelRadarDocument {
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 365) throw new Error("ttlDays must be 1..365");
  const runs = radar.benchmarks.runs ?? {};
  return {
    schema: "siso.radar.flywheel/1",
    generatedAt: nowIso,
    candidates: radar.candidates.map((c) => {
      const rc = c.receipt ? radar.benchmarks.receipts[c.receipt] : undefined,
        run = parseRun(runs[c.id]);
      return {
        id: c.id,
        name: c.name,
        dimension: c.dimension,
        bottleneck: c.bottleneck,
        stage: c.trial?.stage ?? c.bottleneck,
        status: c.status,
        grade: c.grade,
        receipt: c.receipt,
        verdict: run?.verdict === "REJECT" ? "REJECT" : (rc?.verdict ?? run?.verdict ?? null),
        measuredAt: measuredAtOf(c, rc, run, nowIso),
        ttlDays,
        falsifier: c.falsifier,
        note: c.note,
        ...(c.repo === undefined ? {} : { repo: c.repo }),
        ...(c.trial === undefined ? {} : { trial: c.trial }),
      };
    }),
  };
}

function findTrap(slug: string | null): LicenseTrap | null {
  if (!slug) return null;
  const low = slug.toLowerCase();
  for (const dep of [`git:${low}`, `action:${low}`, `go:github.com/${low}`, `docker:${low}`]) {
    const h = licenseTrapFor(dep);
    if (h) return h;
  }
  return null;
}

function checkEv(
  c: Candidate,
  run: ParsedRun | null,
  rc: Receipt | undefined,
  minRuns: number,
  maxFp: number,
): PrBundle["evidence"] | PrBundleRejection {
  const rej = (reasonCode: PrBundleRejectionCode, detail: string): PrBundleRejection => ({
    candidateId: c.id,
    reasonCode,
    detail,
  });
  if (run) {
    if (run.verdict === "REJECT") return rej("RUN_REJECTED", "run REJECT");
    if (run.verdict !== "PROMOTE") return rej("VERDICT_NOT_PROMOTE", `run "${run.verdict ?? "null"}"`);
    if (run.runs === null || !Number.isInteger(run.runs) || run.runs < minRuns)
      return rej("INSUFFICIENT_RUNS", `runs<${minRuns}`);
    if (run.fp === null || !Number.isInteger(run.fp) || run.fp > maxFp || run.fp < 0)
      return rej("FALSE_POSITIVES_EXCEEDED", `fp=${String(run.fp)}`);
    if (!run.codes?.length) return rej("PLANTED_CHECK_MISSING", "no plantedRun");
    const okC = run.codes.length >= run.runs && run.codes.every((x) => x === 1);
    const okS =
      !run.sum || (run.sum.caught >= run.runs && run.sum.missed === 0 && run.sum.wrong === 0 && run.sum.infra === 0);
    if (!okC || !okS) return rej("PLANTED_CHECK_FAILED", "planted missed");
    return {
      source: "run",
      verdict: "PROMOTE",
      receiptId: c.receipt,
      runs: run.runs,
      speedup: run.speedup,
      plantedCaught: run.codes.length,
      falsePositives: run.fp,
      machine: run.machine,
      falsifier: c.falsifier,
    };
  }
  if (c.receipt !== null) {
    if (!rc) return rej("MISSING_RECEIPT", `missing "${c.receipt}"`);
    if (rc.candidate !== c.id) return rej("RECEIPT_OWNER_MISMATCH", `owner "${rc.candidate}"`);
    if (rc.grade !== "MEASURED" || !Number.isSafeInteger(rc.n) || rc.n < 1)
      return rej("UNMEASURED_RECEIPT", `grade=${rc.grade}`);
    if (rc.verdict !== "PROMOTE" && rc.verdict !== "ADOPT")
      return rej("VERDICT_NOT_PROMOTE", `verdict "${rc.verdict}"`);
    return {
      source: "receipt",
      verdict: rc.verdict,
      receiptId: rc.id,
      runs: rc.n,
      speedup: rc.multiplier?.x ?? null,
      plantedCaught: null,
      falsePositives: 0,
      machine: rc.machine,
      falsifier: c.falsifier,
    };
  }
  return rej("MISSING_EVIDENCE", "no evidence");
}

export function buildPrBundles(radar: Radar, nowIso: string): PrBundleReport {
  const runs = radar.benchmarks.runs ?? {},
    { minRuns, maxFalsePositives } = radar.floors.promotion,
    bundles: PrBundle[] = [],
    rejected: PrBundleRejection[] = [];
  for (const c of radar.candidates.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
    if (c.status === "ADOPT" || c.status === "REJECT") continue;
    const run = parseRun(runs[c.id]),
      rc = c.receipt !== null ? radar.benchmarks.receipts[c.receipt] : undefined;
    if (run?.verdict === "REJECT") {
      rejected.push({ candidateId: c.id, reasonCode: "RUN_REJECTED", detail: "run REJECT" });
      continue;
    }
    if (c.receipt !== null && !rc) {
      rejected.push({ candidateId: c.id, reasonCode: "MISSING_RECEIPT", detail: `missing "${c.receipt}"` });
      continue;
    }
    const res = checkEv(c, run, rc, minRuns, maxFalsePositives);
    if ("reasonCode" in res) {
      rejected.push(res);
      continue;
    }
    const trap = findTrap(parseGithubRepo(c.repo));
    if (trap?.severity === "deny" && trap.kind === "archived") {
      rejected.push({ candidateId: c.id, reasonCode: "ARCHIVED_LICENSE_TRAP", detail: `archived ${trap.id}` });
      continue;
    }
    const spdx = trap?.license ?? c.trial?.license ?? "",
      targetRepo = classifyRail(c);
    const fence: LicenseFence =
      classifyFence(spdx, c.note) === "PROCESS" || DENIED_SPDX.test(`${spdx} ${c.note}`) || trap?.severity === "deny"
        ? "PROCESS"
        : "DIRECT";
    const base = ["packages/radar/candidates.json", "packages/radar/benchmarks.json"];
    bundles.push({
      candidateId: c.id,
      name: c.name,
      targetRepo,
      fence,
      branchName: `radar/promote-${c.id}`,
      prTitle: `feat(${targetRepo}): promote ${c.id} (${fence})`,
      repoUrl: c.repo ?? null,
      evidence: res,
      filesToTouch:
        targetRepo === "harness-hooks"
          ? ["hooks.manifest.json", ...base]
          : targetRepo === "siso-omarchy"
            ? [`services/${c.id}.service`, ...base]
            : base,
      licenseChecklist: [
        ...(trap ? [`License trap (${trap.id}: ${trap.license}): isolate behind ${fence}`] : []),
        fence === "PROCESS"
          ? `PROCESS-only fence via ${targetRepo}; zero code copy in MIT Bedrock`
          : "DIRECT fence: permissive notice; zero runtime dep bleed",
        "Attach measured receipt in benchmarks.json before ADOPT",
        `Roll out on ${targetRepo} with canary & rollback`,
      ],
    });
  }
  return {
    schema: "siso.radar.pr-bundle/1",
    generatedAt: nowIso,
    eligibleCount: bundles.length,
    rejectedCount: rejected.length,
    bundles,
    rejected,
  };
}
