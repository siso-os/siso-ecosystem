// src/forge/emitters.ts — Code emitters for siso-forge T0-cantrip bundles (template, handler, and unit test suite).
import { CAST_ABI_SCHEMA, checkUnsafeToken, DEFAULT_SAFE_BINS, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, SHELL_META_RE, type InputSchemaMap } from './forge-abi.ts'
import { emitEnvelopeRuntime } from './runtime-prelude.ts'
import { isRecord, isStringArray, parseJson } from '../parse-json.ts'

export interface CompiledStep { readonly cmd: string; readonly args: readonly string[]; readonly params: readonly string[] }
const SLOT_GLOBAL_RE = /\{\{([a-zA-Z0-9_-]+)\}\}/g

export function splitSafeCommand(cmd: string): { argv: string[] } | { reject: string } {
  if (SHELL_META_RE.test(cmd) || cmd.includes('$(') || cmd.includes('${')) return { reject: `unsafe shell metacharacter in command: ${cmd.slice(0, 64)}` }
  const tokens: string[] = []
  let cur = '', quote: '"' | "'" | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] ?? ''
    if (quote) { if (ch === quote) quote = null; else cur += ch }
    else if (ch === '"' || ch === "'") quote = ch
    else if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = '' } }
    else cur += ch
  }
  if (quote) return { reject: 'unterminated quote in command template' }
  if (cur) tokens.push(cur)
  return tokens.length > 0 ? { argv: tokens } : { reject: 'empty command template' }
}

export function parseCmdTemplate(template: string, inputs: InputSchemaMap, allowedBins: ReadonlySet<string> = DEFAULT_SAFE_BINS): { steps: CompiledStep[];
  binaries: string[] } | { reject: string } {
  const trimmed = template.trim()
  let rawSteps: { cmd: string; args: string[] }[] = []
  if (trimmed.startsWith('[')) {
    let arr: unknown
    try { arr = parseJson(trimmed) } catch (e) { return { reject: `invalid JSON cmd-template array: ${(e as Error).message}` } }
    if (!Array.isArray(arr) || arr.length === 0) return { reject: 'cmd-template array must be non-empty' }
    for (const item of arr) {
      if (typeof item === 'string') {
        const p = splitSafeCommand(item); if ('reject' in p) return p
        rawSteps.push({ cmd: p.argv[0] ?? '', args: p.argv.slice(1) })
      } else if (isRecord(item) && typeof item['cmd'] === 'string' && Array.isArray(item['args'])) {
        const args = item['args']
        if (!isStringArray(args)) return { reject: 'step args must be string[]' }
        rawSteps.push({ cmd: item['cmd'], args })
      } else return { reject: 'cmd-template array entries must be command strings or {cmd, args} objects' }
    }
  } else {
    const p = splitSafeCommand(trimmed); if ('reject' in p) return p
    rawSteps = [{ cmd: p.argv[0] ?? '', args: p.argv.slice(1) }]
  }
  const steps: CompiledStep[] = [], binaries = new Set<string>()
  for (const s of rawSteps) {
    if (!allowedBins.has(s.cmd)) return { reject: `disallowed executable "${s.cmd}"` }
    binaries.add(s.cmd)
    const usedParams = new Set<string>()
    for (const arg of s.args) {
      const stripped = arg.replace(SLOT_GLOBAL_RE, (_m, name: string) => {
        if (!(name in inputs)) throw new Error(`template references undeclared input "{{${name}}}"`)
        usedParams.add(name); return 'PLACEHOLDER'
      })
      const bad = checkUnsafeToken(stripped, { allowAbsolute: false })
      if (bad) return { reject: `unsafe static argument "${arg}": ${bad}` }
    }
    steps.push({ cmd: s.cmd, args: s.args, params: [...usedParams] })
  }
  return { steps, binaries: [...binaries] }
}

