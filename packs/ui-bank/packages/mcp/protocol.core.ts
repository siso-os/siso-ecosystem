// MCP over JSON-RPC 2.0: initialize, ping, tools/list, tools/call. The four tools are the whole agent surface
// of the Bank. The organ catalog, file access and the clock arrive through `Deps`, so this module has no I/O of
// its own; tests drive it directly and over a real stdio pipe (bin/siso-ui-bank-mcp.ts).
import { checkGapInput, isRecord, makeGapReceipt, parseGapLog } from "../shared/core/shared.api.ts";
import type { CatalogOrgan } from "./organ-catalog.core.ts";
import type { GapReceipt } from "../shared/index.ts";
import { queryBank } from "./query.core.ts";
import { validateSpec } from "./validate-spec.core.ts";

export const SERVER_INFO = { name: "siso-ui-bank", version: "0.1.0" };
/** Gaps group by the organ that blocked them; promotion decisions live in Bedrock `evolve`, not here. */
const archetypeOf = (r: Pick<GapReceipt, "blockedOrgan">): string => r.blockedOrgan ?? "novel";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export type Deps = {
  catalog: readonly CatalogOrgan[];
  readGapLog: () => Promise<string>;
  appendGapLine: (line: string) => Promise<void>;
  now: () => string;
  sealKey?: string;
};

type Id = string | number | null;
export type RpcResponse = { jsonrpc: "2.0"; id: Id; result: unknown } | { jsonrpc: "2.0"; id: Id; error: { code: number; message: string;
  data?: unknown } };
export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export const RPC = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

const str = (type: "string"): { type: "string" } => ({ type });
export const TOOLS = [
  {
    name: "ui_bank_query",
    description: "Call BEFORE writing UI. Maps a screen intent to one of the 6 Bank organs + a starter screen.spec.json the compiler accepts (<=180 " +
      "tokens). conf none => ui_bank_log_gap.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["intent"],
      properties: { intent: str("string"), entityFields: { type: "array", items: str("string"), maxItems: 32 }, maxResults: { type: "integer", minimum: 1,
        maximum: 3 } },
    },
  },
  {
    name: "ui_bank_validate_spec",
    description: "Validate a screen.spec.json against its edg.json with the real compiler before codegen. Returns issue codes + paths.",
    inputSchema: { type: "object", additionalProperties: false, required: ["screenSpec", "edg"], properties: { screenSpec: { type: "object" }, edg: {
      type: "object" } } },
  },
  {
    name: "ui_bank_log_gap",
    description: "Record that no organ fit and custom UI was written. Appends a sealed GapReceipt to .siso/ui-bank-gaps.jsonl.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["repoId", "screenIntent", "reason", "customLocWritten"],
      properties: {
        repoId: str("string"), screenIntent: str("string"), blockedOrgan: { type: ["string", "null"] }, reason: str("string"),
        customLocWritten: { type: "integer", minimum: 0 }, tokensSpentEst: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "ui_bank_stats",
    description: "Organ catalog coverage and gap counts per blocking organ.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
] as const;

const text = (value: unknown, isError = false): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? {
  isError: true } : {}) });

export async function callTool(name: string, args: Record<string, unknown>, deps: Deps): Promise<ToolResult | null> {
  switch (name) {
    case "ui_bank_query": {
      const intent = args["intent"];
      if (typeof intent !== "string" || intent.trim().length < 2 || intent.length > 2000) return text({ error: "intent: string 2..2000 chars" }, true);
      const fields = args["entityFields"];
      if (fields !== undefined && (!Array.isArray(fields) || !fields.every((f: unknown) => typeof f === "string"))) return text({
        error: "entityFields: string[]" }, true);
      const max = args["maxResults"];
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max))) return text({ error: "maxResults: integer 1..3" }, true);
      const answer = queryBank(deps.catalog, { intent, ...(Array.isArray(fields) ? { entityFields: fields.filter((f: unknown): f is string =>
        typeof f === "string") } : {}), ...(typeof max === "number" ? { maxResults: max } : {}) });
      return { content: [{ type: "text", text: answer.text }] };
    }
    case "ui_bank_validate_spec": {
      const out = validateSpec(args["screenSpec"], args["edg"]);
      return text(out, !out.ok);
    }
    case "ui_bank_log_gap": {
      const checked = checkGapInput(args);
      if (!checked.ok) return text({ ok: false, errors: checked.errors }, true);
      const receipt = makeGapReceipt(checked.value, "mcp", deps.now(), deps.sealKey);
      await deps.appendGapLine(`${JSON.stringify(receipt)}\n`);
      return text({ ok: true, gapId: receipt.gapId, archetype: archetypeOf(receipt) });
    }
    case "ui_bank_stats": {
      const { receipts, rejected } = parseGapLog(await deps.readGapLog(), deps.sealKey);
      const byArchetype: Record<string, number> = {};
      for (const r of receipts) { const a = archetypeOf(r); byArchetype[a] = (byArchetype[a] ?? 0) + 1; }
      const ids = new Set<string>(deps.catalog.map((o) => o.id));
      const onExisting = receipts.filter((r) => ids.has(archetypeOf(r))).length;
      return text({
        organs: deps.catalog.length,
        coverage: { gaps: receipts.length, onExistingOrgans: onExisting, novel: receipts.length - onExisting },
        invalidLines: rejected.length,
        byArchetype,
      });
    }
    default:
      return null;
  }
}

/** One JSON-RPC message in, at most one response out (notifications get none). */
export async function handleMessage(message: unknown, deps: Deps): Promise<RpcResponse | null> {
  if (Array.isArray(message)) return { jsonrpc: "2.0", id: null, error: { code: RPC.invalidRequest, message: "batches are not supported" } };
  if (!isRecord(message) || message["jsonrpc"] !== "2.0" || typeof message["method"] !== "string") {
    const id = isRecord(message) && (typeof message["id"] === "string" || typeof message["id"] === "number") ? message["id"] : null;
    return { jsonrpc: "2.0", id, error: { code: RPC.invalidRequest, message: "not a JSON-RPC 2.0 request" } };
  }
  const rawId = message["id"];
  const isNotification = !("id" in message);
  const id: Id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
  const method = message["method"];
  const params = isRecord(message["params"]) ? message["params"] : {};
  const ok = (result: unknown): RpcResponse | null => (isNotification ? null : { jsonrpc: "2.0", id, result });
  const fail = (code: number, msg: string): RpcResponse | null => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message: msg } });
  try {
    switch (method) {
      case "initialize": {
        const asked = params["protocolVersion"];
        const protocolVersion = typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return ok({
          protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO,
          instructions: "Before hand-writing any UI, call ui_bank_query. If conf is none, build it and call ui_bank_log_gap.",
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: TOOLS });
      case "tools/call": {
        const name = params["name"];
        if (typeof name !== "string") return fail(RPC.invalidParams, "params.name required");
        const args = params["arguments"] === undefined ? {} : params["arguments"];
        if (!isRecord(args)) return fail(RPC.invalidParams, "params.arguments must be an object");
        const result = await callTool(name, args, deps);
        if (!result) return fail(RPC.invalidParams, `unknown tool: ${name}`);
        return ok(result);
      }
      default:
        return fail(RPC.methodNotFound, `method not found: ${method}`);
    }
  } catch (error) {
    return fail(RPC.internal, error instanceof Error ? error.message : String(error));
  }
}
