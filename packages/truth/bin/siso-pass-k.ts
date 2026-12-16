#!/usr/bin/env node
// siso-pass-k: the suite is green only if it is green k times in a row with a clean node:test summary each time.
//   siso-pass-k.ts [--repo .] [--k 3] [--cmd "<test command>"] [--parallel] [--tree SHA] [--out FILE] [--json]
// --parallel runs the k attempts side by side, each in its own `git clone --shared` of HEAD (node_modules linked), so
// PASS^k costs about one run of wall time on a box with the cores; the work tree must be clean (a clone is HEAD only).
// The command defaults to package.json's `test` script. Writes { schema, tree, ok, k, runs: [{ exit, ok, reason, tests }],
// quarantine: [] }, the pass-k.json receipt packages/flywheel/bin/siso-next-work.ts reads. No retries: a red run is red.
// Exit: 0 PASS^k, 1 a run was red or not a clean GREEN, 2 bad usage.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { mapBounded, readJsonFile } from '../../contract/contract.api.ts';
import { harnessVerdict } from '../lib/harness.ts';
import { runCmd, tail } from '../lib/run.ts';

const usage = (m: string): never => { console.error(`siso-pass-k: ${m}`); process.exit(2); };
let v: { repo?: string; k?: string; cmd?: string; parallel?: boolean; tree?: string; out?: string; json?: boolean } = {};
try {
  const str = { type: 'string' } as const;
  v = parseArgs({ options: { repo: str, k: str, cmd: str, parallel: { type: 'boolean' }, tree: str, out: str, json: { type: 'boolean' } } }).values;
} catch (e) { usage(String(e)); }
const repo = resolve(v.repo ?? '.');
const k = Number(v.k ?? 3);
if (!Number.isInteger(k) || k < 1 || k > 100) usage('--k takes 1..100');
const pkg = readJsonFile(join(repo, 'package.json')) as { scripts?: Record<string, string> };
const cmd = v.cmd ?? pkg.scripts?.['test:cold'] ?? pkg.scripts?.['test'] ?? usage('no --cmd and no package.json test script');

type Run = { exit: number | null; ok: boolean; reason: string; tests: number | null };
const attempt = async (i: number, cwd: string): Promise<Run> => {
  const r = await runCmd(cmd, { cwd, timeoutMs: 1_800_000 });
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
const body = { schema: 'siso.pass-k/1', tree: v.tree ?? null, ok, k, cmd, runs, quarantine: [] };
const text = `${JSON.stringify(body, null, 1)}\n`;
if (v.out) { mkdirSync(dirname(resolve(v.out)), { recursive: true }); writeFileSync(resolve(v.out), text); }
if (v.json) process.stdout.write(text);
else console.log(`${ok ? 'PASS' : 'FAIL'}^${k}: ${runs.length} run(s) of "${cmd}"`);
process.exit(ok ? 0 : 1);