export function emitTemplateRunTs(opts: {
  id: string; title: string; description: string; inputs: InputSchemaMap; steps: readonly CompiledStep[]
  sampleInputs: Record<string, unknown>; savedTokensEst: number; savedWallMsEst: number; traceSha256?: string | undefined
}): string {
  const prelude = emitEnvelopeRuntime(opts), firstParam = Object.keys(opts.inputs)[0] ?? null
  return `#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix as __posix } from 'node:path';
${prelude}
const STEPS = ${JSON.stringify(opts.steps)} as const;
const SAMPLE_INPUTS: Record<string, unknown> = ${JSON.stringify(opts.sampleInputs)};
const FIRST_PARAM: string | null = ${JSON.stringify(firstParam)};
export function runSteps(inputs: Record<string, unknown>, cwd = process.cwd(), dryRun = false) {
  const t0 = performance.now();
  const resolved = STEPS.map((s) => ({ cmd: s.cmd, args: s.args.map((a) => a.replace(/\\{\\{([a-zA-Z0-9_-]+)\\}\\}/g, (_m, k: string) => String(inputs[k] ?? \
''))) }));
  if (dryRun) return { schema: '${CAST_ABI_SCHEMA}' as const, ok: true, dryRun: true, exitCode: 0, scriptId: META.id, plannedSteps: resolved, inputs, \
wallMs: +(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
  const env = __scrubbedEnv(), results: { cmd: string; args: string[]; exitCode: number; wallMs: number; stdout: string; stderr: string }[] = [];
  for (const s of resolved) {
    const st = performance.now();
    try {
      const stdout = execFileSync(s.cmd, s.args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
      results.push({ cmd: s.cmd, args: s.args, exitCode: 0, wallMs: +(performance.now() - st).toFixed(3), stdout, stderr: '' });
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
      const code = typeof e.status === 'number' && e.status !== 0 ? e.status : EXIT_FAIL;
      results.push({ cmd: s.cmd, args: s.args, exitCode: code, wallMs: +(performance.now() - st).toFixed(3), stdout: String(e.stdout ?? ''), stderr: \
String(e.stderr ?? e.message ?? '') });
      return { schema: '${CAST_ABI_SCHEMA}' as const, ok: false, exitCode: code, scriptId: META.id, failedStep: results.length - 1, steps: results, wallMs: \
+(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
    }
  }
  return { schema: '${CAST_ABI_SCHEMA}' as const, ok: true, exitCode: 0, scriptId: META.id, failedStep: null, steps: results, wallMs: +(performance.now() - \
t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
}
export function runSelfTest() {
  const t0 = performance.now(), ood = __parseAndValidateArgs(['--__ood_unknown_flag__', '1'], t0);
  const oodDeoptExit75 = ood.mode === 'deopt' && ood.packet.exitCode === EXIT_DEOPT && ood.packet.schema === '${DEOPT_PACKET_SCHEMA}';
  if (!oodDeoptExit75) return { ok: false, exitCode: EXIT_FAIL, scriptId: META.id, oodDeoptExit75: false, plantedDefectCaught: false, membraneOk: false, \
reason: 'OOD probe failed', wallMs: +(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
  let membraneOk = true;
  if (FIRST_PARAM) {
    const spec = (META.inputs as Record<string, { type: string }>)[FIRST_PARAM];
    if (spec && (spec.type === 'string' || spec.type === 'path')) {
      const inj = __parseAndValidateArgs([\`--\${FIRST_PARAM}\`, 'bad.mjs; id'], t0), sec = __parseAndValidateArgs([\`--\${FIRST_PARAM}\`, '.env'], t0);
      membraneOk = inj.mode === 'deopt' && inj.packet.exitCode === EXIT_DEOPT && sec.mode === 'deopt' && sec.packet.exitCode === EXIT_DEOPT;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'siso-forge-selftest-'));
  let plantedDefectCaught = false, dryRunOk = false;
  try {
    const defectInputs: Record<string, unknown> = { ...SAMPLE_INPUTS };
    if (FIRST_PARAM) { const spec = (META.inputs as Record<string, { type: string }>)[FIRST_PARAM]; if (spec && (spec.type === 'path' || spec.type === \
'string')) { defectInputs[FIRST_PARAM] = 'planted_defect.mjs'; writeFileSync(join(dir, 'planted_defect.mjs'), 'export function broken( {\\n', 'utf8'); } }
    dryRunOk = runSteps(defectInputs, dir, true).ok === true;
    const r = runSteps(defectInputs, dir, false); plantedDefectCaught = r.ok === false && r.exitCode !== 0;
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const ok = oodDeoptExit75 && membraneOk && dryRunOk && plantedDefectCaught;
  return { ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, scriptId: META.id, oodDeoptExit75, membraneOk, dryRunOk, plantedDefectCaught, ...(ok ? {} : { reason: \
'planted defect not caught' }), wallMs: +(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
}
export function main(argv: readonly string[]): number {
  const t0 = performance.now(), parsed = __parseAndValidateArgs(argv, t0);
  if (parsed.mode === 'schema') { process.stdout.write(\`\${JSON.stringify(META)}\\n\`); return EXIT_OK; }
  if (parsed.mode === 'self-test') { const rep = runSelfTest(); process.stdout.write(\`\${JSON.stringify(rep)}\\n\`); return rep.exitCode; }
  if (parsed.mode === 'deopt') { console.error(\`[\${META.id}] deopt (exit 75): \${parsed.packet.deoptReason}\`); \
process.stdout.write(\`\${JSON.stringify(parsed.packet)}\\n\`); return EXIT_DEOPT; }
  const res = runSteps(parsed.inputs, process.cwd(), parsed.dryRun); process.stdout.write(\`\${JSON.stringify(res)}\\n\`); return res.exitCode;
}
if (import.meta.main) process.exit(main(process.argv.slice(2)));
`
}

