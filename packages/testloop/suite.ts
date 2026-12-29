// Test loop: discover files, serve cached greens, run misses (pure sharded, I/O traced via ftrace or node:fs hook).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseJson, readBedrockCi } from '../contract/contract.api.ts';
import { verifyManifestV2, type TracedAction, type InputSpec } from './manifest.ts';
import { drop, inputDigester, manifestContext, lookup, persist, runnerHash, saltOf, snapshot } from './cache.ts';
import { MANIFESTS } from './changed.ts';
import { classify } from './classify.ts';
import type { Isolation } from './classify.ts';
import { invoke, REPORTER, testEnv } from './exec.ts';
import type { Counts, FileResult, Invocation, Invoked } from './exec.ts';
import { DEFAULT_GLOBS, discover } from './glob.ts';
import { makeGraph } from './graph.ts';
import { loadMemory, saveMemory } from './memory.ts';
import { manifestCore, readJson, testGlobs } from './parse.ts';
import type { Input } from './parse.ts';
import { plan, pool } from './plan.ts';
import { publish } from './remote-cache.ts';
import { proofReader, publishGreens, readProofStore, type Green, type ProofStore } from './proof-store.ts';
import { assessCacheability, closureVolatility, traceShareable } from './volatility.ts';
import { canPublishProof, readCiSigner } from './proof-envelope.ts';
import { auditTurn, symbolRecording } from './selection-audit.ts';
import { publishTrunkManifest } from './trunk.ts';
import { select } from './select.ts';
import { shardFiles, testCosts } from './shard.ts';
import { settle } from './settle.ts';
import type { Settled } from './settle.ts';
import { covers, openHashes, sha256 } from './state.ts';
import { warmPool, type WarmPool } from './zygote-worker.ts';
import { findFtraceSource, nestedTracer, parseTrace, prepareTracer, traceEffects } from './trace.ts';
export interface SuiteOptions {
  readonly root: string; readonly mode: 'cached' | 'cold'; readonly isolation: Isolation; readonly concurrency: number;
  readonly select?: 'graph' | 'symbol';
  readonly changed: boolean; readonly base: string; readonly timeoutMs: number; readonly trace: 'auto' | 'on' | 'off';
  readonly ftraceSrc?: string; readonly ftraceDir?: string; readonly files?: readonly string[];
  readonly proofStore?: ProofStore; readonly manifestId?: string;
  readonly serviceDigest?: string; readonly trunkSha?: string; readonly todayUtc?: string;
  readonly collectTrace?: (file: string, action: TracedAction) => void;
  /** What each green traced run looked at, also when its verdict is not kept because a file was edited while it ran. */
  readonly saw?: (file: string, inputs: readonly Input[]) => void;
  readonly serviceDaemon?: string; readonly serviceEnv?: string;
  /** `i/n`: run only this runner's share of the files. */
  readonly shard?: string;
  /** Skip reading cached hits (run every selected file fresh) and write passing receipts for the next normal run. */
  readonly writeOnly?: boolean;
  /** Read cached hits without writing or dropping any local/remote cache receipts. Conflicts with writeOnly. */
  readonly readOnly?: boolean;
  /** false: start a cold `node --test` for each isolated file, as SISO_TEST_WARM=0 does. */
  readonly warm?: boolean;
}
export type Status = 'cached' | 'pass' | 'fail' | 'unaffected';
export interface FileReport {
  readonly file: string; readonly status: Status; readonly ms: number; readonly isolation: Isolation; readonly isolatedBecause: readonly string[];
  readonly reason: string; readonly counts: Counts | null; readonly errors: readonly string[]; readonly stored: boolean; readonly inputs: number;
}
export interface SuiteResult {
  readonly ok: boolean; readonly wallMs: number; readonly root: string; readonly node: string; readonly mode: 'cached' | 'cold';
  readonly trace: { readonly mode: 'ftrace' | 'js-trace' | 'graph' | 'idle'; readonly why: string }; readonly isolation: Isolation; readonly concurrency: number;
  readonly files: readonly FileReport[];
  readonly counts: { readonly files: number; readonly cached: number; readonly ran: number; readonly pass: number; readonly fail: number; readonly unaffected: number };
}
export class UsageError extends Error {}
const JS_TRACE_HOOK = join(import.meta.dirname, 'fs-trace-hook.ts');
const inCache = (p: string): boolean => p === '.out/test-cache' || p.startsWith('.out/test-cache/');
const withTree = (inputs: readonly Input[]): Input[] => [...inputs.filter((i) => i.kind !== 'T'), { path: '.', kind: 'T' }];
interface ServiceHandle { readonly env: Readonly<Record<string, string>>; readonly stop: () => Promise<boolean> }
async function startService(root: string, daemon: string, envName?: string): Promise<ServiceHandle> {
  const [head = daemon, ...rest] = daemon.trim().split(/\s+/);
  const [cmd, args] = head === 'node' ? [process.execPath, rest]
    : /\.[cm]?[jt]s$/.test(head) ? [process.execPath, [resolve(root, head), ...rest]] : [head, rest];
  const child = spawn(cmd, args, { cwd: root, env: testEnv(process.env), stdio: ['ignore', 'pipe', 'inherit'] });
  let stopRequested = false;
  let forceKilled = false;
  const stop = (): Promise<boolean> => new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) { done(child.exitCode === 0 && child.signalCode === null); return; }
    stopRequested = true;
    const killer = setTimeout(() => { forceKilled = true; child.kill('SIGKILL'); }, 10_000);
    child.once('close', (code, sig) => {
      clearTimeout(killer);
      done(!forceKilled && (code === 0 || (stopRequested && sig === 'SIGTERM')));
    });
    child.kill('SIGTERM');
  });
  const line = await new Promise<string>((ok, fail) => {
    let buf = '';
    const timer = setTimeout(() => fail(new Error(`service daemon ${daemon} did not print ready JSON in 60s`)), 60_000);
    const finish = (fn: () => void): void => { clearTimeout(timer); fn(); };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buf += chunk; const nl = buf.indexOf('\n'); if (nl >= 0) finish(() => ok(buf.slice(0, nl)));
    });
    child.once('error', (e) => finish(() => fail(e)));
    child.once('close', (c) => finish(() => fail(new Error(`service daemon ${daemon} exited ${String(c)} before ready`))));
  }).catch(async (e: unknown) => { await stop(); throw e; });
  const parsed: unknown = parseJson(line), env: Record<string, string> = {};
  if (typeof parsed === 'object' && parsed !== null) {
    const rawEnv = Reflect.get(parsed, 'env'), sock = Reflect.get(parsed, 'socket');
    if (typeof rawEnv === 'object' && rawEnv !== null) for (const [k, v] of Object.entries(rawEnv)) if (typeof v === 'string') env[k] = v;
    if (typeof sock === 'string' && envName) env[envName] = sock;
  }
  return { env, stop };
}
interface Job { readonly inv: Invocation; readonly traced: 'ftrace' | 'js' | null }
interface Ran { readonly run: Invoked; readonly traced: 'ftrace' | 'js' | null; readonly nested: string | null }
/** The pure tier (shareable and zero-I/O: `io` null) is keyed exactly by its import closure, so it never needs the tracer:
 *  it runs in LPT shards with isolation none even under ftrace. Every other traced file runs alone. */
