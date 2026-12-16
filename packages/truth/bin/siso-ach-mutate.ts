#!/usr/bin/env node
// siso-ach-mutate: Meta ACH-style risk-guided mutant runner. Every mutant names the business invariant it
// attacks; a mutant only counts as KILLED when the invariant's test fails on an assertion.
//   siso-ach-mutate.ts --repo DIR --invariants INVARIANTS.json --mutants mutants.json
//                      [--only ID[,ID]] [--out FILE|-] [--tree SHA] [--timeout SEC] [--kill-pattern RE] [--jobs N] [--json]
// INVARIANTS.json: { invariants: [{ id, module, statement, harm 1..3, door: { kind, ref } }] }  (feature-map.schema.json's sibling)
// mutants.json:    { mutants: [{ id, invariant, file, search, replace, test, tier?, timeout?, equivalent?, equivalenceTest?, targetHash? }] }
//   file is relative to --repo; search must occur exactly once in it; test runs with cwd = the copy.
// Rules:
//   - Runs in a temp copy of --repo (no .git; node_modules is a read-only symlink to the live one, so a test that runs
//     a pinned dev tool sees it); the live tree is hashed before and after and must not change. The copy is removed in
//     finally, even on a crash.
//   - Every baseline and every mutant runs in its own clone of that copy, --jobs at a time (default: the core count),
//     so the wall clock is the slowest test command twice over, not the sum of them.
//   - --only runs just the named mutants (the router's `kill-mutant` verify): baseline and mutant for those only.
//   - Comment/whitespace-only mutants are REJECTED as equivalent, as are unknown invariants, paths outside the repo,
//     and a search that is missing or ambiguous.
//   - Each test command must pass on the unmutated copy first; otherwise its mutants are ERROR, never KILLED.
//   - KILLED = non-zero exit with assertion evidence. Timeouts, signals, exit 126/127, syntax and module errors are ERROR.
//   - Harness lie guard (lib/harness.ts): a node:test baseline is green only when its summary shows every test
//     passed with nothing skipped, todo or cancelled; a missing (truncated) summary is not green.
//   - A declared-equivalent mutant needs an equivalenceTest that passes with the mutant applied and a matching targetHash.
//   - No rates, no thresholds (FABLE-2 I3): the ledger lists events. A kill by a `fake`-tier test is not in K.
// Exit 0 = every scored mutant selected is in K (killed, non-fake), 1 = at least one is not, 2 = usage error.
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mapBounded, parseJson } from '../../contract/contract.api.ts';
import { DEFAULT_SKIP_COPY, fastClone, writeMutatedFile } from '../lib/fast-clone.ts';
import { buildSchemataPatch, canUseSchemata, isPlainNodeTest, schemataEnv } from '../lib/schemata-hook.ts';
import { failTail, runCmd, tail } from '../lib/run.ts';
import type { RunResult } from '../lib/run.ts';
import { normalizeSource } from '../lib/strip.ts';
import { harnessVerdict, pinTap } from '../lib/harness.ts';
import { ASSERTION_FAILURE, INFRA_FAILURE } from '../lib/kill.ts';
import type { HarnessVerdict } from '../lib/harness.ts';
import { isTier, killCounts, TEST_TIERS } from '../lib/tiers.ts';
import { sha256, staleReason } from '../lib/equivalence.ts';

const USAGE = 'usage: siso-ach-mutate.ts --repo DIR --invariants F --mutants F [--only ID,..] [--out FILE|-] [--tree SHA] [--timeout SEC] [--kill-pattern RE] [--mode auto|clone|schemata] [--json]';
function usage(msg: string): never {
  console.error(`siso-ach-mutate: ${msg}\n${USAGE}`);
  process.exit(2);
}

type Invariant = { id: string; statement: string; module?: string; harm?: number };
type Mutant = {
  id: string; invariant?: unknown; file?: unknown; search?: unknown; replace?: unknown; test?: unknown; tier?: unknown;
  timeout?: unknown; equivalent?: unknown; equivalenceTest?: unknown; targetHash?: unknown;
};
type Status = 'KILLED' | 'SURVIVED' | 'ERROR' | 'STALE' | 'EQUIVALENT' | 'REJECTED';
type Result = { m: Mutant; status: Status; reason: string; exit?: string | number | null; durationMs?: number; tail?: string };