export function emitHandlerRunTs(opts: {
  id: string; title: string; description: string; inputs: InputSchemaMap; handlerSource: string
  savedTokensEst: number; savedWallMsEst: number; extraMeta?: Record<string, unknown> | undefined
}): string {
  const prelude = emitEnvelopeRuntime(opts), importLines: string[] = [], bodyLines: string[] = []
  for (const line of opts.handlerSource.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*import\s+/.test(line)) importLines.push(line); else bodyLines.push(line)
  }
  const firstParam = Object.keys(opts.inputs)[0] ?? null
  return `#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
import { posix as __posix } from 'node:path';
${importLines.join('\n')}
${prelude}
const FIRST_PARAM: string | null = ${JSON.stringify(firstParam)};
${bodyLines.join('\n')}
function __invokeHandler(inputs: Record<string, unknown>, cwd = process.cwd(), dryRun = false) {
  const t0 = performance.now(), env = __scrubbedEnv();
  const deopt = (reason: string, tier: 'T1-ritual' | 'T2-high' = 'T1-ritual'): never => { throw new DeoptError(reason, tier); };
  try {
    const out = execute(inputs, { cwd, env, dryRun, deopt });
    const exitCode = out.exitCode ?? (out.ok ? EXIT_OK : EXIT_FAIL);
    return { schema: '${CAST_ABI_SCHEMA}' as const, ok: out.ok, exitCode, scriptId: META.id, ...(dryRun ? { dryRun: true } : {}), ...out.data, wallMs: \
+(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
  } catch (err: unknown) {
    if (err instanceof DeoptError) return __makeDeoptPacket(err.message, inputs, t0, err.escalationTier);
    return { schema: '${CAST_ABI_SCHEMA}' as const, ok: false, exitCode: EXIT_FAIL, scriptId: META.id, error: err instanceof Error ? err.message : \
String(err), wallMs: +(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
  }
}
export function runSelfTest() {
  const t0 = performance.now(), ood = __parseAndValidateArgs(['--__ood_unknown_flag__', '1'], t0);
  const oodDeoptExit75 = ood.mode === 'deopt' && ood.packet.exitCode === EXIT_DEOPT && ood.packet.schema === '${DEOPT_PACKET_SCHEMA}';
  let membraneOk = true;
  if (FIRST_PARAM) {
    const spec = (META.inputs as Record<string, { type: string }>)[FIRST_PARAM];
    if (spec && (spec.type === 'string' || spec.type === 'path')) {
      const inj = __parseAndValidateArgs([\`--\${FIRST_PARAM}\`, 'x; id'], t0), sec = __parseAndValidateArgs([\`--\${FIRST_PARAM}\`, '.env'], t0);
      membraneOk = inj.mode === 'deopt' && inj.packet.exitCode === EXIT_DEOPT && sec.mode === 'deopt' && sec.packet.exitCode === EXIT_DEOPT;
    }
  }
  const h = selfTest((inp, cwd, dryRun) => { const res = __invokeHandler(inp, cwd, dryRun); return { ok: Boolean(res.ok), exitCode: Number(res.exitCode), \
payload: res as Record<string, unknown> }; });
  const ok = oodDeoptExit75 && membraneOk && h.ok && h.happyPathOk && h.plantedDefectCaught;
  return { ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, scriptId: META.id, oodDeoptExit75, membraneOk, happyPathOk: h.happyPathOk, plantedDefectCaught: \
h.plantedDefectCaught, ...(h.detail ? { detail: h.detail } : {}), ...(ok ? {} : { reason: h.detail ?? 'handler selfTest failed' }), wallMs: \
+(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const };
}
export function main(argv: readonly string[]): number {
  const t0 = performance.now(), parsed = __parseAndValidateArgs(argv, t0);
  if (parsed.mode === 'schema') { process.stdout.write(\`\${JSON.stringify(META)}\\n\`); return EXIT_OK; }
  if (parsed.mode === 'self-test') { const rep = runSelfTest(); process.stdout.write(\`\${JSON.stringify(rep)}\\n\`); return rep.exitCode; }
  if (parsed.mode === 'deopt') { console.error(\`[\${META.id}] deopt (exit 75): \${parsed.packet.deoptReason}\`); \
process.stdout.write(\`\${JSON.stringify(parsed.packet)}\\n\`); return EXIT_DEOPT; }
  const res = __invokeHandler(parsed.inputs, process.cwd(), parsed.dryRun);
  if ('deopt' in res && res.deopt) console.error(\`[\${META.id}] deopt (exit 75): \${res.deoptReason}\`);
  process.stdout.write(\`\${JSON.stringify(res)}\\n\`); return res.exitCode;
}
if (import.meta.main) process.exit(main(process.argv.slice(2)));
`
}

