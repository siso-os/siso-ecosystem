#!/usr/bin/env node
// siso-typecheck: the type check by the fastest compiler here, with what it learned kept (../fast-typecheck.ts).
//   siso-typecheck.ts [-p tsconfig.json] [--compiler go|js] [--memory-mb N] [--parity] [--json]
// --parity runs both compilers from nothing instead. Exit 0 green, 1 type errors or two answers, 2 nothing was checked.
import { parseArgs } from 'node:util';
import { fastTypecheck, verifyParity } from '../index.ts';

async function main(): Promise<number> {
  const { values: v } = parseArgs({ options: {
    project: { type: 'string', short: 'p', default: 'tsconfig.json' }, compiler: { type: 'string' }, 'memory-mb': { type: 'string' },
    parity: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
  } });
  if (v.compiler !== undefined && v.compiler !== 'go' && v.compiler !== 'js') throw new Error('--compiler is go or js');
  const o = v['memory-mb'] === undefined ? {} : { memoryMb: Number(v['memory-mb']) };
  if (v.parity) {
    const p = await verifyParity(v.project, o);
    if (p.state === 'not-measured') throw new Error(p.reason);
    const { onlyGo, onlyJs } = p, exits = `exit ${String(p.go.exit)} and ${String(p.js.exit)}`;
    const rows = [...onlyGo.map((x) => `only Go: ${x}\n`), ...onlyJs.map((x) => `only JavaScript: ${x}\n`)].join('');
    process.stdout.write(v.json ? `${JSON.stringify({ state: p.state, go: p.go.exit, js: p.js.exit, onlyGo, onlyJs })}\n`
      : `${p.state}: ${p.go.compiler.version} and ${p.js.compiler.version}, ${exits}\n${rows}`);
    return p.state === 'same' ? 0 : 1;
  }
  const r = await fastTypecheck(v.project, v.compiler === undefined ? o : { ...o, compiler: v.compiler });
  const { kind, version } = r.compiler, start = r.cache?.start ?? 'cold';
  const { ok, exit, durationMs, memory, diagnostics } = r;
  process.stdout.write(v.json ? `${JSON.stringify({ ok, exit, kind, version, start, durationMs, memory, diagnostics })}\n`
    : `${r.output}${r.ok ? 'PASS' : 'FAIL'} typecheck: TypeScript ${version} (${kind}), ${start}, ${r.durationMs.toFixed(0)} ms\n`);
  return r.ok ? 0 : 1;
}

try { process.exitCode = await main(); } catch (e) {
  process.stderr.write(`siso-typecheck: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}
