// Source text of a compiled cantrip and of its negative-control test.
import type { CompiledStep } from './trace-to-cantrip-bridge.ts'

export function emitCantripModule(spell: string, steps: readonly CompiledStep[], params: readonly string[], sha: string): string {
  return `// Auto-compiled $0 T0-cantrip for spell "${spell}" (trace sha256=${sha.slice(0, 16)}). Zero LLM calls.
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
export const META = ${JSON.stringify({ tier: 'T0-cantrip', spell, costUsd: 0, tokens: 0, traceSha256: sha, params })} as const;
const STEPS = ${JSON.stringify(steps)} as const;
const META_RE = /[;&|\`$><\\r\\n]/;
const SEC_RE = /(?:^|\\/)(?:\\.env(?:\\..+)?|\\.credentials|id_rsa|id_ed25519|secrets?(?:\\.[^/]+)?|[^/]+\\.(?:pem|key|p12))$/i;
const SUB_RE = /(?:^|\\/)(?:\\.git\\/config|\\.credentials\\/|etc\\/|private\\/etc\\/)/i;
function assertSafeParam(k: string, v: string): string {
  if (!v || META_RE.test(v) || v.includes('$(') || v.includes('\${')) throw new Error(\`membrane: unsafe param \${k}\`);
  const n = posix.normalize(v.replaceAll('\\\\', '/')).replace(/^\\.\\//, '');
  if (n.startsWith('..') || n.includes('/../') || v.startsWith('~') || v.startsWith('/') || SEC_RE.test(n) || SUB_RE.test(n))
    throw new Error(\`membrane: forbidden path in param \${k}\`);
  return v;
}
export function runCantrip(opts: { cwd: string; params?: Record<string, string> }) {
  const t0 = performance.now(), bound = new Map<string, string>(), env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const p of META.params) bound.set(p, assertSafeParam(p, opts.params?.[p] ?? ''));
  const results: { cmd: string; args: string[]; exitCode: number; wallMs: number; stdout: string; stderr: string }[] = [];
  for (const s of STEPS) {
    const args = s.args.map((a) => (a.startsWith('{{') && a.endsWith('}}') ? bound.get(a.slice(2, -2))! : a));
    const st = performance.now();
    try {
      const stdout = execFileSync(s.cmd, args, { cwd: opts.cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
      results.push({ cmd: s.cmd, args, exitCode: 0, wallMs: +(performance.now() - st).toFixed(3), stdout, stderr: '' });
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      results.push({ cmd: s.cmd, args, exitCode: e.status ?? 1, wallMs: +(performance.now() - st).toFixed(3), stdout: String(e.stdout ?? ''), stderr: \
String(e.stderr ?? '') });
      return { ok: false, exitCode: e.status ?? 1, failedStep: results.length - 1, steps: results, wallMs: +(performance.now() - t0).toFixed(3), tokens: 0, \
costUsd: 0 };
    }
  }
  return { ok: true, exitCode: 0, failedStep: null, steps: results, wallMs: +(performance.now() - t0).toFixed(3), tokens: 0, costUsd: 0 };
}
`
}

export function emitNegControlTest(spell: string, importPath: string, params: readonly string[], sample: Record<string, string>): string {
  const p0 = params[0] ?? 'p0'
  return `// Companion planted-defect & membrane negative-control test for "${spell}" T0-cantrip.
import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { META, runCantrip } from ${JSON.stringify(importPath)};
test('negative control: planted defect causes cantrip to bite (ok=false)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cantrip-neg-'));
  try {
    const bad = { ...${JSON.stringify(sample)} };
    if (META.params.length > 0) { bad[${JSON.stringify(p0
    )}] = 'planted_defect.mjs'; writeFileSync(join(dir, 'planted_defect.mjs'), 'export function broken( {\\n'); }
    const r = runCantrip({ cwd: dir, params: bad });
    assert.equal(r.ok, false, 'cantrip must fail on planted defect'); assert.notEqual(r.exitCode, 0); assert.equal(r.tokens, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('negative control: membrane refuses shell injection and secret paths', () => {
  if (META.params.length === 0) return;
  assert.throws(() => runCantrip({ cwd: process.cwd(), params: { ...${JSON.stringify(sample)}, [${JSON.stringify(p0)}]: 'a.mjs; id' } }), /membrane/);
  assert.throws(() => runCantrip({ cwd: process.cwd(), params: { ...${JSON.stringify(sample)}, [${JSON.stringify(p0)}]: '.env' } }), /membrane/);
});
`
}