export function emitBundleTestTs(id: string, inputs: InputSchemaMap): string {
  const firstParam = Object.keys(inputs)[0] ?? null
  const firstSpec = firstParam ? inputs[firstParam] : null
  const testMembrane = Boolean(firstParam && firstSpec && (firstSpec.type === 'string' || firstSpec.type === 'path'))
  return `import test from 'node:test'; import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { dirname, join } from 'node:path';
const HERE = dirname(fileURLToPath(import.meta.url)), RUN_TS = join(HERE, 'run.ts');
function runCli(args: string[]) {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', RUN_TS, ...args], { cwd: HERE, env, encoding: 'utf8', stdio: ['ignore', \
'pipe', 'pipe'], timeout: 30_000 });
  return { status: res.status ?? 1, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}
test('${id}: --schema emits valid ${CAST_ABI_SCHEMA}', () => {
  const r = runCli(['--schema']); assert.equal(r.status, 0, r.stderr);
  const obj = JSON.parse(r.stdout); assert.equal(obj.abi, '${CAST_ABI_SCHEMA}'); assert.equal(obj.id, ${JSON.stringify(id)}); assert.equal(obj.tokens, 0);
});
test('${id}: --self-test proves happy path + planted defect', () => {
  const r = runCli(['--self-test']); assert.equal(r.status, 0, r.stdout + r.stderr);
  const obj = JSON.parse(r.stdout); assert.equal(obj.ok, true); assert.equal(obj.plantedDefectCaught, true); assert.equal(obj.oodDeoptExit75, true);
});
test('${id}: OOD input exits 75 with ${DEOPT_PACKET_SCHEMA}', () => {
  const r = runCli(['--__ood_unexpected_flag__', 'boom']); assert.equal(r.status, ${EXIT_DEOPT});
  const pkt = JSON.parse(r.stdout); assert.equal(pkt.schema, '${DEOPT_PACKET_SCHEMA}'); \
assert.equal(pkt.exitCode, ${EXIT_DEOPT}); assert.equal(pkt.deopt, true);
});
${testMembrane ? `test('${id}: membrane rejects injection and secret path', () => {
  assert.equal(runCli([${JSON.stringify(`--${firstParam}`)}, 'foo; id']).status, ${EXIT_DEOPT});
  assert.equal(runCli([${JSON.stringify(`--${firstParam}`)}, '.env']).status, ${EXIT_DEOPT});
});\n` : ''}`
}
