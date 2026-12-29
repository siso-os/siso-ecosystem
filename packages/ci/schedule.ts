// Dual-budget (CPU cores + cgroup-v2 RAM MEM_HEAVY) LPT job scheduler with exclusive & deferred tails (S2-07).
// Tracks independent CPU-core (`maxCores`), memory-heavy concurrency (`maxMemHeavy`), and total job (`maxJobs`)
// budgets. Fractional core slots keep all usable cores saturated (e.g. 6 cores = 6 credits, not 4); RAM-rich
// 2-core quotas cap 4-core heavy tests to 2 credits so static checks overlap without dead tails; `exclusive`
// checks run strictly alone; `deferred` non-gating checks wait until all gating checks finish.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { tokenizeCommand } from './fast-gate.ts';

/** Standard core credit size of one nominal heavy slot. */
export const CORES_PER_SLOT = 4;

const GIB = 2 ** 30;
const LOW_MEM_CEILING = 7.5 * GIB;
const MID_MEM_CEILING = 16.5 * GIB;
const DEFAULT_RUN_TIMEOUT_MS = 300_000;

/** Default CPU-core weights for common static and test CI check ids. */
export const DEFAULT_CHECK_CORES: Readonly<Record<string, number>> = Object.freeze({
  'affected-tests': 4,
  tests: 4,
  'unit-tests': 4,
  'integration-tests': 4,
  'gold-suites': 4,
  crater: 4,
  'oxlint-typeaware': 4,
  'old-bugs-all': 4,
  mutants: 3,
  typecheck: 2,
  gates: 2,
  'old-bugs': 2,
  knip: 1,
  oxlint: 1,
  'ast-grep': 1,
  doctor: 1,
  locks: 1,
});

/** Default checks that retain large whole-repo graphs or database clusters in RAM. */
export const DEFAULT_MEM_HEAVY: ReadonlySet<string> = new Set([
  'typecheck',
  'oxlint-typeaware',
  'knip',
  'gates',
  'affected-tests',
  'tests',
  'unit-tests',
  'integration-tests',
  'gold-suites',
  'crater',
]);

/** Effective host/container CPU and RAM resources. */
export interface HostResources {
  readonly cpus: number;
  readonly memBytes: number;
  readonly memCurrentBytes?: number;
  readonly memHeadroomBytes?: number;
}

/** Injectable probe dependencies for deterministic host/cgroup resource detection. */
export interface HostProbeDeps {
  readonly readFile?: (path: string) => string | null;
  readonly availableParallelism?: () => number;
  readonly totalmem?: () => number;
}

/** Scheduling class for a job: `light` (0 cores), `heavy` (weighted cores), or `exclusive` (runs strictly alone). */
export type JobKind = 'light' | 'heavy' | 'exclusive';

/** Live scheduler utilization snapshot emitted on job start. */
export interface ScheduleSnapshot {
  readonly running: number;
  readonly heldCores: number;
  readonly maxCores: number;
  readonly memInFlight: number;
  readonly maxMemHeavy: number;
  readonly exclusive: boolean;
}

/** Options controlling dual-budget LPT dispatch and concurrency bounds. */
export interface DualBudgetOptions<T> {
  readonly maxJobs?: number;
  readonly maxCores?: number;
  readonly maxMemHeavy?: number;
  readonly host?: HostResources;
  readonly kind?: (item: T) => JobKind | boolean;
  readonly cores?: (item: T) => number;
  readonly memHeavy?: (item: T) => boolean;
  readonly weight?: (item: T) => number;
  readonly deferred?: (item: T) => boolean;
  readonly onStart?: (item: T, snapshot: ScheduleSnapshot) => void;
}

/** Planned dispatch entry produced by `planSchedule`. */
export interface PlannedJob {
  readonly index: number;
  readonly id: string;
  readonly kind: JobKind;
  readonly cores: number;
  readonly memHeavy: boolean;
  readonly deferred: boolean;
  readonly weight: number;
}

