#!/usr/bin/env node
// siso-pass-k: the suite is green only if it is green k times in a row with a clean node:test summary each time.
//   siso-pass-k.ts [--repo .] [--k 3] [--cmd "<test command>"] [--shard i/n] [--parallel] [--tree SHA] [--out FILE] [--json]
//   siso-pass-k.ts --merge f1,f2,f3 [--k 3] [--tree SHA] [--out FILE] [--json]
// --parallel runs the k attempts side by side, each in its own `git clone --shared` of HEAD (node_modules linked), so
// PASS^k costs about one run of wall time on a box with the cores; the work tree must be clean (a clone is HEAD only).
// --merge combines k separate single-run siso.pass-k/1 receipts (e.g. from parallel CI matrix VMs) fail-closed.
// --shard i/n hands the command one share of the suite (`siso-test --shard`), and the receipt names it: --merge counts a run
// only when every share 1/n..n/n ran it, so k whole runs need k receipts of each share.
// The command defaults to package.json's `test` script. Writes { schema, tree, ok, k, cmd, shard?, runs: [{ exit, ok, reason,
// tests }], quarantine: [] }, the pass-k.json receipt packages/scar-promote/flywheel/bin/siso-next-work.ts reads. No retries: a red run is red.
// Exit: 0 PASS^k, 1 a run was red or not a clean GREEN, 2 bad usage.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseShard, readJsonFile } from '../../contract/contract.api.ts';
import { harnessVerdict } from '../lib/harness.ts';
import { runCmd, tail } from '../lib/run.ts';

const usage = (m: string): never => { console.error(`siso-pass-k: ${m}`); process.exit(2); };
let v: { repo?: string; k?: string; cmd?: string; parallel?: boolean; shard?: string; merge?: string; tree?: string; out?: string; json?: boolean } = {};
try {
  const str = { type: 'string' } as const;
  v = parseArgs({
    options: { repo: str, k: str, cmd: str, parallel: { type: 'boolean' }, shard: str, merge: str, tree: str, out: str, json: { type: 'boolean' } },
  }).values;
} catch (e) { usage(String(e)); }
const repo = resolve(v.repo ?? '.');
const k = Number(v.k ?? 3);
if (!Number.isInteger(k) || k < 1 || k > 100) usage('--k takes 1..100');
if (v.shard !== undefined && (v.merge !== undefined || parseShard(v.shard) === null)) usage('--shard takes i/n with 1 <= i <= n, and not with --merge');

type Run = { exit: number | null; ok: boolean; reason: string; tests: number | null };

function emitReceipt(tree: string | null, ok: boolean, wantK: number, cmd: string, runs: readonly Run[], quarantine: readonly unknown[]): never {
  const body = { schema: 'siso.pass-k/1', tree, ok, k: wantK, cmd, ...(v.shard === undefined ? {} : { shard: v.shard }), runs, quarantine };
  const text = `${JSON.stringify(body, null, 1)}\n`;
  if (v.out) { mkdirSync(dirname(resolve(v.out)), { recursive: true }); writeFileSync(resolve(v.out), text); }
  if (v.json) process.stdout.write(text);
  else console.log(`${ok ? 'PASS' : 'FAIL'}^${wantK}: ${runs.length} run(s) of "${cmd}"`);
  process.exit(ok ? 0 : 1);
}

/** The whole runs in one-share receipts: run r is the r-th receipt of every share 1/n..n/n. Null when a share is missing, or
 *  has more or fewer runs than another. */
function wholeRuns(parts: ReadonlyMap<string, readonly Run[]>): Run[] | null {
  const n = parseShard([...parts.keys()][0] ?? '')?.count ?? 0;
  const shares = Array.from({ length: n }, (_, i) => parts.get(`${i + 1}/${n}`));
  const first = shares[0];
  if (first === undefined || shares.length !== parts.size || shares.some((s) => s?.length !== first.length)) return null;
  return first.map((_, r) => {
    const run = shares.flatMap((s) => s?.[r] ?? []), red = run.find((x) => !x.ok);
    return { exit: red ? red.exit : 0, ok: !red, reason: red?.reason ?? `green in ${n} shares`, tests: run.reduce((sum, x) => sum + (x.tests ?? 0), 0) };
  });
}

