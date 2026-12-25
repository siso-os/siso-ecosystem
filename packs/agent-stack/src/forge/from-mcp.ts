// src/forge/from-mcp.ts — Meta-generator (clean-room mcp2cli bake): MCP/OpenAPI JSON -> zero-schema typed CLI.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_FAIL, EXIT_USAGE, FORGE_SCHEMA, type InputSchemaMap } from './forge-abi.ts'
import { forgeNew, type ForgeReceipt } from './meta-generators.ts'
import { asRecord, parseJson, records } from '../parse-json.ts'

export interface BakedToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly required?: readonly string[]
    readonly properties?: Readonly<Record<string, { readonly type?: string; readonly enum?: readonly unknown[]; readonly description?: string }>>
  }
}

/** Adds an OpenAPI operation's named parameters to a tool's input schema. */
function readParameters(parameters: unknown, props: Record<string, { type?: string; description?: string }>, required: string[]): void {
  if (!Array.isArray(parameters)) return
  for (const p of records(parameters)) {
    if (typeof p['name'] !== 'string') continue
    const sch = asRecord(p['schema'])
    props[p['name']] = { type: typeof sch['type'] === 'string' ? sch['type'] : 'string',
      ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}) }
    if (p['required'] === true) required.push(p['name'])
  }
}

function extractToolsFromSpec(raw: unknown): BakedToolSpec[] {
  const tools: BakedToolSpec[] = []
  const norm = (t: Record<string, unknown>): BakedToolSpec | null => {
    const name = typeof t['name'] === 'string' ? t['name'].trim() : ''
    if (!name) return null
    const desc = typeof t['description'] === 'string' ? t['description'] : name
    const is = (t['inputSchema'] && typeof t['inputSchema'] === 'object' ? t['inputSchema']
      : { type: 'object', properties: {} }) as BakedToolSpec['inputSchema']
    return {
      name, description: desc,
      inputSchema: {
        type: 'object',
        required: Array.isArray(is.required) ? is.required.filter((x): x is string => typeof x === 'string') : [],
        properties: is.properties && typeof is.properties === 'object' ? is.properties : {},
      },
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) if (item && typeof item === 'object') { const t = norm(item as Record<string, unknown>); if (t) tools.push(t) }
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    if (Array.isArray(o['tools'])) {
      for (const item of o['tools']) if (item && typeof item === 'object') { const t = norm(item as Record<string, unknown>); if (t) tools.push(t) }
    } else if (o['paths'] && typeof o['paths'] === 'object') {
      for (const [pathKey, methods] of Object.entries(o['paths'] as Record<string, Record<string, unknown>>)) {
        if (!methods || typeof methods !== 'object') continue
        for (const [method, opRaw] of Object.entries(methods)) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase()) || !opRaw || typeof opRaw !== 'object') continue
          const op = opRaw as Record<string, unknown>
          const opName = typeof op['operationId'] === 'string' ? op['operationId']
            : `${method.toLowerCase()}_${pathKey.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '')}`
          const props: Record<string, { type?: string; description?: string }> = {}, req: string[] = []
          readParameters(op['parameters'], props, req)
          tools.push({ name: opName, description: typeof op['summary'] === 'string' ? op['summary'] : `${method.toUpperCase()} ${pathKey}`,
            inputSchema: { type: 'object', required: req, properties: props } })
        }
      }
    }
  }
  return tools
}

