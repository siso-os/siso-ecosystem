// The engine: one scan, then every gate over the same facts, then frozen-file filtering and the shrink-only ratchet.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mapBounded, parseJson } from '../contract/contract.api.ts';
import { walk } from '../scan/scan.api.ts';
import { scopeExcludes } from './file-scope.ts';
import { globMatcher, scan } from '../scan/index.ts';
import type { Reader, ScanResult } from '../scan/index.ts';
import { compare, loadBaseline, writeBaseline } from './baseline.ts';
import type { Comparison, WriteResult } from './baseline.ts';
import { loadConfig } from './config.ts';
import type { EngineConfig } from './config.ts';
import { anchorLock } from './gates/anchor-lock.ts';
import { capabilityNotRole } from './gates/capability-not-role.ts';
import { docLinks } from './gates/doc-links.ts';
import { floatMoney } from './gates/float-money.ts';
import { migrationsForward } from './gates/migrations-forward.ts';
import { potetoAudit } from './gates/poteto-audit.ts';
import { retiredClaims } from './gates/retired-claims.ts';
import { secretScan } from './gates/secret-scan.ts';
import { sliceLayout } from './gates/slice-layout.ts';
import { buildSpec, frozenFiles, readClaims } from './prepare.ts';
import type { Finding, Gate, GateContext } from './types.ts';

export const GATE_IDS = ['slice-layout', 'float-money', 'capability-not-role', 'migrations-forward', 'retired-claims',
  'doc-links', 'secret-scan', 'poteto-audit', 'anchor-lock'] as const;

export interface RunOptions {
  readonly only?: readonly string[];
  readonly paths?: ReadonlySet<string>;
  /** Who asks the engine about the files (default: this run, for itself). */ readonly read?: Reader;
  /** Its files, when they are listed already. */ readonly listed?: Promise<readonly string[] | null>;
  /** YYYY-MM-DD; the shell passes today so no gate reads the clock. */
  readonly today: string;
  /** False inside a teeth fixture run. */
  readonly allowTeeth?: boolean;
}

export interface GateTiming {
  readonly gate: string;
  readonly ms: number;
}

export interface RunResult {
  readonly gates: readonly string[];
  readonly findings: readonly Finding[];
  readonly frozenSkipped: number;
  readonly frozenFiles: number;
  readonly metrics: Readonly<Record<string, Readonly<Record<string, number | string | null>>>>;
  readonly scan: ScanResult;
  readonly timings: { readonly scanMs: number; readonly gatesMs: number; readonly totalMs: number;
    readonly perGate: readonly GateTiming[] };
}

function gitTracked(root: string): Promise<Set<string> | null> {
  if (!existsSync(join(root, '.git'))) return Promise.resolve(null);
  return new Promise((done) => {
    const child = spawn('git', ['-C', root, '--no-optional-locks', 'ls-files', '-z'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean)) : null));
  });
}

/**
 * A fixture whose planted bytes must never be committed (a private-key block trips push protection and the open-source
 * check) carries `planted.json`: { "files": { "<path>": ["part", "part", ...] } }. The parts are joined into a temp copy
 * of the fixture, the gate runs there, and the copy is removed. Any other fixture runs in place.
 */
export function materialize(fixtureRoot: string): { readonly root: string; readonly done: () => void } {
  const spec = join(fixtureRoot, 'planted.json');
  if (!existsSync(spec)) return { root: fixtureRoot, done: () => undefined };
  const raw = parseJson(readFileSync(spec, 'utf8'));
  const files = typeof raw === 'object' && raw !== null && 'files' in raw ? (raw).files : null;
  if (typeof files !== 'object' || files === null) throw new Error(`${spec}: want { "files": { "<path>": ["part", ...] } }`);
  const tmp = mkdtempSync(join(tmpdir(), 'siso-planted-'));
  cpSync(fixtureRoot, tmp, { recursive: true });
  rmSync(join(tmp, 'planted.json'));
  for (const [rel, parts] of Object.entries(files)) {
    if (rel.startsWith('/') || rel.split('/').includes('..') || !Array.isArray(parts) || !parts.every((x) => typeof x === 'string')) {
      throw new Error(`${spec}: bad entry ${rel}`);
    }
    mkdirSync(dirname(join(tmp, rel)), { recursive: true });
    writeFileSync(join(tmp, rel), parts.join(''));
  }
  return { root: tmp, done: () => rmSync(tmp, { recursive: true, force: true }) };
}