let opt: Record<string, string | boolean | undefined>;
try {
  opt = parseArgs({
    options: {
      repo: { type: 'string' }, invariants: { type: 'string' }, mutants: { type: 'string' }, out: { type: 'string' },
      only: { type: 'string' }, tree: { type: 'string' }, timeout: { type: 'string', default: '120' },
      'kill-pattern': { type: 'string' }, jobs: { type: 'string' }, mode: { type: 'string', default: 'auto' }, json: { type: 'boolean', default: false },
    },
  }).values;
} catch (e) { usage(e instanceof Error ? e.message : String(e)); }
const str = (k: string): string | undefined => (typeof opt[k] === 'string' ? opt[k] : undefined);
const need = (k: string): string => str(k) ?? usage(`--${k} required`);
const repo = resolve(need('repo'));
const invFile = resolve(need('invariants'));
const mutFile = resolve(need('mutants'));
if (!existsSync(repo) || !statSync(repo).isDirectory()) usage(`--repo ${repo} is not a directory`);
const timeoutSec = Number(str('timeout'));
const jobs = Math.max(1, Math.floor(Number(str('jobs') ?? availableParallelism())) || 1);
if (!(timeoutSec > 0)) usage('--timeout must be a positive number of seconds');
const rawMode = str('mode') ?? 'auto';
if (rawMode !== 'auto' && rawMode !== 'clone' && rawMode !== 'schemata') usage('--mode must be auto, clone or schemata');
const mode: 'auto' | 'clone' | 'schemata' = rawMode;
let killExtra: RegExp | null = null;
const kp = str('kill-pattern');
if (kp) { try { killExtra = new RegExp(kp, 'm'); } catch (e) { usage(`bad --kill-pattern: ${String(e)}`); } }

