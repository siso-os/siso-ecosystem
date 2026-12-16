// The crucible: the unified engine run read-only against a real product checkout ($CRUCIBLE_REPO), as a fresh process
// each time. Proves: cold CPU time (user + system of the engine and every process it waits on, from bash `times`) <= its
// budget, so a loaded box cannot fail it and a planted 6 s busy loop cannot pass it (wall time is recorded, never asserted), layout coverage >= 95% under the preset, a second run from the generated
// baseline exits 0, every discovered migration is linted, and a planted SET NOT NULL turns the migrations gate red. The
// preset is test/crucible/preset.json (generic shapes, no product words) unless $CRUCIBLE_CONFIG names a private one. The
// baseline lives only in a temp dir and is removed after; the checkout's git status is compared before and after, so
// a write into it fails the run. An unset $CRUCIBLE_REPO is a failure, never a skip. The v1 gates run with a baseline
// (--no-v2): v2 has no baseline and is the stamped repo's own T3 floor, not a legacy tree's.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { GATE_IDS } from '../../packages/gates/index.ts';
import { ENGINE_ROOT } from '../../packages/gates/report.ts';

const CLI = join(ENGINE_ROOT, 'packages/gates/bin/siso-gates.ts');
const REPO = process.env['CRUCIBLE_REPO'] ?? '';
const CONFIG = process.env['CRUCIBLE_CONFIG'] ?? join(ENGINE_ROOT, 'test/crucible/preset.json');
const RECEIPT = join(ENGINE_ROOT, '.out/crucible/CRUCIBLE-RECEIPT.json');
const TODAY = '2026-12-09';
/** CPU budget (user + system, all threads and waited-for children) for one cold engine run. Measured 5.1-5.6 s on the reference
 *  product (.out/crucible/CRUCIBLE-RECEIPT.json run1.cpuMs), so a planted 6 s busy loop lands over it with room either side. */
const CPU_CAP_MS = 8_000;
const BURN_MS = 6_000;

interface Json {
  exitCode: number;
  regressions: { gate: string; rule: string; file: string; line: number; fix: string; see: string }[];
  counts: Record<string, number>;
  baselined: number;
  frozen: { files: number; skipped: number };
  metrics: Record<string, Record<string, number | string | null>>;
  timings: { scanMs: number; gatesMs: number; totalMs: number; workers: number; perGate: { gate: string; ms: number }[] };
}

let tmp = '';
// GIT_OPTIONAL_LOCKS=0: `git status` must not refresh the checkout's index (a write into a repo this test only reads).
const git = (...args: string[]): string => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
let statusBefore = '';
const receipt: Record<string, unknown> = {};

/** CPU milliseconds from bash's `times` (its second line: user and system of every child it waited on, threads included). */
function cpuFromTimes(stderr: string): number {
  const m = /(\d+)m([\d.]+)s (\d+)m([\d.]+)s\s*$/.exec(stderr.trimEnd());
  assert.ok(m, `no \`times\` line in: ${stderr.slice(-200)}`);
  return Math.round((Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) * 60 + Number(m[4])) * 1000);
}
// One 6 s loop in the top process only: worker threads and child node processes inherit --import, so the plant consumes its
// one-shot CRUCIBLE_BURN flag before anything is spawned.
const BURN = `data:text/javascript,${encodeURIComponent(`import { isMainThread } from 'node:worker_threads'; if (isMainThread && process.env.CRUCIBLE_BURN === '1') { delete process.env.CRUCIBLE_BURN; const cpu = () => { const c = process.cpuUsage(); return c.user + c.system; }; const end = cpu() + ${BURN_MS * 1000}; while (cpu() < end) {} }`)}`;