export async function runGates(rootIn: string, config: EngineConfig, options: RunOptions): Promise<RunResult> {
  const t0 = performance.now();
  const root = resolve(rootIn);
  const only = options.only ? new Set(options.only) : null;
  const claims = !only || only.has('retired-claims') ? readClaims(root, config.claims.file) : [];
  // Like the claims file, the list of real people is read only for the gate that asks.
  const words = !only || only.has('secret-scan') ? config : { ...config, secrets: { ...config.secrets, realCreators: null } };
  const all: Gate[] = [sliceLayout, floatMoney, capabilityNotRole, migrationsForward, retiredClaims(claims),
    docLinks, secretScan, potetoAudit(GATE_IDS), anchorLock];
  const unknown = options.only?.filter((g) => !all.some((x) => x.id === g)) ?? [];
  if (unknown.length) throw new Error(`unknown gate(s): ${unknown.join(', ')} (known: ${GATE_IDS.join(', ')})`);
  const paths = options.paths;
  const local = new Set(['slice-layout', 'float-money', 'capability-not-role', 'retired-claims', 'secret-scan', 'poteto-audit', 'doc-links']);
  const gates = all.filter(g => (!only || only.has(g.id)) && (!paths || local.has(g.id)));
  const trackedP = gates.some((g) => g.id === 'doc-links') && config.docLinks.tracked ? gitTracked(root) : Promise.resolve(null);
  const exclude = paths ? [...config.exclude, ...scopeExcludes(root, paths, config.layout.manifests)] : config.exclude;
  const scanned = await scan(root, { spec: buildSpec(root, words, claims), exclude, ...(options.read ? { read: options.read } : {}),
    ...(options.listed ? { listed: options.listed } : {}) });
  const files = paths ? scanned.files.filter(f => paths.has(f.path)) : scanned.files;
  const needsLinkTargets = paths && gates.some(g => g.id === 'doc-links') && files.some(f => f.links.length > 0);
  const result = paths ? { ...scanned, files, byPath: new Map(files.map(f => [f.path, f])),
    listed: needsLinkTargets ? walk(root, { exclude: config.exclude }) : scanned.listed } : scanned;
  const tracked = await trackedP;
  const t1 = performance.now();
  const ctx: GateContext = {
    root,
    fileLocal: paths !== undefined,
    scan: result,
    config: paths ? { ...config, audit: { ...config.audit, doctrineFiles: [] } } : config,
    tracked,
    today: options.today,
    runFixture: options.allowTeeth === false ? null : async (dir, gate) => {
      const planted = materialize(join(root, dir));
      try {
        const cfgPath = join(planted.root, 'gates.config.json');
        const cfg = loadConfig(existsSync(cfgPath) ? cfgPath : null);
        const sub = await runGates(planted.root, cfg, { only: [gate], today: options.today, allowTeeth: false });
        return sub.findings;
      } finally {
        planted.done();
      }
    },
  };
  const frozen = frozenFiles(root, config);
  const frozenGlob = globMatcher(config.frozen.globs);
  const isFrozen = (p: string): boolean => frozen.has(p) || frozenGlob(p);
  const findings: Finding[] = [];
  const metrics: Record<string, Record<string, number | string | null>> = {};
  const perGate: GateTiming[] = [];
  let frozenSkipped = 0;
  // Start async subprocess-backed gates first so their I/O overlaps with synchronous gates; assemble outputs in original order.
  interface GateSlot {
    readonly id: string;
    readonly findings: readonly Finding[];
    readonly metrics: Record<string, number | string | null>;
    readonly frozenSkipped: number;
    readonly ms: number;
  }
  const launchOrder = gates.map((_, i) => i).toSorted((a, b) => Number(gates[b]?.id === 'poteto-audit') - Number(gates[a]?.id === 'poteto-audit'));
  const slots: Array<GateSlot | undefined> = Array.from({ length: gates.length });
  const errors: Array<{ readonly err: unknown } | undefined> = Array.from({ length: gates.length });
  await mapBounded(launchOrder, GATE_IDS.length, async (i) => {
    const g = gates[i];
    if (!g) return;
    try {
      const s = performance.now();
      const out = await g.run(ctx);
      const localFindings: Finding[] = [];
      let localFrozen = 0;
      for (const f of out.findings) {
        if (paths && !paths.has(f.file)) continue;
        if (f.kind === 'rewrite' && isFrozen(f.file)) localFrozen++;
        else localFindings.push(f);
      }
      slots[i] = { id: g.id, findings: localFindings, metrics: { ...out.metrics }, frozenSkipped: localFrozen, ms: Math.round(performance.now() - s) };
    } catch (err) {
      errors[i] = { err };
    }
  });
  for (const e of errors) if (e) throw e.err;
  for (const slot of slots) {
    if (!slot) continue;
    findings.push(...slot.findings);
    frozenSkipped += slot.frozenSkipped;
    metrics[slot.id] = slot.metrics;
    perGate.push({ gate: slot.id, ms: slot.ms });
  }
  const t2 = performance.now();
  return {
    gates: gates.map((g) => g.id),
    findings,
    frozenSkipped,
    frozenFiles: frozen.size,
    metrics,
    scan: result,
    timings: { scanMs: Math.round(t1 - t0), gatesMs: Math.round(t2 - t1), totalMs: Math.round(t2 - t0), perGate },
  };
}

export interface CheckResult extends RunResult {
  readonly comparison: Comparison;
  readonly write: WriteResult | null;
  readonly exitCode: 0 | 1;
}

export interface CheckOptions extends RunOptions {
  readonly reportPaths?: ReadonlySet<string>;
  readonly baseline?: string;
  readonly writeBaseline?: 'init' | 'shrink';
}

/** Runs the gates, then the ratchet: exit 1 only for an error finding the baseline does not hold. */
export async function check(root: string, config: EngineConfig, options: CheckOptions): Promise<CheckResult> {
  if (options.writeBaseline && options.paths) throw new Error('Baseline writes require a full gate run');
  const run = await runGates(root, config, options);
  const baseline = options.baseline ? loadBaseline(options.baseline) : null;
  const scope = options.paths ?? options.reportPaths;
  const findings = scope ? run.findings.filter(f => scope.has(f.file)) : run.findings;
  const held = scope && baseline ? Object.fromEntries(Object.entries(baseline).map(([gate, entries]) =>
    [gate, Object.fromEntries(Object.entries(entries).filter(([file]) => scope.has(file)))])) : baseline;
  const comparison = compare(findings, held, run.gates);
  const write = options.baseline && options.writeBaseline ? writeBaseline(options.baseline, run.findings, run.gates, options.writeBaseline) : null;
  const failed = write ? !write.written : comparison.regressions.length > 0;
  return { ...run, findings, comparison, write, exitCode: failed ? 1 : 0 };
}
