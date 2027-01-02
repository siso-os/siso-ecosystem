// The four CLIs as pure functions of (argv, sinks) -> exit code, so tests run them in-process.
//   siso-gq-project     --registry <dir> [--out <dir>] [--check]                 0 ok, 1 conflict, 2 bad input
//   siso-gq-falsify     [all|id...] [--registry d] [--gq-dir d] [--today YYYY-MM-DD] [--json]   0 survives, 1 FALSIFIED, 2 unmeasurable
//   siso-judge-calibrate <pairs.json> [--min-samples N --min-kappa X --min-mcc X --json]       0 accepted, 1 refused, 2 bad input
//   siso-skill-ablate   <results.json> [--json]                                  0 keep prose, 1 delete to minimal / refused, 2 bad input
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runFalsifiers } from './falsify.ts';
import { calibrate, parsePairs } from './judge-calibrate.ts';
import { runProject } from './project.ts';
import { ablate, parseRuns } from './skill-ablate.ts';

export interface Sink { write(s: string): unknown }
export interface Io { out: Sink; err: Sink }
const stdio = (): Io => ({ out: process.stdout, err: process.stderr });

interface Parsed { flags: Map<string, string | true>; rest: string[] }
function parse(argv: readonly string[], valued: readonly string[], bare: readonly string[]): Parsed | string {
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const k = a.slice(2);
    if (bare.includes(k)) flags.set(k, true);
    else if (valued.includes(k)) { const v = argv[++i]; if (v === undefined) return `--${k} needs a value`; flags.set(k, v); }
    else return `unknown argument ${a}`;
  }
  return { flags, rest };
}
const val = (p: Parsed, k: string): string | undefined => { const v = p.flags.get(k); return typeof v === 'string' ? v : undefined; };
const today = (): string => new Date().toISOString().slice(0, 10);

export function mainProject(argv: readonly string[], io: Io = stdio()): number {
  const p = parse(argv, ['registry', 'out', 'root'], ['check']);
  if (typeof p === 'string') { io.err.write(`siso-gq-project: ${p}\n`); return 2; }
  const registry = val(p, 'registry');
  if (!registry) { io.err.write('usage: siso-gq-project --registry <dir> [--out <dir>] [--check]\n'); return 2; }
  const r = runProject({
    registryDir: resolve(registry), outDir: resolve(val(p, 'out') ?? '.out/gq'),
    check: p.flags.has('check'), repoRoot: resolve(val(p, 'root') ?? '.'),
  });
  for (const m of r.messages) (r.code === 0 ? io.out : io.err).write(`${m}\n`);
  for (const w of r.warnings) io.err.write(`warning [${w.kind}] ${w.detail}\n`);
  if (r.code === 1) {
    io.err.write('Fix: give every question its own file named <id>.json with a unique id.\nSee: packages/knowledge/god-questions/src/conflicts.ts\n');
  }
  return r.code;
}

export function mainFalsify(argv: readonly string[], io: Io = stdio()): number {
  const p = parse(argv, ['registry', 'gq-dir', 'today'], ['json']);
  if (typeof p === 'string') { io.err.write(`siso-gq-falsify: ${p}\n`); return 2; }
  const gqDir = resolve(val(p, 'gq-dir') ?? 'GOD-QUESTIONS');
  const { results, code } = runFalsifiers(p.rest, {
    registryDir: resolve(val(p, 'registry') ?? join(gqDir, 'registry')), gqDir, today: val(p, 'today') ?? today(),
  });
  if (p.flags.has('json')) io.out.write(`${JSON.stringify({ schema: 'siso.gq.falsify/1', code, results }, null, 2)}\n`);
  else for (const r of results) io.out.write(`${r.code === 0 ? 'SURVIVES' : r.code === 1 ? 'FALSIFIED' : 'UNMEASURABLE'} ${r.id}: ${r.detail}\n`);
  return code;
}

export function mainCalibrate(argv: readonly string[], io: Io = stdio()): number {
  const p = parse(argv, ['min-samples', 'min-kappa', 'min-mcc'], ['json']);
  if (typeof p === 'string') { io.err.write(`siso-judge-calibrate: ${p}\n`); return 2; }
  const path = p.rest[0];
  if (!path) { io.err.write('usage: siso-judge-calibrate <pairs.json> [--min-samples N] [--min-kappa X] [--min-mcc X] [--json]\n'); return 2; }
  const num = (k: string): number | undefined => { const v = val(p, k); return v === undefined ? undefined : Number(v); };
  try {
    const t = {
      ...(num('min-samples') !== undefined ? { minSamples: num('min-samples') as number } : {}),
      ...(num('min-kappa') !== undefined ? { minKappa: num('min-kappa') as number } : {}),
      ...(num('min-mcc') !== undefined ? { minMcc: num('min-mcc') as number } : {}),
    };
    const c = calibrate(parsePairs(readFileSync(path, 'utf8')), t);
    if (p.flags.has('json')) io.out.write(`${JSON.stringify(c, null, 2)}\n`);
    else {
      const reasons = `${c.reasons.map((r) => `  - ${r}`).join('\n')}${c.reasons.length ? '\n' : ''}`;
      const hdr = `${c.accepted ? 'ACCEPTED' : 'REFUSED'} judge ${c.judgeModel || '(unbound)'}`;
      io.out.write(`${hdr}: n=${c.metrics.n} kappa=${c.metrics.kappa} lower95=${c.metrics.kappaLowerBound} mcc=${c.metrics.mcc}\n${reasons}`);
    }
    return c.accepted ? 0 : 1;
  } catch (e) { io.err.write(`siso-judge-calibrate: ${(e as Error).message}\n`); return 2; }
}

export function mainAblate(argv: readonly string[], io: Io = stdio()): number {
  const p = parse(argv, [], ['json']);
  if (typeof p === 'string') { io.err.write(`siso-skill-ablate: ${p}\n`); return 2; }
  const path = p.rest[0];
  if (!path) { io.err.write('usage: siso-skill-ablate <results.json> [--json]\n'); return 2; }
  try {
    const a = ablate(parseRuns(readFileSync(path, 'utf8')));
    if (p.flags.has('json')) io.out.write(`${JSON.stringify(a, null, 2)}\n`);
    else {
      const reasons = `${a.reasons.map((r) => `  - ${r}`).join('\n')}${a.reasons.length ? '\n' : ''}`;
      const hdr = `${a.accepted ? 'KEEP' : 'REFUSED'} decision=${a.decision} cases=${a.cases}`;
      io.out.write(`${hdr} lift(full)=${a.lift.full} lift(domain)=${a.lift.domain}\n${reasons}`);
    }
    return a.accepted ? 0 : 1;
  } catch (e) { io.err.write(`siso-skill-ablate: ${(e as Error).message}\n`); return 2; }
}