export function forgeFromMcp(opts: { specPath: string; id: string; title?: string | undefined; outDir: string; force?: boolean }): ForgeReceipt {
  const t0 = performance.now()
  const fail = (exitCode: number, reason: string): ForgeReceipt => ({
    schema: FORGE_SCHEMA, ok: false, exitCode, mode: 'from-mcp', id: opts.id, registered: false, reason, wallMs: Number((performance.now() - t0).toFixed(3)),
      tokens: 0, costUsd: 0,
  })
  const absSpec = resolve(opts.specPath)
  if (!existsSync(absSpec)) return fail(EXIT_USAGE, `spec file missing: ${absSpec}`)
  let raw: unknown
  try { raw = parseJson(readFileSync(absSpec, 'utf8')) } catch (e) { return fail(EXIT_USAGE, `invalid spec JSON: ${(e as Error).message}`) }
  const tools = extractToolsFromSpec(raw)
  if (tools.length === 0) return fail(EXIT_FAIL, 'no MCP or OpenAPI tools found in spec JSON')

  const toolMap = Object.fromEntries(tools.map((t) => [t.name, t]))
  const handlerSource = `
interface HandlerContext { cwd: string; env: NodeJS.ProcessEnv; dryRun: boolean; deopt: (reason: string, tier?: 'T1-ritual' | 'T2-high') => never; }
const BAKED_TOOLS = ${JSON
  .stringify(toolMap)} as Record<string, { name: string; description: string; inputSchema: { type: string; required?: string[]; properties?: Record<string, \
{ type?: string; enum?: unknown[]; description?: string }> } }>;
function validateToolArgs(spec: (typeof BAKED_TOOLS)[string], args: Record<string, unknown>): string[] {
  const errs: string[] = [], req = spec.inputSchema.required ?? [], props = spec.inputSchema.properties ?? {};
  for (const r of req) if (!(r in args) || args[r] === undefined) errs.push(\`missing required arg "\${r}"\`);
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) { errs.push(\`unknown arg "\${k}"\`); continue; }
    if (p.type === 'string' && typeof v !== 'string') errs.push(\`arg "\${k}" must be string\`);
    if (p.type === 'integer' && (typeof v !== 'number' || !Number.isInteger(v))) errs.push(\`arg "\${k}" must be integer\`);
    if (p.type === 'number' && typeof v !== 'number') errs.push(\`arg "\${k}" must be number\`);
    if (p.type === 'boolean' && typeof v !== 'boolean') errs.push(\`arg "\${k}" must be boolean\`);
    if (p.type === 'array' && !Array.isArray(v)) errs.push(\`arg "\${k}" must be array\`);
    if (Array.isArray(p.enum) && !p.enum.includes(v)) errs.push(\`arg "\${k}" not in enum\`);
  }
  return errs;
}
export function execute(inputs: Record<string, unknown>, ctx: HandlerContext) {
  if (inputs['list-tools'] === true) return { ok: true, exitCode: 0, data: { toolCount: Object.keys(BAKED_TOOLS).length, tools: Object.values(BAKED_TOOLS) } };
  const toolName = String(inputs.tool ?? '').trim();
  if (!toolName || !(toolName in BAKED_TOOLS)) ctx.deopt(\`unknown baked tool "\${toolName}" (available: \${Object.keys(BAKED_TOOLS).join(', ')})\`);
  const spec = BAKED_TOOLS[toolName]!;
  let parsedArgs: Record<string, unknown> = {};
  if (typeof inputs.args === 'string' && inputs.args.trim()) {
    let tmp: unknown;
    try { tmp = JSON.parse(inputs.args); } catch { ctx.deopt('args must be a valid JSON object'); }
    if (!tmp || typeof tmp !== 'object' || Array.isArray(tmp)) ctx.deopt('args must be a JSON object');
    parsedArgs = tmp as Record<string, unknown>;
  }
  const validationErrors = validateToolArgs(spec, parsedArgs);
  if (validationErrors.length > 0) return { ok: false, exitCode: 1, data: { tool: toolName, valid: false, validationErrors } };
  return { ok: true, exitCode: 0, data: { tool: toolName, valid: true, mode: ctx.dryRun ? 'dry-run' : 'baked-validated', validatedArgs: parsedArgs, \
jsonRpcRequest: { jsonrpc: '2.0', method: 'tools/call', params: { name: toolName, arguments: parsedArgs } } } };
}
export function selfTest(runWith: (inputs: Record<string, unknown>, cwd?: string, dryRun?: boolean) => { ok: boolean; exitCode: number; payload: \
Record<string, unknown> }) {
  const first = Object.values(BAKED_TOOLS)[0]!, sample: Record<string, unknown> = {};
  for (const r of first.inputSchema.required ?? []) {
    const p = first.inputSchema.properties?.[r];
    sample[r] = Array.isArray(p?.enum) && p.enum.length > 0 ? p.enum[0] : p?.type === 'integer' || p?.type === 'number' ? 1 : p?.type === 'boolean' ? true : \
p?.type === 'array' ? [] : 'sample';
  }
  const happy = runWith({ tool: first.name, args: JSON.stringify(sample) }, undefined, true);
  const happyPathOk = happy.ok && happy.exitCode === 0 && happy.payload.valid === true;
  const badTool = runWith({ tool: '__nonexistent_tool__' }, undefined, true);
  const badArg = runWith({ tool: first.name, args: JSON.stringify({ __unknown_field__: 123 }) }, undefined, true);
  const plantedDefectCaught = !badTool.ok && badTool.exitCode === 75 && !badArg.ok && badArg.exitCode === 1;
  return { ok: happyPathOk && plantedDefectCaught, happyPathOk, plantedDefectCaught, detail: \`happy=\${happyPathOk}, defect=\${plantedDefectCaught}\` };
}
`
  const inputs: InputSchemaMap = {
    tool: { type: 'string', required: false, description: 'Baked tool name to invoke' },
    args: { type: 'string', required: false, description: 'JSON object of typed tool arguments' },
    'list-tools': { type: 'boolean', required: false, default: false, description: 'List baked tools without invoking' },
  }
  const receipt = forgeNew({
    id: opts.id, title: opts.title ?? `Baked MCP CLI (${opts.id})`,
    description: `Zero-schema typed CLI baked from ${tools.length} tool descriptor(s) via siso-forge from-mcp.`,
    inputs, handlerSource, outDir: opts.outDir, triggers: [opts.id.replaceAll('-', ' '), ...tools.slice(0, 4).map((t) => t.name)],
    savedTokensEst: 1600, savedWallMsEst: 4000, force: opts.force, sourceMode: 'from-mcp',
    extraMeta: { bakedToolNames: tools.map((t) => t.name), bakedToolCount: tools.length },
  })
  return { ...receipt, wallMs: Number((performance.now() - t0).toFixed(3)), details: { bakedToolCount: tools.length, bakedTools: tools.map((t) => t.name) } }
}