function engine(args: string[], burn = false): { ms: number; cpuMs: number; status: number | null; json: Json; load: number[] } {
  const load = loadavg().map((x) => Math.round(x * 100) / 100);
  const t0 = performance.now();
  const argv = [process.execPath, ...(burn ? ['--import', BURN] : []), CLI, 'check', '--config', CONFIG, '--json', '--today', TODAY, '--no-v2', ...args];
  const r = spawnSync('bash', ['-c', '"$@"; s=$?; times >&2; exit $s', 'crucible', ...argv], { encoding: 'utf8', maxBuffer: 256 << 20, env: { ...process.env, LC_ALL: 'C', ...(burn ? { CRUCIBLE_BURN: '1' } : {}) } });
  const ms = Math.round(performance.now() - t0);
  assert.ok(r.stdout, `engine printed nothing: ${r.stderr}`);
  const json: unknown = JSON.parse(r.stdout);
  assert.ok(typeof json === 'object' && json !== null && 'regressions' in json, 'the engine answered in its JSON shape');
  return { ms, cpuMs: cpuFromTimes(r.stderr), status: r.status, json: json as Json, load };
}

/** The folder with the most migrations (the plant goes there), its files, and the number width it uses. */
function busiestMigrations(): { dir: string; files: string[]; next: string } {
  const by = new Map<string, string[]>();
  for (const p of git('ls-files', '*.sql').split('\n').filter(Boolean)) {
    const d = posix.dirname(p);
    if (d.split('/').includes('migrations')) by.set(d, [...(by.get(d) ?? []), posix.basename(p)]);
  }
  const [dir, files] = [...by].toSorted((a, b) => b[1].length - a[1].length)[0] ?? ['', []];
  assert.ok(dir, `${REPO} has no migrations folder: the crucible needs a product checkout with migrations`);
  const nums = files.map((f) => /^(\d+)_/.exec(f)?.[1]).filter((n): n is string => n !== undefined);
  const width = Math.max(4, ...nums.map((n) => n.length));
  const top = nums.reduce((m, n) => (BigInt(n) > m ? BigInt(n) : m), 0n);
  return { dir, files, next: String(top + 1n).padStart(width, '0') };
}