if (v.merge !== undefined) {
  const paths = v.merge.split(',').map((p) => p.trim()).filter(Boolean);
  if (paths.length === 0) usage('--merge requires a comma-separated list of siso.pass-k/1 files');
  if (new Set(paths.map((p) => resolve(p))).size !== paths.length) usage('--merge names a receipt twice: one run would count as two');
  let mergedRuns: Run[] = [];
  const parts = new Map<string, Run[]>();
  const mergedQuarantine: unknown[] = [];
  let commonTree: string | null | undefined = v.tree, commonCmd = v.cmd;
  let valid = true;
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) { console.error(`siso-pass-k: --merge missing receipt ${p}`); valid = false; continue; }
    let doc: unknown;
    try { doc = readJsonFile(abs); } catch { console.error(`siso-pass-k: --merge unreadable JSON ${p}`); valid = false; continue; }
    if (!isRecord(doc) || doc['schema'] !== 'siso.pass-k/1' || !Array.isArray(doc['runs']) || typeof doc['cmd'] !== 'string') {
      console.error(`siso-pass-k: --merge invalid receipt ${p}`); valid = false; continue;
    }
    const rTree = typeof doc['tree'] === 'string' ? doc['tree'] : null;
    if (commonTree === undefined) commonTree = rTree;
    if (rTree !== commonTree) { console.error(`siso-pass-k: --merge tree mismatch in ${p}: ${String(rTree)} !== ${String(commonTree)}`); valid = false; }
    commonCmd ??= doc['cmd'];
    if (doc['cmd'] !== commonCmd) { console.error(`siso-pass-k: --merge cmd mismatch in ${p}`); valid = false; }
    if (doc['ok'] !== true) valid = false;
    if (Array.isArray(doc['quarantine'])) mergedQuarantine.push(...doc['quarantine']);
    const share = doc['shard'] === undefined ? mergedRuns : typeof doc['shard'] === 'string' ? parts.get(doc['shard']) ?? [] : null;
    if (share === null) { console.error(`siso-pass-k: --merge invalid shard in ${p}`); valid = false; continue; }
    if (typeof doc['shard'] === 'string') parts.set(doc['shard'], share);
    for (const r of doc['runs']) {
      if (!isRecord(r) || typeof r['ok'] !== 'boolean' || typeof r['reason'] !== 'string') { valid = false; continue; }
      const exit = typeof r['exit'] === 'number' || r['exit'] === null ? r['exit'] : null;
      const tests = typeof r['tests'] === 'number' || r['tests'] === null ? r['tests'] : null;
      const runOk = r['ok'] === true && exit === 0 && (tests ?? 0) > 0;
      if (!runOk) valid = false;
      share.push({ exit, ok: runOk, reason: r['reason'], tests });
    }
  }
  if (parts.size > 0) {
    const whole = mergedRuns.length === 0 ? wholeRuns(parts) : null;
    if (whole === null) {
      const got = [...parts].map(([s, r]) => `${s} x${r.length}`).join(', ');
      console.error(`siso-pass-k: --merge shares do not add up to whole runs: ${got}`);
      valid = false;
    }
    mergedRuns = whole ?? [...mergedRuns, ...[...parts.values()].flat()];
  }
  const ok = valid && mergedRuns.length === k && mergedRuns.every((r) => r.ok);
  emitReceipt(commonTree ?? null, ok, k, commonCmd || '(merged)', mergedRuns, mergedQuarantine);
}

const pkg = readJsonFile(join(repo, 'package.json')) as { scripts?: Record<string, string> };
const cmd = v.cmd ?? pkg.scripts?.['test:cold'] ?? pkg.scripts?.['test'] ?? usage('no --cmd and no package.json test script');
const attempt = async (i: number, cwd: string): Promise<Run> => {
  const r = await runCmd(v.shard === undefined ? cmd : `${cmd} --shard ${v.shard}`, { cwd, timeoutMs: 1_800_000 });
  const h = harnessVerdict(cmd, r.out);
  const run = { exit: r.status, ok: r.status === 0 && h.ok, reason: r.status === 0 ? h.reason : `exit ${String(r.status)}`, tests: h.counts?.tests ?? null };
  console.error(`siso-pass-k: run ${i + 1}/${k}: ${run.ok ? 'GREEN' : 'RED'} (${run.reason})`);
  if (!run.ok) {
    const red = r.out.split('\n').filter((l) => /^(?:FAIL\s|\s+x\s|\s*not ok\s|✖\s)/.test(l)).slice(0, 40).join('\n');
    if (red) console.error(red);
    const snippet = tail(r.out, 25);
    if (snippet) console.error(snippet);
  }
  return run;
};
const inClone = async (i: number): Promise<Run> => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-pass-k-'));
  try {
    const c = spawnSync('git', ['clone', '-q', '--shared', repo, dir], { encoding: 'utf8' });
    if (c.status !== 0) return { exit: c.status, ok: false, reason: `clone failed: ${c.stderr.trim()}`, tests: null };
    if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir');
    return await attempt(i, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const dirty = spawnSync('git', ['status', '--porcelain', '--', '.', ':!node_modules'], { cwd: repo, encoding: 'utf8' }); // a linked node_modules is not an edit
if (v.parallel && (dirty.status !== 0 || dirty.stdout.trim())) usage('--parallel runs clones of HEAD: needs a git repo with a clean work tree');
const runs: Run[] = [];
if (v.parallel) runs.push(...await mapBounded(Array.from({ length: k }, (_, i) => i), k, inClone));
else for (let i = 0; i < k && runs.every((x) => x.ok); i++) runs.push(await attempt(i, repo));
const ok = runs.length === k && runs.every((r) => r.ok);
emitReceipt(v.tree ?? null, ok, k, cmd, runs, []);