function readList(file: string, key: string): Record<string, unknown>[] {
  let raw: unknown;
  try { raw = parseJson(readFileSync(file, 'utf8')); } catch (e) { usage(`cannot read ${file}: ${String(e)}`); }
  const list: unknown = Array.isArray(raw) ? raw : (raw as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'object' && x !== null)) usage(`${file} must be { "${key}": [ {..} ] }`);
  return list as Record<string, unknown>[];
}
const invariants: Invariant[] = readList(invFile, 'invariants').map((inv) => {
  if (typeof inv['id'] !== 'string' || !inv['id'] || typeof inv['statement'] !== 'string' || !inv['statement'].trim()) usage('every invariant needs id and statement');
  const harm = inv['harm'];
  if (harm !== undefined && !(harm === 1 || harm === 2 || harm === 3)) usage(`invariant ${inv['id']}: harm must be 1, 2 or 3`);
  return inv as Invariant;
});
const invById = new Map<string, Invariant>();
for (const inv of invariants) { if (invById.has(inv.id)) usage(`invariant ${inv.id} listed twice`); invById.set(inv.id, inv); }
const allMutants = readList(mutFile, 'mutants') as Mutant[];
const mutIds = new Set<string>();
for (const m of allMutants) {
  if (typeof m.id !== 'string' || !m.id) usage('every mutant needs an id');
  if (mutIds.has(m.id)) usage(`mutant ${m.id} listed twice`);
  mutIds.add(m.id);
}
const only = str('only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
for (const id of only ?? []) if (!mutIds.has(id)) usage(`--only ${id}: no such mutant in ${mutFile}`);
const mutants = only ? allMutants.filter((m) => only.includes(m.id)) : allMutants;

const INFRA = INFRA_FAILURE;
const ASSERTION = ASSERTION_FAILURE;
const FAST_KILL = /AssertionError|ERR_ASSERTION/;
const HEAVY_TEST = /quint|pull-deploy|lint-and-diff|oss-check|locks|gates|sql-typegen|route-har|format-check|wave2b|curator|kit-8of8/;
const SKIP_COPY = DEFAULT_SKIP_COPY;

// Classifies one finished test run. Only an assertion failure is a kill.
function classify(r: RunResult): [Status, string] {
  if (r.timedOut) return ['ERROR', `timeout after ${timeoutSec}s (a hang is not a kill)`];
  if (r.error) return ['ERROR', `could not run: ${r.error}`];
  const infra = r.out.match(INFRA);
  if (r.stoppedEarly === true) {
    return infra ? ['ERROR', `infra/syntax failure, not an assertion: ${infra[0]}`] : ['KILLED', 'a test assertion failed'];
  }
  if (r.signal) return ['ERROR', `killed by ${r.signal}`];
  if (r.status === 0) return ['SURVIVED', 'tests stayed green with the fault in place'];
  if (r.status === 126 || r.status === 127) return ['ERROR', `command could not run (exit ${r.status})`];
  if (infra) return ['ERROR', `infra/syntax failure, not an assertion: ${infra[0]}`];
  if (ASSERTION.test(r.out) || killExtra?.test(r.out)) return ['KILLED', 'a test assertion failed'];
  return ['ERROR', `exit ${r.status} without assertion evidence`];
}

type Vetted = { status: Status; reason: string } | { abs: string; original: string; mutated: string; test: string };
// Static checks that need no test run.
function vet(m: Mutant, root: string): Vetted {
  const rej = (reason: string): Vetted => ({ status: 'REJECTED', reason });
  if (typeof m.invariant !== 'string' || !invById.has(m.invariant)) return rej(`unknown invariant "${String(m.invariant)}"`);
  if (typeof m.file !== 'string' || !m.file || isAbsolute(m.file)) return rej('file must be a path relative to --repo');
  const abs = resolve(root, m.file);
  if (!abs.startsWith(root + sep)) return rej(`file ${m.file} escapes the repo`);
  if (typeof m.test !== 'string' || !m.test.trim()) return rej('test command missing');
  if (typeof m.search !== 'string' || !m.search || typeof m.replace !== 'string') return rej('search and replace must be strings; search non-empty');
  if (m.search === m.replace) return rej('search equals replace: no change');
  if (m.tier !== undefined && !isTier(m.tier)) return rej(`unknown test tier ${JSON.stringify(m.tier)} (one of ${TEST_TIERS.join(', ')})`);
  if (!existsSync(abs)) return rej(`file ${m.file} not found`);
  const original = readFileSync(abs, 'utf8');
  const count = original.split(m.search).length - 1;
  if (count === 0) return rej('search text not found in file');
  if (count > 1) return rej(`search text occurs ${count} times; make it unique`);
  const replace = m.replace;
  const mutated = original.replace(m.search, () => replace);
  if (normalizeSource(original, m.file) === normalizeSource(mutated, m.file)) return rej('equivalent: changes only comments or whitespace');
  if (m.equivalent === true) {
    const stale = staleReason(m, original);
    if (stale) return { status: 'STALE', reason: stale };
  }
  return { abs, original, mutated, test: pinTap(m.test) }; // TAP: Node 23+ prints spec, whose kills carry no `not ok` line
}

// Hashes every file a mutant names, to prove the live tree was never written; the same hashes key the ledger's inputs.
const liveFiles = [...new Set(allMutants.map((m) => m.file).filter((f): f is string => typeof f === 'string' && f !== '' && !isAbsolute(f)))]
  .map((f) => resolve(repo, f)).filter((f) => f.startsWith(repo + sep) && existsSync(f)).toSorted();
const liveBefore = new Map(liveFiles.map((f) => [f, sha256(readFileSync(f))]));
const inputsSha = sha256([sha256(readFileSync(invFile)), sha256(readFileSync(mutFile)), ...liveBefore.values()].join('\n'));

const results: Result[] = [];
const work = mkdtempSync(join(tmpdir(), 'siso-ach-'));
const copy = join(work, 'repo');
try {
  const env = { ...process.env };
  const timeoutMs = (m: Mutant): number => Math.max(1, Number(m.timeout) || timeoutSec) * 1000;
  let copyReady: Promise<string> | null = null;
  const ensureCopy = (): Promise<string> => {
    if (!copyReady) copyReady = fastClone(repo, copy, { skip: SKIP_COPY }).then(() => copy);
    return copyReady;
  };
  let clones = 0;
  /** A private fast clone of the pristine copy (node_modules a read-only symlink to the live one), removed after `task`. */
  const inClone = async <T>(task: (dir: string) => Promise<T>): Promise<T> => {
    const base = await ensureCopy();
    const dir = join(work, `c${++clones}`);
    await fastClone(base, dir, { hardlink: true });
    if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir');
    try { return await task(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const vetted = mutants.map((m) => ({ m, v: vet(m, repo) }));
  const usesSchemata = (m: Mutant, v: Vetted): boolean => {
    if ('status' in v || m.equivalent === true || mode === 'clone') return false;
    const rel = relative(repo, v.abs).split(sep).join('/');
    if (mode === 'schemata') return /\.[cm]?[jt]s$/.test(rel) && isPlainNodeTest(v.test);
    return canUseSchemata(repo, rel, v.test);
  };
  const schemataMask = vetted.map(({ m, v }) => usesSchemata(m, v));
  const commands = [...new Set(vetted.flatMap(({ v }) => ('status' in v ? [] : [v.test])))];
  const pureCmd = (cmd: string): boolean => vetted.some(({ v }, i) => !('status' in v) && v.test === cmd && schemataMask[i] === true)
    && vetted.every(({ v }, i) => 'status' in v || v.test !== cmd || schemataMask[i] === true);
  const firstOf = (cmd: string): Mutant | undefined => vetted.find(({ v }) => !('status' in v) && v.test === cmd)?.m;
  type Job = { kind: 'baseline'; cmd: string; weight: number } | { kind: 'mutant'; i: number; weight: number };
  const weightOf = (cmd: string, pure: boolean): number => (HEAVY_TEST.test(cmd) ? 3 : pure ? 0 : 1);
  const queue: Job[] = [
    ...commands.map((cmd): Job => ({ kind: 'baseline', cmd, weight: weightOf(cmd, pureCmd(cmd)) + 1 })),
    ...vetted.map(({ v }, i): Job => ({ kind: 'mutant', i, weight: 'status' in v ? -1 : weightOf(v.test, schemataMask[i] === true) })),
  ].toSorted((a, b) => b.weight - a.weight);
  const baseline = new Map<string, { green: boolean; harness: HarnessVerdict; r: RunResult }>();
  const ran = new Map<number, Result>();
  await mapBounded(queue, jobs, async (job) => {
    if (job.kind === 'baseline') {
      const m = firstOf(job.cmd);
      const ms = m ? timeoutMs(m) : timeoutSec * 1000;
      // Baselines get a private TMPDIR under work too, so a child cache (e.g. gates v2-cache) never leaks into the caller TMPDIR.
      const btmp = join(work, `b${commands.indexOf(job.cmd)}`);
      mkdirSync(btmp, { recursive: true });
      const benv = { ...env, TMPDIR: btmp };
      const r = pureCmd(job.cmd)
        ? await runCmd(job.cmd, { cwd: repo, env: benv, timeoutMs: ms })
        : await inClone((dir) => runCmd(job.cmd, { cwd: dir, env: benv, timeoutMs: ms }));
      const harness = harnessVerdict(job.cmd, r.out);
      baseline.set(job.cmd, { green: r.status === 0 && !r.timedOut && !r.error && harness.ok, harness, r });
      return;
    }
    const { m, v } = vetted[job.i] ?? { m: undefined, v: undefined };
    if (!m || !v) return;
    if ('status' in v) { ran.set(job.i, { m, status: v.status, reason: v.reason }); return; }
    const rel = relative(repo, v.abs);
    const mtmp = join(work, `t${job.i}`);
    mkdirSync(mtmp, { recursive: true });
    const mutEnv = { ...env, SISO_ACH_MUTANT_ID: m.id, TMPDIR: mtmp };
    const runClone = (cmd: string, fastKill: boolean): Promise<RunResult> => inClone((dir) => {
      writeMutatedFile(join(dir, rel), v.mutated);
      return runCmd(cmd, {
        cwd: dir, env: mutEnv, timeoutMs: timeoutMs(m),
        ...(fastKill ? { stopOnMatch: FAST_KILL, abortOnMatch: INFRA } : {}),
      });
    });
    if (m.equivalent === true) {
      const eqCmd = String(m.equivalenceTest);
      const e = await runClone(eqCmd, false);
      const h = harnessVerdict(eqCmd, e.out);
      const proven = e.status === 0 && !e.timedOut && !e.error && h.ok;
      ran.set(job.i, { m, status: proven ? 'EQUIVALENT' : 'STALE', reason: proven ? 'equivalenceTest passed with the mutant applied' : `equivalenceTest did not prove equivalence (${e.status === 0 ? h.reason : `exit ${e.timedOut ? 'timeout' : String(e.status)}`})`, tail: proven ? '' : tail(e.out) });
      return;
    }
    let r: RunResult;
    if (schemataMask[job.i] === true) {
      const patchFile = join(work, `p${job.i}.json`);
      const hitFile = join(work, `h${job.i}.hit`);
      writeFileSync(patchFile, JSON.stringify(buildSchemataPatch(v.abs, v.mutated, hitFile)));
      const childEnv = schemataEnv(mutEnv, patchFile);
      r = await runCmd(v.test, { cwd: repo, env: childEnv, timeoutMs: timeoutMs(m), stopOnMatch: FAST_KILL, abortOnMatch: INFRA });
      if (mode === 'auto' && r.status === 0 && !existsSync(hitFile)) r = await runClone(v.test, true);
    } else {
      r = await runClone(v.test, true);
    }
    const [status, reason] = classify(r);
    ran.set(job.i, { m, status, reason, exit: r.timedOut ? 'timeout' : r.status ?? r.signal ?? r.error, durationMs: r.durationMs, tail: status === 'KILLED' ? '' : tail(r.out) });
  });
  // A mutant's verdict counts only when its test command was green on the unmutated copy.
  for (const [i, { m, v }] of vetted.entries()) {
    const got = ran.get(i);
    if (!got) continue;
    const base = 'status' in v || m.equivalent === true ? undefined : baseline.get(v.test);
    if (base && !base.green) {
      const why = base.r.status === 0 && !base.harness.ok ? base.harness.reason : `exit ${base.r.timedOut ? 'timeout' : String(base.r.status ?? base.r.signal ?? base.r.error)}`;
      results.push({ m, status: 'ERROR', reason: `baseline not green on the unmutated copy (${why})`, tail: failTail(base.r.out) });
    } else results.push(got);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

for (const [f, h] of liveBefore) {
  if (!existsSync(f) || sha256(readFileSync(f)) !== h) {
    console.error(`siso-ach-mutate: LIVE TREE CHANGED during the run: ${relative(repo, f)}. Refusing to write a ledger.`);
    process.exit(1);
  }
}

const SCORED: ReadonlySet<Status> = new Set<Status>(['KILLED', 'SURVIVED', 'ERROR', 'STALE']);
const rows = results.map((r) => {
  const tier = typeof r.m.tier === 'string' ? r.m.tier : null;
  const inv = typeof r.m.invariant === 'string' ? invById.get(r.m.invariant) : undefined;
  const row = {
    id: r.m.id, invariant: inv?.id ?? null, module: inv?.module ?? null, file: r.m.file ?? null, test: r.m.test ?? null, tier,
    status: r.status, killedBy: r.status === 'KILLED' ? { test: r.m.test, tier } : null, reason: r.reason,
    exit: r.exit ?? null, durationMs: r.durationMs ?? null,
  };
  const equivalence = r.m.equivalent === true ? { equivalent: true, equivalenceTest: r.m.equivalenceTest ?? null, targetHash: r.m.targetHash ?? null } : {};
  return Object.assign(row, equivalence, r.tail ? { tail: r.tail } : {});
});
const ids = (pred: (row: (typeof rows)[number]) => boolean): string[] => rows.filter(pred).map((r) => r.id);
const K = ids(killCounts);
const invRows = invariants.map((inv) => {
  const mine = rows.filter((r) => r.invariant === inv.id);
  return { id: inv.id, module: inv.module ?? null, harm: inv.harm ?? 1, scored: mine.filter((r) => SCORED.has(r.status)).length, killed: mine.filter(killCounts).map((r) => r.id) };
});
const ledger = {
  schema: 'siso.mutants-ledger/2',
  tree: str('tree') ?? null,
  inputs: { sha256: inputsSha, files: liveBefore.size },
  only,
  K,
  survived: ids((r) => r.status === 'SURVIVED'),
  error: ids((r) => r.status === 'ERROR'),
  stale: ids((r) => r.status === 'STALE'),
  fakeKilled: ids((r) => r.status === 'KILLED' && !killCounts(r)),
  equivalent: ids((r) => r.status === 'EQUIVALENT'),
  rejected: ids((r) => r.status === 'REJECTED'),
  invariants: invRows,
  uncovered: invRows.filter((r) => r.scored === 0).map((r) => r.id),
  mutants: rows,
};
const scored = rows.filter((r) => SCORED.has(r.status));
const ok = scored.length > 0 && scored.every(killCounts);

const out = str('out') ?? 'mutants-ledger.json';
if (out !== '-') writeFileSync(resolve(out), `${JSON.stringify(ledger, null, 2)}\n`);
if (opt['json'] === true) console.log(JSON.stringify(ledger, null, 2));
else {
  for (const r of rows) console.log(`${r.status.padEnd(10)} ${r.id} [${String(r.invariant)}] ${r.reason}${r.tail ? `\n${r.tail.replace(/^/gm, '           ')}` : ''}`);
  console.log(`K=${K.length} of ${scored.length} scored (${ledger.rejected.length} rejected, ${ledger.fakeKilled.length} fake-tier kills not counted); uncovered invariants: ${ledger.uncovered.join(', ') || 'none'}`);
  console.log(ok ? 'ACH: ALL KILLED' : 'ACH: NOT ALL KILLED');
}
process.exitCode = ok ? 0 : 1;
