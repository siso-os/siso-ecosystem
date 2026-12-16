// Cloudflare workerd Dynamic Worker Loader: globalOutbound: null, pooled worker IDs, capnp, timeout/crash handling.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { performance } from "node:perf_hooks";
import { isRecord, parseJson, sha256 } from "../contract/contract.api.ts";

export const WORKERD_COMPAT_DATE = "2026-11-01";
export const DEFAULT_POOL_SIZE = 8;
export const DEFAULT_WORKERD_TIMEOUT_MS = 10_000;
const IDENT = /^[A-Za-z0-9_.-]{1,64}$/,
  DATE = /^\d{4}-\d{2}-\d{2}$/,
  PREFIX = "SISO_WORKERD_JSON:";

export type WorkerdAvailability = Readonly<{
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  reason?: string;
}>;
export type WorkerdTask = Readonly<{
  id: string;
  code: string;
  mainModule?: string;
  payload?: unknown;
  poolKey?: string;
}>;
export type WorkerdRunOptions = Readonly<{
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  poolSize?: number;
  loaderId?: string;
  compatibilityDate?: string;
  timeoutMs?: number;
  reuseMode?: "pooled" | "ephemeral";
}>;
export type WorkerdTaskResult = Readonly<{
  id: string;
  ok: boolean;
  poolWorkerId: string;
  status: number;
  data: unknown;
  error?: string;
  networkBlocked: boolean;
  durationMs: number;
}>;
export type WorkerdBatchReceipt = Readonly<{
  schema: "siso.isolate.workerd/1";
  ok: boolean;
  binaryPath: string | null;
  loaderId: string;
  poolSize: number;
  uniquePoolIds: readonly string[];
  results: readonly WorkerdTaskResult[];
  timedOut: boolean;
  exitCode: number | null;
  stderr: string;
  durationMs: number;
}>;

const isExec = (p: string): boolean => {
  if (!existsSync(p)) return false;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const numOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function resolveWorkerdBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const e = env["SISO_WORKERD_BIN"]?.trim();
  if (e && isExec(e)) return e;
  for (const d of (env["PATH"] ?? "").split(delimiter)) if (d && isExec(join(d, "workerd"))) return join(d, "workerd");
  return null;
}

export function probeWorkerd(binaryPath?: string, env: NodeJS.ProcessEnv = process.env): WorkerdAvailability {
  const bin = binaryPath ?? resolveWorkerdBinary(env);
  if (!bin || !isExec(bin)) return { available: false, binaryPath: bin, version: null, reason: "workerd not found" };
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3_000 });
  return r.status === 0
    ? { available: true, binaryPath: bin, version: (r.stdout || r.stderr).trim().split("\n")[0] ?? "unknown" }
    : { available: false, binaryPath: bin, version: null, reason: (r.stderr || r.stdout).trim() };
}

export function stablePoolSlot(
  key: string,
  poolSize = DEFAULT_POOL_SIZE,
): { readonly slot: number; readonly workerId: string } {
  const n = Math.max(1, Math.min(32, Math.floor(Number.isFinite(poolSize) ? poolSize : DEFAULT_POOL_SIZE)));
  const slot = Number.parseInt(sha256(key).slice(0, 8), 16) % n;
  return { slot, workerId: `siso-pool-${String(slot)}` };
}

export function buildWorkerdCapnpConfig(
  o: Readonly<{
    serviceName: string;
    loaderId: string;
    runnerFilename: string;
    compatibilityDate?: string;
  }>,
): string {
  const c = o.compatibilityDate ?? WORKERD_COMPAT_DATE;
  for (const [k, v] of [
    ["SERVICE_NAME", o.serviceName],
    ["LOADER_ID", o.loaderId],
    ["RUNNER_FILENAME", o.runnerFilename],
  ] as const) {
    if (!IDENT.test(v)) throw new Error(`INVALID_${k}: ${v}`);
  }
  if (!DATE.test(c)) throw new Error(`INVALID_COMPAT_DATE: ${c}`);
  return (
    `using Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = (services = [(name = "${o.serviceName}", worker = (` +
    `compatibilityDate = "${c}", modules = [(name = "${o.runnerFilename}", esModule = embed "${o.runnerFilename}")], ` +
    `bindings = [(name = "LOADER", workerLoader = (id = "${o.loaderId}"))]))]);\n`
  );
}