/** Dry-run schedule summary produced by `planSchedule`. */
export interface SchedulePlan {
  readonly schema: 'siso.ci-schedule/1';
  readonly host: HostResources;
  readonly maxJobs: number;
  readonly maxCores: number;
  readonly maxMemHeavy: number | null;
  readonly order: readonly PlannedJob[];
}

/** Parse Linux cgroup v2 `cpu.max` ("200000 100000" -> 2, "150000 100000" -> 2, "max 100000" -> null). */
export function cgroupCpus(text: string): number | null {
  const [quota = '', period = '100000'] = text.trim().split(/\s+/);
  const q = Number(quota);
  const p = Number(period);
  if (quota === 'max' || !Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0) return null;
  return Math.max(1, Math.ceil(q / p));
}

/** Parse Linux cgroup v2 `memory.max` ("max" -> null, positive integer bytes -> number). */
export function cgroupBytes(text: string): number | null {
  const trimmed = text.trim();
  const n = Number(trimmed);
  if (trimmed === 'max' || !Number.isFinite(n) || n <= 0) return null;
  return n;
}

/** Parse Linux cgroup v2 `memory.current` (non-negative finite bytes -> number). */
export function cgroupCurrentBytes(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function readFileOrNull(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function cgroupHierarchy(readFile: (path: string) => string | null): string[] | null {
  const proc = readFile('/proc/self/cgroup');
  const rel = /^0::(\/.*)$/m.exec(proc ?? '')?.[1] ?? '';
  if (rel === '') return null;
  return rel.split('/').filter((seg) => seg !== '');
}

function readCgroupCpuLimit(parts: readonly string[], readFile: (path: string) => string | null): number | null {
  let best: number | null = null;
  for (let depth = parts.length; depth >= 0; depth--) {
    const text = readFile(['/sys/fs/cgroup', ...parts.slice(0, depth), 'cpu.max'].join('/'));
    const v = text === null ? null : cgroupCpus(text);
    if (v !== null) best = best === null ? v : Math.min(best, v);
  }
  return best;
}

function readCgroupMemory(
  parts: readonly string[],
  readFile: (path: string) => string | null,
): { readonly limitBytes: number | null; readonly currentBytes: number | null } {
  let bestLimit: number | null = null;
  let bestCurrent: number | null = null;
  let leafCurrent: number | null = null;
  for (let depth = parts.length; depth >= 0; depth--) {
    const dir = ['/sys/fs/cgroup', ...parts.slice(0, depth)].join('/');
    const curText = readFile(`${dir}/memory.current`);
    const cur = curText === null ? null : cgroupCurrentBytes(curText);
    if (leafCurrent === null && cur !== null) leafCurrent = cur;
    const maxText = readFile(`${dir}/memory.max`);
    const lim = maxText === null ? null : cgroupBytes(maxText);
    if (lim !== null && (bestLimit === null || lim < bestLimit)) {
      bestLimit = lim;
      bestCurrent = cur;
    }
  }
  return { limitBytes: bestLimit, currentBytes: bestLimit !== null ? bestCurrent : leafCurrent };
}

const minOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

/** The folders of one cgroup v1 controller, leaf first. A container mounts its own group at the root, so the root counts too. */
function v1Dirs(controller: string, readFile: (path: string) => string | null): string[] {
  for (const line of (readFile('/proc/self/cgroup') ?? '').split('\n')) {
    const [, names = '', path = ''] = /^\d+:([^:]+):(\/.*)$/.exec(line) ?? [];
    if (!names.split(',').includes(controller)) continue;
    const parts = path.split('/').filter((seg) => seg !== '');
    return parts.map((_, i) => ['/sys/fs/cgroup', controller, ...parts.slice(0, parts.length - i)].join('/')).concat(`/sys/fs/cgroup/${controller}`);
  }
  return [];
}

/** CPU and RAM limits of cgroup v1 (`cpu.cfs_quota_us`, `memory.limit_in_bytes`). A quota of -1 is no limit. */
function readCgroupV1(readFile: (path: string) => string | null) {
  let cpus: number | null = null, limitBytes: number | null = null, currentBytes: number | null = null;
  for (const dir of v1Dirs('cpu', readFile)) {
    const quota = readFile(`${dir}/cpu.cfs_quota_us`), period = readFile(`${dir}/cpu.cfs_period_us`);
    if (quota !== null && period !== null) cpus = minOf(cpus, cgroupCpus(`${quota.trim()} ${period.trim()}`));
  }
  for (const dir of v1Dirs('memory', readFile)) {
    const limit = cgroupBytes(readFile(`${dir}/memory.limit_in_bytes`) ?? 'max');
    if (limit === null || (limitBytes !== null && limit >= limitBytes)) continue;
    limitBytes = limit;
    currentBytes = cgroupCurrentBytes(readFile(`${dir}/memory.usage_in_bytes`) ?? '');
  }
  return { cpus, limitBytes, currentBytes };
}

/** Detect effective CPU cores and RAM ceiling/headroom from OS + Linux cgroup v2 (`cpu.max`, `memory.max`, `memory.current`) or v1. */
export function detectHostResources(deps: HostProbeDeps = {}): HostResources {
  const readFile = deps.readFile ?? readFileOrNull;
  const osCpus = Math.max(1, (deps.availableParallelism ?? availableParallelism)());
  const osMem = Math.max(1, (deps.totalmem ?? totalmem)());
  const parts = cgroupHierarchy(readFile), v1 = readCgroupV1(readFile);
  const cgCpu = minOf(parts === null ? null : readCgroupCpuLimit(parts, readFile), v1.cpus);
  const v2 = parts === null ? { limitBytes: null, currentBytes: null } : readCgroupMemory(parts, readFile);
  // v1 writes "no limit" as a number near 2^63, which the machine's own memory always undercuts.
  const v1Mem = v1.limitBytes !== null && v1.limitBytes < osMem ? v1 : { limitBytes: null, currentBytes: null };
  const cgMem = v2.limitBytes === null && v1Mem.limitBytes !== null ? v1Mem : v2;
  const cpus = Math.min(osCpus, cgCpu ?? osCpus);
  const memBytes = Math.min(osMem, cgMem.limitBytes ?? osMem);
  if (cgMem.limitBytes !== null && cgMem.currentBytes !== null) {
    const memHeadroomBytes = Math.max(0, memBytes - cgMem.currentBytes);
    return { cpus, memBytes, memCurrentBytes: cgMem.currentBytes, memHeadroomBytes };
  }
  if (cgMem.currentBytes !== null) return { cpus, memBytes, memCurrentBytes: cgMem.currentBytes };
  return { cpus, memBytes };
}

/** Max concurrent MEM_HEAVY jobs: 1 at <= 7.5 GiB, 2 at <= 16.5 GiB, unbounded above (RAM-rich 2-core slots stay unbounded). */
export function maxMemHeavyFor(host: HostResources): number {
  const effective = host.memHeadroomBytes !== undefined
    ? Math.min(host.memBytes, host.memHeadroomBytes)
    : host.memCurrentBytes !== undefined
      ? Math.min(host.memBytes, Math.max(0, host.memBytes - host.memCurrentBytes))
      : host.memBytes;
  if (effective <= LOW_MEM_CEILING) return 1;
  if (effective <= MID_MEM_CEILING) return 2;
  return Number.POSITIVE_INFINITY;
}

/** Default concurrent job ceiling: 8 when memory is unconstrained and cpus >= 8, else 4. */
export const defaultMaxJobs = (host: HostResources): number =>
  (maxMemHeavyFor(host) === Number.POSITIVE_INFINITY && host.cpus >= 8 ? 8 : 4);

/** Fractional heavy slots keep all usable cores active (6 cores = 1.5 slots = 6 core credits, not 4). */
export const defaultHeavySlots = (cpus: number): number =>
  Math.max(CORES_PER_SLOT, Math.max(1, cpus)) / CORES_PER_SLOT;

/** Default CPU-core budget matching fractional heavy slots (`Math.max(4, cpus)`). */
export const defaultMaxCores = (cpus: number): number =>
  Math.max(CORES_PER_SLOT, Math.max(1, cpus));

function normalizeKind(raw: JobKind | boolean): JobKind {
  if (raw === false) return 'light';
  if (raw === true) return 'heavy';
  return raw;
}

function itemId(item: unknown, fallbackIndex: number): string {
  if (typeof item === 'object' && item !== null && 'id' in item) {
    const id: unknown = Reflect.get(item, 'id');
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return `job-${String(fallbackIndex)}`;
}

function itemExplicitCores(item: unknown): number | null {
  if (typeof item === 'object' && item !== null && 'cores' in item) {
    const c: unknown = Reflect.get(item, 'cores');
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return c;
  }
  return null;
}

function itemIsMemHeavy<T>(item: T, custom?: (item: T) => boolean): boolean {
  if (custom !== undefined) return custom(item);
  if (typeof item === 'object' && item !== null) {
    if ('memHeavy' in item) {
      const m: unknown = Reflect.get(item, 'memHeavy');
      if (typeof m === 'boolean') return m;
    }
    if ('id' in item) {
      const id: unknown = Reflect.get(item, 'id');
      if (typeof id === 'string') return DEFAULT_MEM_HEAVY.has(id);
    }
  }
  return false;
}

/** Core credits held by one job, clamped to `[0, maxCores]`. */
export function coresForJob<T>(
  item: T,
  kind: JobKind,
  maxCores: number,
  customCores?: (item: T) => number,
): number {
  if (kind === 'light') return 0;
  if (kind === 'exclusive') return maxCores;
  if (customCores !== undefined) return Math.min(Math.max(0, customCores(item)), maxCores);
  const explicit = itemExplicitCores(item);
  if (explicit !== null) return Math.min(explicit, maxCores);
  const id = typeof item === 'object' && item !== null && 'id' in item ? Reflect.get(item, 'id') : null;
  const fallback = typeof id === 'string' && DEFAULT_CHECK_CORES[id] !== undefined
    ? DEFAULT_CHECK_CORES[id]
    : CORES_PER_SLOT;
  return Math.min(Math.max(0, fallback), maxCores);
}

/** Compute deterministic LPT dispatch indices: heavy/exclusive jobs ordered longest-first, deferred jobs strictly last. */
export function dispatchOrder<T>(
  items: readonly T[],
  opts: Pick<DualBudgetOptions<T>, 'kind' | 'weight' | 'deferred'> = {},
): number[] {
  const kindOf = (item: T): JobKind => normalizeKind(opts.kind ? opts.kind(item) : true);
  const isDeferred = (item: T): boolean => opts.deferred?.(item) === true;
  const all = items.map((_, i) => i);
  const gating = all.filter((i) => !isDeferred(items[i] as T));
  const tail = all.filter((i) => isDeferred(items[i] as T));
  const sortHeavyLpt = (indices: number[]): number[] => {
    const out = [...indices];
    if (opts.weight === undefined) return out;
    const weight = opts.weight;
    const heavyPositions = out.map((idx, pos) => (kindOf(items[idx] as T) === 'light' ? -1 : pos)).filter((p) => p >= 0);
    const ordered = heavyPositions
      .map((pos) => out[pos] as number)
      .toSorted((a, b) => weight(items[b] as T) - weight(items[a] as T) || a - b);
    for (let j = 0; j < heavyPositions.length; j++) out[heavyPositions[j] as number] = ordered[j] as number;
    return out;
  };
  return [...sortHeavyLpt(gating), ...sortHeavyLpt(tail)];
}

function effectiveCoreCharge<T>(
  item: T,
  kind: JobKind,
  budget: number,
  smallRamRich: boolean,
  hostCpus: number,
  customCores?: (item: T) => number,
): number {
  const raw = coresForJob(item, kind, budget, customCores);
  if (smallRamRich && kind === 'heavy' && raw >= budget) {
    return Math.min(raw, Math.max(1, Math.min(hostCpus, budget - 1)));
  }
  return raw;
}

/** Run `items` under independent CPU-core, MEM_HEAVY RAM, and max-job budgets; returns results in exact input order. */
export function runDualBudget<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  opts: DualBudgetOptions<T> = {},
): Promise<R[]> {
  if (items.length === 0) return Promise.resolve([]);
  const host = opts.host ?? detectHostResources();
  const maxJobs = Math.max(1, Math.floor(opts.maxJobs ?? defaultMaxJobs(host)));
  const maxCores = Math.max(1, opts.maxCores ?? defaultMaxCores(host.cpus));
  const memCap = Math.max(1, opts.maxMemHeavy ?? maxMemHeavyFor(host));
  const kindOf = (item: T): JobKind => normalizeKind(opts.kind ? opts.kind(item) : true);
  const seq = dispatchOrder(items, opts);
  const deferredFlags = items.map((item) => opts.deferred?.(item) === true);
  let gatingLeft = deferredFlags.filter((d) => !d).length;
  const started = items.map(() => false);
  // On a RAM-rich 2-core slot, a 4-core heavy check cannot occupy all 4 credits; cap it to host.cpus
  // so lightweight static checks overlap beside it instead of idling in a dead tail.
  const smallRamRich = host.cpus <= 2 && memCap > 1 && maxCores === CORES_PER_SLOT;

  const results = Array.from<R>({ length: items.length });
  let running = 0;
  let heldCores = 0;
  let memInFlight = 0;
  let exclusiveRunning = false;
  let done = 0;
  let failed = false;

  return new Promise((resolveDone, rejectDone) => {
    const dispatch = (): void => {
      if (failed) return;
      if (done === items.length) {
        resolveDone(results);
        return;
      }
      if (exclusiveRunning) return;
      for (const i of seq) {
        if (running >= maxJobs || exclusiveRunning) break;
        if (started[i] === true || (deferredFlags[i] === true && gatingLeft > 0)) continue;
        const item = items[i] as T;
        const kind = kindOf(item);
        if (kind === 'exclusive' && running > 0) continue;
        const cores = effectiveCoreCharge(item, kind, maxCores, smallRamRich, host.cpus, opts.cores);
        if (cores > 0 && heldCores + cores > maxCores) continue;
        const memCost = itemIsMemHeavy(item, opts.memHeavy) ? 1 : 0;
        if (memCost > 0 && memInFlight + memCost > memCap) continue;

        started[i] = true;
        running++;
        heldCores += cores;
        memInFlight += memCost;
        if (kind === 'exclusive') exclusiveRunning = true;
        opts.onStart?.(item, {
          running,
          heldCores,
          maxCores,
          memInFlight,
          maxMemHeavy: memCap,
          exclusive: exclusiveRunning,
        });

        const step = async (): Promise<void> => {
          results[i] = await run(item);
          if (deferredFlags[i] !== true) gatingLeft--;
          running--;
          heldCores -= cores;
          memInFlight -= memCost;
          if (kind === 'exclusive') exclusiveRunning = false;
          done++;
          dispatch();
        };
        step().catch((err: unknown) => {
          if (!failed) {
            failed = true;
            rejectDone(err instanceof Error ? err : new Error(String(err)));
          }
        });
      }
    };
    dispatch();
  });
}

/** Compute a deterministic dry-run schedule plan for `items` under the configured host/budgets. */
export function planSchedule<T>(items: readonly T[], opts: DualBudgetOptions<T> = {}): SchedulePlan {
  const host = opts.host ?? detectHostResources();
  const maxJobs = Math.max(1, Math.floor(opts.maxJobs ?? defaultMaxJobs(host)));
  const maxCores = Math.max(1, opts.maxCores ?? defaultMaxCores(host.cpus));
  const maxMem = Math.max(1, opts.maxMemHeavy ?? maxMemHeavyFor(host));
  const kindOf = (item: T): JobKind => normalizeKind(opts.kind ? opts.kind(item) : true);
  const smallRamRich = host.cpus <= 2 && maxMem > 1 && maxCores === CORES_PER_SLOT;
  const order = dispatchOrder(items, opts).map((index): PlannedJob => {
    const item = items[index] as T;
    const kind = kindOf(item);
    return {
      index,
      id: itemId(item, index),
      kind,
      cores: effectiveCoreCharge(item, kind, maxCores, smallRamRich, host.cpus, opts.cores),
      memHeavy: itemIsMemHeavy(item, opts.memHeavy),
      deferred: opts.deferred?.(item) === true,
      weight: opts.weight ? opts.weight(item) : 0,
    };
  });
  return {
    schema: 'siso.ci-schedule/1',
    host,
    maxJobs,
    maxCores,
    maxMemHeavy: Number.isFinite(maxMem) ? maxMem : null,
    order,
  };
}

interface SpecJob {
  readonly id: string;
  readonly cmd?: string;
  readonly cores?: number;
  readonly memHeavy?: boolean;
  readonly exclusive?: boolean;
  readonly deferred?: boolean;
  readonly weightMs?: number;
}

function loadScheduleSpec(filePath: string): SpecJob[] {
  const raw = parseJson(readFileSync(filePath, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('schedule: spec must be a JSON array');
  return raw.map((row: unknown): SpecJob => {
    if (!isRecord(row) || typeof row['id'] !== 'string' || row['id'].trim() === '') {
      throw new Error('schedule: every job needs a non-empty string id');
    }
    const num = (key: string): number | undefined => {
      const v = row[key];
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    const bool = (key: string): boolean | undefined => (typeof row[key] === 'boolean' ? row[key] : undefined);
    const cmd = typeof row['cmd'] === 'string' && row['cmd'].trim() !== '' ? row['cmd'] : undefined;
    const cores = num('cores');
    const memHeavy = bool('memHeavy');
    const exclusive = bool('exclusive');
    const deferred = bool('deferred');
    const weightMs = num('weightMs');
    return {
      id: row['id'],
      ...(cmd !== undefined ? { cmd } : {}),
      ...(cores !== undefined ? { cores } : {}),
      ...(memHeavy !== undefined ? { memHeavy } : {}),
      ...(exclusive !== undefined ? { exclusive } : {}),
      ...(deferred !== undefined ? { deferred } : {}),
      ...(weightMs !== undefined ? { weightMs } : {}),
    };
  });
}

interface ShellFreeJobResult {
  readonly ok: boolean;
  readonly code: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly ms: number;
  readonly output: string;
}

function runShellFreeJob(
  argv: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<ShellFreeJobResult> {
  const t0 = performance.now();
  return new Promise((done) => {
    const [bin = '', ...rest] = argv;
    const chunks: Buffer[] = [];
    let error: string | null = null;
    const child = spawn(bin, rest, { cwd, env: { ...process.env, TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    child.stdout.on('data', (b: Buffer) => { chunks.push(b); });
    child.stderr.on('data', (b: Buffer) => { chunks.push(b); });
    child.on('error', (e) => { error = e.message; });
    child.on('close', (code, signal) => {
      done({
        ok: error === null && signal === null && code === 0,
        code,
        signal,
        error,
        ms: Math.round(performance.now() - t0),
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

const SCHEDULE_USAGE = 'usage: siso ci schedule <inspect|plan|run> [--spec FILE] [--cpus N] [--mem-gib N] [--max-cores N] [--max-mem-heavy N] [--json]\n';

/** CLI handler for `siso ci schedule`. */
export async function scheduleMain(
  argv: readonly string[],
  repo: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    out(SCHEDULE_USAGE);
    return sub ? 0 : 2;
  }
  try {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        spec: { type: 'string' },
        cpus: { type: 'string' },
        'mem-gib': { type: 'string' },
        'max-cores': { type: 'string' },
        'max-mem-heavy': { type: 'string' },
        'max-jobs': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
    const baseHost = detectHostResources();
    const parsePos = (raw: string | undefined, name: string): number | undefined => {
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`schedule: --${name} must be a positive number`);
      return n;
    };
    const cpus = parsePos(values.cpus, 'cpus');
    const memGib = parsePos(values['mem-gib'], 'mem-gib');
    const host: HostResources = {
      cpus: cpus ?? baseHost.cpus,
      memBytes: memGib !== undefined ? Math.round(memGib * GIB) : baseHost.memBytes,
      ...(memGib === undefined && baseHost.memCurrentBytes !== undefined ? { memCurrentBytes: baseHost.memCurrentBytes } : {}),
      ...(memGib === undefined && baseHost.memHeadroomBytes !== undefined ? { memHeadroomBytes: baseHost.memHeadroomBytes } : {}),
    };
    const maxCores = parsePos(values['max-cores'], 'max-cores');
    const maxMemHeavy = parsePos(values['max-mem-heavy'], 'max-mem-heavy');
    const maxJobs = parsePos(values['max-jobs'], 'max-jobs');

    if (sub === 'inspect') {
      const memCap = maxMemHeavy ?? maxMemHeavyFor(host);
      const info = {
        schema: 'siso.ci-schedule/1',
        host,
        heavySlots: defaultHeavySlots(host.cpus),
        maxCores: maxCores ?? defaultMaxCores(host.cpus),
        maxMemHeavy: Number.isFinite(memCap) ? memCap : null,
        maxJobs: maxJobs ?? defaultMaxJobs(host),
      };
      out(`${JSON.stringify(info)}\n`);
      return 0;
    }

    if (sub === 'plan' || sub === 'run') {
      if (!values.spec) { err(`usage: siso ci schedule ${sub} --spec jobs.json [options]\n`); return 2; }
      const jobs = loadScheduleSpec(resolve(repo, values.spec));
      const opts: DualBudgetOptions<SpecJob> = {
        host,
        ...(maxCores !== undefined ? { maxCores } : {}),
        ...(maxMemHeavy !== undefined ? { maxMemHeavy } : {}),
        ...(maxJobs !== undefined ? { maxJobs } : {}),
        kind: (j) => (j.exclusive ? 'exclusive' : (j.cores ?? DEFAULT_CHECK_CORES[j.id] ?? CORES_PER_SLOT) === 0 ? 'light' : 'heavy'),
        weight: (j) => j.weightMs ?? 0,
        deferred: (j) => j.deferred === true,
      };
      if (sub === 'plan') {
        const plan = planSchedule(jobs, opts);
        out(`${JSON.stringify(plan)}\n`);
        return 0;
      }
      const missingCmd = jobs.find((j) => j.cmd === undefined);
      if (missingCmd !== undefined) { err(`schedule: job "${missingCmd.id}" is missing "cmd"\n`); return 2; }
      const t0 = performance.now();
      const results = await runDualBudget(
        jobs,
        async (j) => {
          const r = await runShellFreeJob(tokenizeCommand(j.cmd ?? ''), repo, DEFAULT_RUN_TIMEOUT_MS);
          return { id: j.id, ...r };
        },
        opts,
      );
      const ok = results.every((r) => r.ok);
      const summary = { schema: 'siso.ci-schedule/1', ok, wallMs: Math.round(performance.now() - t0), results };
      if (values.json) {
        out(`${JSON.stringify(summary)}\n`);
      } else {
        for (const r of results) out(`schedule: ${r.ok ? 'ok  ' : 'FAIL'} ${String(r.ms).padStart(6)} ms  ${r.id}\n`);
        out(`schedule: ${ok ? 'GREEN' : 'RED'} (${results.length} jobs in ${summary.wallMs} ms)\n`);
      }
      return ok ? 0 : 1;
    }
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  err(`schedule: unknown subcommand "${sub}"\n${SCHEDULE_USAGE}`);
  return 2;
}
