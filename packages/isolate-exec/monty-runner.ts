// @pydantic/monty / external Python sandbox adapter: deny-by-default static + runtime policy, clean probe. Zero npm deps.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { isRecord, parseJson } from "../contract/contract.api.ts";

export const DEFAULT_MONTY_MEMORY_BYTES = 10_000_000;
export const DEFAULT_MONTY_TIMEOUT_MS = 2_000;

export type MontyAvailability = Readonly<{
  available: boolean;
  mode: "module" | "binary" | "unavailable";
  targetPath: string | null;
  reason?: string;
}>;
export type MontyPolicyViolation = Readonly<{ rule: string; detail: string }>;
export type MontyLimits = Readonly<{ maxMemoryBytes?: number; timeoutMs?: number }>;
export type MontyRunRequest = Readonly<{
  code: string;
  inputs?: Readonly<Record<string, unknown>>;
  limits?: MontyLimits;
}>;
export type MontyRunOptions = Readonly<{ env?: NodeJS.ProcessEnv; skipStaticPolicy?: boolean }>;
export type MontyReceipt = Readonly<{
  schema: "siso.isolate.monty/1";
  ok: boolean;
  mode: "module" | "binary" | "unavailable";
  value: unknown;
  violations: readonly MontyPolicyViolation[];
  error?: string;
  durationMs: number;
}>;

const DENY: readonly { readonly rule: string; readonly re: RegExp; readonly detail: string }[] = [
  { rule: "deny/fs", re: /\b(?:open|pathlib|shutil)\b/, detail: "fs denied" },
  { rule: "deny/exec", re: /\b(?:subprocess|__import__|eval|exec|compile)\b/, detail: "exec denied" },
  { rule: "deny/env", re: /\b(?:os|sys|environ|getenv)\b/, detail: "env denied" },
  { rule: "deny/net", re: /\b(?:socket|urllib|http|requests|httpx|ssl|ftplib)\b/, detail: "net denied" },
];