export function buildWorkerdHarnessScript(
  tasks: readonly WorkerdTask[],
  opts: Readonly<{ poolSize: number; compatibilityDate: string; reuseMode: "pooled" | "ephemeral" }>,
): string {
  const list = tasks.map((t) => ({
    id: t.id,
    code: t.code,
    h: sha256(t.code).slice(0, 16),
    m: t.mainModule ?? "main.js",
    hp: t.payload !== undefined,
    p: t.payload ?? null,
    pid: stablePoolSlot(t.poolKey ?? t.id, opts.poolSize).workerId,
  }));
  return (
    `const T=${JSON.stringify(list)},C=${JSON.stringify(opts.compatibilityDate)},R=${JSON.stringify(opts.reuseMode)};\n` +
    "export default{async test(_c,env){const out=[],b=new Map();for(const t of T){const t0=Date.now();" +
    "let ok=false,status=0,data=null,error,networkBlocked=false;try{" +
    "const sp={compatibilityDate:C,mainModule:t.m,modules:{[t.m]:t.code},globalOutbound:null};" +
    'const p=b.get(t.pid),u=R==="pooled"&&(p===undefined||p===t.h);' +
    "const w=u?(b.set(t.pid,t.h),env.LOADER.get(t.pid,()=>sp)):env.LOADER.load(sp);" +
    'const i=t.hp?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(t.p)}:{method:"GET"};' +
    'const r=await w.getEntrypoint().fetch(new Request("https://sandbox.invalid/",i));status=r.status;const s=await r.text();' +
    'try{data=JSON.parse(s);}catch{data=s;}ok=r.ok;if(!ok)error="HTTP_"+String(r.status);' +
    "}catch(e){error=e instanceof Error?e.message:String(e);networkBlocked=/not permitted to access the internet|globalOutbound/i.test(error);}" +
    "const row={id:t.id,ok,poolWorkerId:t.pid,status,data,networkBlocked,durationMs:Date.now()-t0};if(error!==undefined)row.error=error;out.push(row);}" +
    `console.log(${JSON.stringify(PREFIX)}+JSON.stringify(out));}};\n`
  );
}

export function parseWorkerdOutput(stdout: string): readonly WorkerdTaskResult[] {
  const line = stdout.split("\n").find((l) => l.startsWith(PREFIX));
  if (line === undefined) return [];
  let raw: unknown;
  try {
    raw = parseJson(line.slice(PREFIX.length));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: WorkerdTaskResult[] = [];
  for (const x of raw) {
    if (!isRecord(x)) continue;
    out.push({
      id: typeof x["id"] === "string" ? x["id"] : "",
      ok: x["ok"] === true,
      poolWorkerId: typeof x["poolWorkerId"] === "string" ? x["poolWorkerId"] : "",
      status: numOf(x["status"]),
      data: x["data"] ?? null,
      networkBlocked: x["networkBlocked"] === true,
      durationMs: numOf(x["durationMs"]),
      ...(typeof x["error"] === "string" ? { error: x["error"] } : {}),
    });
  }
  return out;
}

export function runWorkerdBatch(tasks: readonly WorkerdTask[], opts: WorkerdRunOptions = {}): WorkerdBatchReceipt {
  const t0 = performance.now(),
    poolSize = Math.max(1, Math.min(32, Math.floor(opts.poolSize ?? DEFAULT_POOL_SIZE)));
  const loaderId = opts.loaderId ?? "siso-isolate-loader",
    compat = opts.compatibilityDate ?? WORKERD_COMPAT_DATE;
  const ms = Math.max(250, Math.floor(opts.timeoutMs ?? DEFAULT_WORKERD_TIMEOUT_MS)),
    mode = opts.reuseMode ?? "pooled";
  const bin = opts.binaryPath ?? resolveWorkerdBinary(opts.env ?? process.env);
  const mk = (
    ok: boolean,
    uniquePoolIds: readonly string[],
    results: readonly WorkerdTaskResult[],
    timedOut: boolean,
    exitCode: number | null,
    stderr: string,
  ): WorkerdBatchReceipt => ({
    schema: "siso.isolate.workerd/1",
    ok,
    binaryPath: bin,
    loaderId,
    poolSize,
    uniquePoolIds,
    results,
    timedOut,
    exitCode,
    stderr,
    durationMs: Math.round(performance.now() - t0),
  });
  if (!tasks.length) return mk(true, [], [], false, 0, "");
  if (!bin || !isExec(bin)) return mk(false, [], [], false, null, "WORKERD_UNAVAILABLE");
  const dir = mkdtempSync(join(tmpdir(), "swr-"));
  try {
    writeFileSync(
      join(dir, "r.mjs"),
      buildWorkerdHarnessScript(tasks, { poolSize, compatibilityDate: compat, reuseMode: mode }),
    );
    writeFileSync(
      join(dir, "r.capnp"),
      buildWorkerdCapnpConfig({ serviceName: "iso", loaderId, runnerFilename: "r.mjs", compatibilityDate: compat }),
    );
    const r = spawnSync(bin, ["test", "--experimental", "r.capnp"], {
      cwd: dir,
      encoding: "utf8",
      timeout: ms,
      maxBuffer: 16 * 1024 * 1024,
    });
    const to =
      (isRecord(r.error) && r.error["code"] === "ETIMEDOUT") || r.signal === "SIGTERM" || r.signal === "SIGKILL";
    const res = parseWorkerdOutput(r.stdout ?? ""),
      ids = [...new Set(res.map((x) => x.poolWorkerId).filter(Boolean))].toSorted();
    return mk(
      !to && r.status === 0 && res.length === tasks.length && res.every((x) => x.ok),
      ids,
      res,
      to,
      r.status,
      (r.stderr ?? "").trim().slice(0, 4000),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