before(() => {
  assert.ok(REPO, 'set CRUCIBLE_REPO to a product git checkout (read-only); the crucible never skips');
  assert.ok(statSync(REPO).isDirectory(), `CRUCIBLE_REPO ${REPO} is not a directory`);
  tmp = mkdtempSync(join(tmpdir(), 'bedrock-crucible-'));
  statusBefore = git('status', '--porcelain=v1', '-uall');
  receipt['repo'] = { head: git('rev-parse', 'HEAD').trim(), statusLinesBefore: statusBefore.split('\n').filter(Boolean).length, preset: CONFIG.startsWith(ENGINE_ROOT) ? 'test/crucible/preset.json' : 'private ($CRUCIBLE_CONFIG)' };
  receipt['machine'] = { node: process.version, cpus: cpus().length, platform: process.platform };
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  receipt['tmpRemoved'] = true;
  receipt['writtenAt'] = new Date().toISOString();
  mkdirSync(dirname(RECEIPT), { recursive: true });
  writeFileSync(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
});

let run1: ReturnType<typeof engine>;

test(`run 1: cold, fresh process, all ${GATE_IDS.length} gates on the real checkout in <= ${CPU_CAP_MS / 1000} s of CPU; the baseline is written only in a temp dir`, () => {
  const baseline = join(tmp, 'baseline');
  run1 = engine(['--root', REPO, '--baseline', baseline, '--init-baseline']);
  const files = readdirSync(baseline).toSorted();
  receipt['run1'] = { cpuMs: run1.cpuMs, cpuBudgetMs: CPU_CAP_MS, wallMs: run1.ms, loadAvgAtStart: run1.load, exit: run1.status, engineTimings: run1.json.timings, errorFindingsBaselined: run1.json.regressions.length, countsPerGate: run1.json.counts, frozen: run1.json.frozen };
  assert.equal(run1.status, 0, 'init-baseline run exits 0');
  assert.equal(files.length, GATE_IDS.length, 'one baseline file per gate');
  assert.ok(run1.cpuMs <= CPU_CAP_MS, `cold CPU ${run1.cpuMs} ms > ${CPU_CAP_MS} ms (wall ${run1.ms} ms, load average ${run1.load.join(', ')})`);
});

test(`the CPU budget has teeth: the same run with a planted ${BURN_MS / 1000} s busy loop is over it`, () => {
  const burnt = engine(['--root', REPO, '--baseline', join(tmp, 'baseline')], true);
  receipt['plantedBurn'] = { cpuMs: burnt.cpuMs, wallMs: burnt.ms, burnMs: BURN_MS };
  assert.ok(burnt.cpuMs >= BURN_MS, `the burn was not measured: ${burnt.cpuMs} ms`);
  assert.ok(burnt.cpuMs > CPU_CAP_MS, `a ${BURN_MS} ms busy loop stayed inside the budget (${burnt.cpuMs} ms)`);
});

test('layout coverage: the slice rule sees >= 95% of the TS/JS source files, with imports resolved', () => {
  const m = run1.json.metrics['slice-layout'] ?? {};
  receipt['layout'] = m;
  assert.ok(Number(m['sourceFiles']) >= 100, `source files ${m['sourceFiles']}: the crucible wants a real product, not a toy`);
  assert.ok(Number(m['coveragePct']) >= 95, `coverage ${m['coveragePct']}%`);
  assert.ok(Number(m['resolvedEdges']) > Number(m['sourceFiles']), 'package, alias and relative imports are resolved, not skipped');
});

test('run 2: the same tree against the generated baseline exits 0 with 0 regressions', () => {
  const run2 = engine(['--root', REPO, '--baseline', join(tmp, 'baseline')]);
  receipt['run2'] = { cpuMs: run2.cpuMs, wallMs: run2.ms, loadAvgAtStart: run2.load, exit: run2.status, regressions: run2.json.regressions.length, baselined: run2.json.baselined, engineTimings: run2.json.timings };
  assert.equal(run2.json.regressions.length, 0);
  assert.equal(run2.status, 0);
  assert.ok(run2.cpuMs <= CPU_CAP_MS, `second run ${run2.cpuMs} ms of CPU (wall ${run2.ms} ms)`);
});

test('migrations: every discovered migration is linted, and a planted SET NOT NULL is red', () => {
  const m = run1.json.metrics['migrations-forward'] ?? {};
  assert.ok(Number(m['migrations']) > 0, 'migrations discovered');
  assert.equal(m['linted'], m['migrations']);
  const busy = busiestMigrations();
  const plant = join(tmp, 'plant');
  cpSync(join(REPO, busy.dir), join(plant, busy.dir), { recursive: true });
  const control = engine(['--root', plant, '--only', 'migrations-forward', '--baseline', join(tmp, 'baseline'), '--workers', '0']);
  assert.equal(control.status, 0, 'the unplanted copy is green against the baseline');
  const planted = `${busy.dir}/${busy.next}_crucible_planted_kind_required.sql`;
  writeFileSync(join(plant, planted), "-- planted by the crucible: N-1 inserts that omit kind now fail\nSET lock_timeout = '3s';\nSET statement_timeout = '60s';\nalter table crucible_planted.events alter column kind set not null;\n");
  const red = engine(['--root', plant, '--only', 'migrations-forward', '--baseline', join(tmp, 'baseline'), '--workers', '0']);
  receipt['migrations'] = { ...m, plantedFolderFiles: busy.files.length, planted: { controlExit: control.status, plantedExit: red.status, regressions: red.json.regressions.map((f) => `${f.rule}@${f.line}`) } };
  assert.equal(red.status, 1);
  assert.deepEqual(red.json.regressions.map((f) => `${f.file}:${f.line} ${f.rule}`), [`${planted}:4 migrations/set-not-null`]);
  assert.match(red.json.regressions[0]?.fix ?? '', /NOT VALID/);
});

test('the checkout is untouched: git status is identical before and after every run', () => {
  const statusAfter = git('status', '--porcelain=v1', '-uall');
  receipt['repoUntouched'] = statusAfter === statusBefore;
  assert.equal(statusAfter, statusBefore);
});