export function inspectPythonDenyPolicy(code: string): readonly MontyPolicyViolation[] {
  const s = code.replace(/#[^\n]*/g, "");
  return DENY.filter((r) => r.re.test(s)).map(({ rule, detail }) => ({ rule, detail }));
}

const isExec = (p: string): boolean => {
  if (!existsSync(p)) return false;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

function resolveMod(raw: string): string | null {
  if (!existsSync(raw)) return null;
  const st = statSync(raw);
  if (st.isFile()) return raw;
  return st.isDirectory()
    ? ([join(raw, "dist", "node.js"), join(raw, "dist", "index.js"), join(raw, "index.js")].find(existsSync) ?? null)
    : null;
}

export function probeMonty(env: NodeJS.ProcessEnv = process.env): MontyAvailability {
  const m = env["SISO_MONTY_MODULE"]?.trim();
  if (m) {
    const r = resolveMod(m);
    return r
      ? { available: true, mode: "module", targetPath: r }
      : { available: false, mode: "unavailable", targetPath: m, reason: "missing" };
  }
  const b = env["SISO_MONTY_BIN"]?.trim();
  if (b) {
    return isExec(b)
      ? { available: true, mode: "binary", targetPath: b }
      : { available: false, mode: "unavailable", targetPath: b, reason: "not exec" };
  }
  return { available: false, mode: "unavailable", targetPath: null, reason: "no Monty configured" };
}

type Rec = Readonly<Record<string, unknown>>;
type Sess = Readonly<{
  feedRun: (c: string, o?: Readonly<{ inputs?: Rec }>) => Promise<unknown>;
  close?: () => Promise<void> | void;
}>;
type Pool = Readonly<{
  checkout: (o: Readonly<{ limits: Readonly<{ maxMemory: number; maxFeedDurationSecs: number }> }>) => Promise<Sess>;
  close?: () => Promise<void> | void;
}>;
type Ctor = Readonly<{ create: () => Promise<Pool> }>;
const isCtor = (v: unknown): v is Ctor =>
  (typeof v === "function" || isRecord(v)) && typeof Reflect.get(v, "create") === "function";

function rtViol(msg: string): readonly MontyPolicyViolation[] {
  if (/PermissionError|Permission denied|open/i.test(msg)) return [{ rule: "runtime/deny-fs", detail: msg }];
  if (/ModuleNotFoundError|ImportError|import/i.test(msg)) return [{ rule: "runtime/deny-import", detail: msg }];
  if (/MemoryError|Timeout|Duration|Limit/i.test(msg)) return [{ rule: "runtime/resource-limit", detail: msg }];
  return [];
}

const mk = (
  mode: MontyReceipt["mode"],
  ok: boolean,
  value: unknown,
  violations: readonly MontyPolicyViolation[],
  t0: number,
  error?: string,
): MontyReceipt => ({
  schema: "siso.isolate.monty/1",
  ok,
  mode,
  value,
  violations,
  ...(error !== undefined ? { error } : {}),
  durationMs: Math.round(performance.now() - t0),
});

async function runModule(
  path: string,
  req: MontyRunRequest,
  mem: number,
  ms: number,
  t0: number,
): Promise<MontyReceipt> {
  const loaded: unknown = await import(pathToFileURL(path).href);
  const ctor = isRecord(loaded) ? loaded["Monty"] : undefined;
  if (!isCtor(ctor)) return mk("module", false, null, [], t0, `MONTY_MODULE_INVALID: ${path}`);
  const pool = await ctor.create();
  try {
    const s = await pool.checkout({ limits: { maxMemory: mem, maxFeedDurationSecs: Math.max(0.05, ms / 1000) } });
    try {
      return mk("module", true, await s.feedRun(req.code, req.inputs ? { inputs: req.inputs } : undefined), [], t0);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return mk("module", false, null, rtViol(msg), t0, msg);
    } finally {
      await s.close?.();
    }
  } finally {
    await pool.close?.();
  }
}

function runBin(path: string, req: MontyRunRequest, mem: number, ms: number, t0: number): MontyReceipt {
  const r = spawnSync(path, [], {
    input: JSON.stringify({ code: req.code, inputs: req.inputs ?? {}, limits: { maxMemoryBytes: mem, timeoutMs: ms } }),
    encoding: "utf8",
    timeout: ms,
    maxBuffer: 4 * 1024 * 1024,
  });
  if ((isRecord(r.error) && r.error["code"] === "ETIMEDOUT") || r.signal === "SIGTERM" || r.signal === "SIGKILL") {
    return mk("binary", false, null, [{ rule: "runtime/timeout", detail: `${String(ms)}ms` }], t0, "MONTY_TIMEOUT");
  }
  let parsed: unknown;
  try {
    parsed = parseJson((r.stdout ?? "").trim());
  } catch {
    const msg = (r.stderr || r.stdout || `exit ${String(r.status)}`).trim();
    return mk("binary", false, null, rtViol(msg), t0, msg);
  }
  if (!isRecord(parsed)) return mk("binary", false, null, [], t0, "MONTY_INVALID_RESPONSE");
  const ok = parsed["ok"] === true && r.status === 0,
    err = typeof parsed["error"] === "string" ? parsed["error"] : undefined;
  const rawV = Array.isArray(parsed["violations"]) ? parsed["violations"].filter(isRecord) : [];
  const viol: readonly MontyPolicyViolation[] =
    rawV.length > 0
      ? rawV.map((v) => ({
          rule: typeof v["rule"] === "string" ? v["rule"] : "runtime/violation",
          detail: typeof v["detail"] === "string" ? v["detail"] : "",
        }))
      : err !== undefined
        ? rtViol(err)
        : [];
  return mk("binary", ok, ok ? (parsed["value"] ?? null) : null, viol, t0, err);
}

export async function runMonty(req: MontyRunRequest, opts: MontyRunOptions = {}): Promise<MontyReceipt> {
  const t0 = performance.now();
  if (opts.skipStaticPolicy !== true) {
    const v = inspectPythonDenyPolicy(req.code);
    if (v.length > 0) return mk("unavailable", false, null, v, t0, `POLICY_DENIED: ${v.map((x) => x.rule).join(", ")}`);
  }
  const a = probeMonty(opts.env ?? process.env);
  if (!a.available || !a.targetPath || a.mode === "unavailable")
    return mk("unavailable", false, null, [], t0, a.reason ?? "UNAVAILABLE");
  const mem = Math.max(1_000_000, Math.floor(req.limits?.maxMemoryBytes ?? DEFAULT_MONTY_MEMORY_BYTES));
  const ms = Math.max(50, Math.floor(req.limits?.timeoutMs ?? DEFAULT_MONTY_TIMEOUT_MS));
  return a.mode === "module" ? runModule(a.targetPath, req, mem, ms, t0) : runBin(a.targetPath, req, mem, ms, t0);
}