export const sharesProcess = (isolation: Isolation, io: string | null, traced: boolean): boolean => !traced || (isolation === 'none' && io === null);

export async function runSuite(o: SuiteOptions): Promise<SuiteResult> {
  const t0 = performance.now();
  const writeOnly = o.writeOnly ?? (process.env['SISO_TEST_CAS_WRITE_ONLY'] === '1');
  const readOnly = o.readOnly ?? (process.env['SISO_TEST_CAS_READ_ONLY'] === '1');
  if (writeOnly && readOnly) {
    throw new UsageError('test-cas: --test-cas-write-only conflicts with read-only cache mode');
  }
  let root: string;
  try {
    root = realpathSync(resolve(o.root));
  } catch {
    throw new UsageError(`repo ${o.root} does not exist`);
  }
  const cacheDir = join(root, '.out', 'test-cache');
  const config = readBedrockCi(root);
  const globs = config?.testGlobs.length ? config.testGlobs : testGlobs(readJson(join(root, 'package.json')));
  const all = o.files?.length ? [...o.files] : discover(root, globs.length ? globs : DEFAULT_GLOBS);
  if (!all.length) throw new UsageError(`no test files match ${(globs.length ? globs : DEFAULT_GLOBS).join(' ')} under ${root}`);
  const share = o.shard === undefined ? null : shardFiles(root, all, o.shard);
  if (share?.ok === false) throw new UsageError(share.error);
  const files = share === null ? all : share.value;
  if (o.serviceDigest !== undefined && !/^[a-f0-9]{64}$/.test(o.serviceDigest)) throw new UsageError('invalid service digest');
  const store = o.collectTrace ? null : o.proofStore ?? readProofStore();
  const local = Boolean(o.proofStore || process.env['SISO_CI_TRUNK_CAS_DIR']);
  // A GitHub push and a multi-file run both use per-key proofs unless the caller requests a manifest.
  const trunk = o.trunkSha ?? process.env['SISO_CI_TRUNK_SHA'];
  const manifestId = o.manifestId ?? process.env['SISO_CI_MANIFEST_ID'] ?? (trunk ? 'trunk' : undefined);
  const signer = readCiSigner(process.env['SISO_CI_SIGNER_PUB_FILE'] ?? '');
  const greens: Green[] = [];
  const portableActions = new Map<string, TracedAction>();
  if (!readOnly) mkdirSync(join(cacheDir, 'entries'), { recursive: true }); // keep .out stable during tree snapshots
  const hashes = openHashes(root, join(cacheDir, 'hashes.json'), Boolean(store));
  const graph = makeGraph(root);
  const text = (m: string): string | null => (existsSync(join(root, m)) ? readFileSync(join(root, m), 'utf8') : null);
  const manifests = sha256(MANIFESTS.map((m) => `${m}\n${sha256(manifestCore(m, text(m)))}`).join('\n'));
  const runner = runnerHash(import.meta.dirname);
  const context = (sha: string, id: string) =>
    manifestContext(root, sha, o.todayUtc ?? new Date().toISOString().slice(0, 10), o.serviceDigest, id, runner);
  const memory = writeOnly ? { timings: new Map<string, number>(), untraced: new Map<string, string>() } : loadMemory(cacheDir);
  const rows = files.map((file) => {
    const closure = graph.closure(file);
    const cls = o.isolation === 'process' ? { isolation: 'process' as const, why: ['--isolation=process'] } : classify(graph, file);
    const saltEnv = o.serviceEnv ? closure.env.filter((n) => n !== o.serviceEnv) : closure.env;
    const service = o.serviceDaemon || o.serviceDigest ? JSON.stringify([o.serviceDaemon, o.serviceEnv, o.serviceDigest]) : '';
    const salt = saltOf({ root, file, runner: runner + service, isolation: cls.isolation, timeoutMs: o.timeoutMs,
      manifests, imports: closure.files, env: saltEnv });
    const graphInputs: Input[] = [...closure.files.map((path) => ({ path, kind: 'O' as const })), ...(closure.io ? [{ path: '.', kind: 'T' as const }] : [])];
    const volatile = closureVolatility(graph, closure);
    const legacy = store && !service && assessCacheability(volatile).cacheable;
    const found = writeOnly
      ? { hit: false as const, reason: '--test-cas-write-only', entry: null }
      : lookup(cacheDir, root, file, salt, hashes);
    return { file, closure, cls, salt, legacy, volatile, graphInputs, found };
  });
  const picked = select(rows, {
    ...o, root,
    factIndex: { onFallback: () => process.stderr.write('siso-test: native fact index unavailable, using TypeScript matcher\n') },
    ...(o.changed && o.mode === 'cached' && !writeOnly ? { auditTurn: auditTurn(cacheDir, readOnly) } : {}),
    symbolMap: o.changed && o.select === 'symbol' && !writeOnly ? symbolRecording(root) : null,
  });
  if ('error' in picked) throw new UsageError(picked.error);
  // A fresh worktree doesn't know the trace. Use the graph fallback (whole tree for I/O) as a conservative portable key.
  const portable = (r: (typeof rows)[number]) => snapshot(root, {
    file: r.file, salt: r.salt, mode: 'graph', inputs: r.graphInputs, ms: 0, tests: 0,
  }, hashes);
  const { unaffected } = picked;
  const forced = (r: (typeof rows)[number]) => picked.fresh?.has(r.file) === true;
  let toRun = picked.toRun.filter(r => !forced(r));
  const verified = new Set<string>();
  const canRead = !writeOnly && store && signer && o.mode === 'cached' && toRun.length > 0;
  if (canRead && trunk && manifestId && store.getManifest && (!o.serviceDaemon || o.serviceDigest)) {
    try {
      const batch = await store.getManifest(manifestId, 5000);
      if (batch) {
        const ctx = context(trunk, manifestId);
        const batchPlan = verifyManifestV2(batch, signer, ctx, Date.now(), inputDigester(root));
        const hits = new Set(batchPlan?.hits);
        for (const r of toRun) {
          if (hits.has(r.file) || (r.legacy && hits.has(sha256(r.file) + ':' + portable(r).key))) verified.add(r.file);
        }
        toRun = toRun.filter(r => !verified.has(r.file));
      }
    } catch { verified.clear(); }
  }
  const eligible = toRun.filter((r) => r.legacy);
  if (canRead && !trunk && eligible.length) {
    const read = await proofReader(store, signer, manifestId);
    const hits = await pool(eligible, 16, async (r) => {
      const entry = portable(r);
      return await read(sha256(r.file), entry.key) ? { r, entry } : undefined;
    });
    hashes.refresh();
    for (const hit of hits) {
      if (!hit || portable(hit.r).key !== hit.entry.key) continue;
      if (!readOnly) persist(cacheDir, hit.entry);
      hit.r.found = { hit: true, entry: hit.entry };
    }
    toRun = toRun.filter((r) => !r.found.hit);
  }
  toRun = [...toRun, ...picked.toRun.filter(forced)];
  let traceMode: SuiteResult['trace'] = toRun.length ? { mode: 'graph', why: '--trace=off' } : { mode: 'idle', why: 'nothing ran' };
  let tracer: string | null = null, jsTrace: string | null = null;
  const scratch = mkdtempSync(join(tmpdir(), 'siso-test-'));
  const results = new Map<string, { result: FileResult; settled: Settled }>();
  let svc: ServiceHandle | null = null;
  let svcClean = true;
  let warm: WarmPool | null = null;
  try {
    if (toRun.length > 0 && o.serviceDaemon) svc = await startService(root, o.serviceDaemon, o.serviceEnv);
    if (toRun.length && o.trace !== 'off') {
      // A checkout's compiler output is writable by its tests. Only mint with this runner's tracer in fresh scratch.
      const src = o.collectTrace ? join(import.meta.dirname, '..', 'deploy', 'ftrace.c') : findFtraceSource(root, o.ftraceSrc);
      const ftraceOut = o.collectTrace || readOnly ? scratch : o.ftraceDir ?? join(cacheDir, 'ftrace');
      const t = src ? prepareTracer(src, ftraceOut, scratch) : { error: 'no ftrace.c' };
      if ('bin' in t) {
        tracer = t.bin;
        traceMode = { mode: 'ftrace', why: src ?? '' };
      } else if (o.trace === 'on') throw new UsageError(`--trace=on but ${t.error}`);
      else { jsTrace = JS_TRACE_HOOK; traceMode = { mode: 'js-trace', why: `${t.error}; using node:fs hook` }; }
    }
    const byFile = new Map(rows.map((r) => [r.file, r]));
    const committed = testCosts(root), expected = (f: string): number => memory.timings.get(f) ?? byFile.get(f)?.found.entry?.ms ?? committed(f);
    const canJs = (r: (typeof rows)[number]): boolean => Boolean(jsTrace && r.closure.io !== null && !r.closure.spawns);
    const sharded = o.collectTrace ? [] : toRun.filter((r) => sharesProcess(r.cls.isolation, r.closure.io, tracer !== null || canJs(r)));
    const cost = (j: Job): number => j.inv.files.reduce((n, f) => n + expected(f), 0);
    const jobs: Job[] = [
      ...plan(sharded.map((r) => ({ file: r.file, isolation: r.cls.isolation })), expected, Math.max(1, o.concurrency))
        .map((inv) => ({ inv, traced: null })),
      ...toRun.filter((r) => !sharded.includes(r)).map((r) => ({
        inv: { files: [r.file], isolation: r.cls.isolation },
        traced: tracer ? (!o.collectTrace && memory.untraced.has(r.file) ? null : ('ftrace' as const)) : ('js' as const),
      })),
    ].toSorted((a, b) => cost(b) - cost(a));
    const base = { root, envTrace: Boolean(o.collectTrace), reporter: REPORTER, timeoutMs: o.timeoutMs, scratch, ...(svc ? { extraEnv: svc.env } : {}) };
    // A warm worker runs before its file is known, so nothing can watch it from its start or give it a service's environment.
    const alone = tracer || jsTrace || o.collectTrace || svc || o.warm === false || process.env['SISO_TEST_WARM'] === '0' ? 0
      : jobs.filter((j) => j.inv.isolation === 'process').length;
    if (alone > 0) warm = warmPool({ root, size: Math.min(alone, Math.max(1, o.concurrency)), timeoutMs: o.timeoutMs, files: alone });
    const runJob = async (job: Job): Promise<Ran> => {
      const [file = ''] = job.inv.files;
      if (warm && job.inv.isolation === 'process') {
        const startedAt = Date.now(), res = await warm.run(file);
        return { run: { results: [res], startedAt, wallMs: res.ms, trace: null, tail: '' }, traced: null, nested: null };
      }
      if (!job.traced) return { run: await invoke(job.inv, { ...base, tracer: null }), traced: null, nested: null };
      if (job.traced === 'js') {
        return { run: await invoke(job.inv, { ...base, tracer: null, jsTraceHook: jsTrace }), traced: 'js', nested: null };
      }
      const first = await invoke(job.inv, { ...base, tracer });
      const nested = nestedTracer(first.trace ?? '');
      return nested ? { run: await invoke(job.inv, { ...base, tracer: null }), traced: null, nested } : { run: first, traced: 'ftrace', nested: null };
    };
    // A pass is saved the moment its job ends, so a run that is stopped (a time limit, Ctrl-C, a cancelled job) loses only what was
    // still going. A pass that rests on the whole tree stands only if the tree is the same before the run and after it.
    const before = toRun.some((r) => r.closure.io) ? hashes.tree() : '';
    const wholeTree: string[] = [], shareable: { row: (typeof rows)[number]; ms: number }[] = [];
    await pool(jobs, Math.max(1, o.concurrency), async (job) => {
      const { run, traced, nested } = await runJob(job);
      for (const res of run.results) {
        const row = byFile.get(res.file);
        if (!row) continue;
        memory.timings.set(res.file, Math.max(1, res.ms));
        if (nested) memory.untraced.set(res.file, nested);
        const untraced = tracer && !traced ? memory.untraced.get(res.file) ?? null : null;
        const tracedIn = traced ? parseTrace(run.trace ?? '', root, o.collectTrace ? () => false : inCache) : [];
        const inputs = traced === 'ftrace' ? tracedIn
          : traced === 'js' ? [...new Map([
              ...row.closure.files.map((path) => [`O ${path}`, { path, kind: 'O' as const }] as const),
              ...tracedIn.map((x) => [`${x.kind} ${x.path}`, x] as const),
            ]).values()]
              .toSorted((a, b) => (a.path === b.path ? (a.kind < b.kind ? -1 : 1) : a.path < b.path ? -1 : 1))
          : untraced ? withTree(row.graphInputs) : row.graphInputs;
        if (res.ok && tracedIn.length > 0) o.saw?.(res.file, inputs);
        const s = readOnly
          ? { stored: false, inputs: inputs.length, note: res.ok ? 'read-only cache: not stored' : 'red: never stored' }
          : settle(cacheDir, root, res, { salt: row.salt, mode: traced ? 'trace' : 'graph', inputs, startedAt: run.startedAt }, hashes);
        if (s.stored && inputs.some((i) => i.kind === 'T')) wholeTree.push(res.file);
        const effects = traceEffects(run.trace ?? '', root);
        const clean = effects.complete && !effects.machines.length && !effects.writes.length;
        if (o.collectTrace && traced === 'ftrace' && s.stored && run.envKeys && traceShareable(row.volatile, effects, run.envKeys)
          && (!o.serviceDaemon || o.serviceDigest) && inputs.some(i => i.path === res.file && i.kind === 'O')) {
          const digest = inputDigester(root);
          const specs: InputSpec[] = [];
          const add = (kind: InputSpec['kind'], pathOrKey: string): void => {
            specs.push({ kind, pathOrKey, digest: digest({ kind, pathOrKey }) });
          };
          for (const i of inputs) if (i.kind !== 'T') add(i.kind, i.path);
          for (const path of row.closure.files) add('O', path);
          for (const key of run.envKeys) {
            if (key !== 'SISO_ENV_TRACE_FILE' && !(svc && Object.hasOwn(svc.env, key))) add('E', key);
          }
          o.collectTrace(res.file, { inputs: specs, ms: res.ms, result: 'pass' });
        }
        if (row.legacy && clean && s.stored && (inputs === row.graphInputs || covers(root, row.graphInputs, inputs))) {
          shareable.push({ row, ms: res.ms });
        }
        const why = nested ? `ran untraced: it execs ${nested} itself, and tracers do not nest` : untraced ? `untraced: it execs ${untraced}` : '';
        results.set(res.file, { result: res, settled: { ...s, note: [why, s.note].filter(Boolean).join('; ') } });
      }
    });
    hashes.refresh();
    const moved = wholeTree.length > 0 && hashes.tree() !== before;
    for (const file of moved ? wholeTree : []) {
      if (!readOnly) drop(cacheDir, file);
      const ran = results.get(file);
      if (ran) results.set(file, { ...ran, settled: { ...ran.settled, stored: false, note: 'a file changed during the run' } });
    }
    for (const { row, ms } of shareable) {
      if (moved && row.closure.io) continue;
      const actionId = sha256(row.file), key = portable(row).key;
      greens.push({ actionId, key, salt: row.salt, ms });
      // A portable graph pass needs both the exact local salt/key and independently verified source bytes.
      // I/O actions require the observed inputs from prove-trunk.
      if (trunk && manifestId && !row.closure.io && canPublishProof().allowed) {
        const digest = inputDigester(root);
        const inputs = row.closure.files.map(pathOrKey => {
          const spec = { kind: 'O' as const, pathOrKey };
          return { ...spec, digest: digest(spec) };
        });
        portableActions.set(actionId + ':' + key, { inputs, result: 'pass', ms });
      }
    }
  } finally {
    warm?.close();
    if (svc) svcClean = await svc.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  const allPassed = svcClean && [...results.values()].every((x) => x.result.ok);
  if (!readOnly) {
    if (allPassed && store && manifestId && trunk) {
      if (portableActions.size && store.putManifest && (!process.env['GITHUB_SHA'] || process.env['GITHUB_SHA'] === trunk)) {
        const signed = publishTrunkManifest(context(trunk, manifestId), Object.fromEntries(portableActions));
        await store.putManifest(manifestId, signed).catch(() => false);
      }
    } else if (allPassed && store && (local || manifestId)) await publishGreens(store, greens, manifestId).catch(() => false);
    else if (allPassed && !o.collectTrace) publish(greens);
    hashes.save();
    saveMemory(cacheDir, memory);
  }
  type Outcome = Pick<FileReport, 'status' | 'ms' | 'reason' | 'counts' | 'errors' | 'stored' | 'inputs'>;
  const reportOf = (r: (typeof rows)[number], x: Outcome): FileReport => ({
    file: r.file, isolation: r.cls.isolation, isolatedBecause: r.cls.why, status: x.status, ms: x.ms, reason: x.reason, counts: x.counts, errors: x.errors, stored: x.stored, inputs: x.inputs,
  });
  const reports: FileReport[] = rows.map((r) => {
    const ran = results.get(r.file);
    if (ran) {
      const why = picked.fresh?.get(r.file) ?? (writeOnly ? '--test-cas-write-only' : o.mode === 'cold' ? '--mode=cold' : r.found.hit ? '' : r.found.reason);
      const { result: res, settled: s } = ran;
      return reportOf(r, { status: res.ok ? 'pass' : 'fail', ms: res.ms, reason: [why, s.note].filter(Boolean).join('; '), counts: res.counts, errors: res.errors, stored: s.stored, inputs: s.inputs });
    }
    if (verified.has(r.file)) {
      return reportOf(r, { status: 'cached', ms: 0, reason: 'signed manifest v2', counts: null, errors: [], stored: false, inputs: 0 });
    }
    if (unaffected.has(r.file)) return reportOf(r, { status: 'unaffected', ms: 0, reason: 'no changed path reaches it', counts: null, errors: [], stored: false, inputs: 0 });
    return reportOf(r, { status: 'cached', ms: r.found.entry?.ms ?? 0, reason: '', counts: null, errors: [], stored: true, inputs: r.found.entry?.inputs.length ?? 0 });
  });
  const count = (s: Status): number => reports.filter((x) => x.status === s).length;
  return {
    ok: svcClean && count('fail') === 0, wallMs: Math.round(performance.now() - t0), root, node: process.version, mode: o.mode, trace: traceMode,
    isolation: o.isolation, concurrency: o.concurrency, files: reports,
    counts: { files: reports.length, cached: count('cached'), ran: count('pass') + count('fail'), pass: count('pass'), fail: count('fail'), unaffected: count('unaffected') },
  };
}
