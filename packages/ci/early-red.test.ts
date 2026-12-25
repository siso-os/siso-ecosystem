// Real child processes throughout: what early-red promises is about processes that fail, hang and refuse to die.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { earlyRedMain, runEarlyRed } from './early-red.ts';

interface Result {
  readonly id: string; readonly status: string; readonly code: number | null; readonly signal: string | null;
  readonly ms: number; readonly output: string; readonly eigPerMs: number;
}
interface Report {
  readonly schema: string; readonly ok: boolean; readonly firstRedId: string | null; readonly firstRedMs: number | null;
  readonly wallMs: number; readonly savedEstimatedMs: number; readonly results: readonly Result[];
}
interface Row {
  readonly id: string; readonly js: string; readonly durationMs?: number; readonly failures?: number; readonly runs?: number;
  readonly touchedFiles?: readonly string[];
}
interface Ran { readonly exit: number; readonly out: string; readonly err: string }
interface Bench {
  readonly dir: string;
  readonly spec: (rows: readonly Row[]) => void;
  readonly run: (...args: string[]) => Promise<Ran>;
  readonly json: (...args: string[]) => Promise<Report>;
}

const HANGS = 'setInterval(() => {}, 60000);';
const waitFor = (file: string, then: string): string =>
  `{ const t = setInterval(() => { if (require('fs').existsSync('${file}')) { clearInterval(t); ${then} } }, 5); }`;
const touch = (file: string): string => `require('fs').writeFileSync('${file}', '');`;

function setup(t: TestContext): Bench {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-early-red-')));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const run = async (...args: string[]): Promise<Ran> => {
    let out = '', err = '';
    const exit = await earlyRedMain(args, dir, (s) => { out += s; }, (s) => { err += s; });
    return { exit, out, err };
  };
  return {
    dir, run,
    spec: (rows) => {
      for (const r of rows) writeFileSync(join(dir, `${r.id}.cjs`), r.js);
      const tasks = rows.map((r) => ({ ...r, js: undefined, cmd: `"${process.execPath}" ${r.id}.cjs` }));
      writeFileSync(join(dir, 'tasks.json'), JSON.stringify(tasks));
    },
    json: async (...args) => {
      const r = await run('--json', ...args);
      const report = parseJson(r.out) as Report;
      assert.equal(r.err, '');
      assert.equal(r.exit, report.ok ? 0 : 1, 'the exit code and the report agree');
      return report;
    },
  };
}
const by = (report: { readonly results: readonly Result[] }, id: string): Result => {
  const r = report.results.find((x) => x.id === id);
  assert.ok(r, `no result for ${id}`);
  return r;
};

test('the likeliest failure runs first and everything after it is skipped, never passed', async (t) => {
  const { spec, json } = setup(t);
  spec([
    { id: 'slow', js: '', durationMs: 60_000, runs: 50 },
    { id: 'red', js: 'console.log("to stdout"); console.error("to stderr"); process.exitCode = 3;', durationMs: 200, failures: 5, runs: 10 },
    { id: 'unknown', js: '' },
  ]);
  const started = performance.now();
  const r = await json('--spec', 'tasks.json');
  assert.equal(r.schema, 'siso.early-red/1');
  assert.equal(r.ok, false);
  assert.equal(r.firstRedId, 'red');
  assert.deepEqual(r.results.map((x) => [x.id, x.status, x.code]), [['red', 'fail', 3], ['unknown', 'skipped', null], ['slow', 'skipped', null]]);
  assert.match(by(r, 'red').output, /to stdout/);
  assert.match(by(r, 'red').output, /to stderr/);
  assert.equal(r.savedEstimatedMs, 61_000, 'a check without a duration counts as a second');
  assert.equal(by(r, 'red').eigPerMs, 6 / 21 / 200);
  assert.ok(r.firstRedMs !== null && r.firstRedMs > 0 && r.firstRedMs <= r.wallMs && r.wallMs <= performance.now() - started + 1);
  assert.ok(by(r, 'red').ms > 0 && by(r, 'red').ms <= r.wallMs);
});

test('all green: exit 0, nothing saved, and each check ran in the given folder on UTC', async (t) => {
  const { dir, spec, json, run } = setup(t);
  spec([{ id: 'a', js: 'console.log(process.cwd(), process.env.TZ)' }, { id: 'b', js: 'process.stdin.resume()' }]);
  const r = await json('--spec', 'tasks.json', '--concurrency', '2');
  assert.deepEqual([r.ok, r.firstRedId, r.firstRedMs, r.savedEstimatedMs], [true, null, null, 0]);
  assert.equal(by(r, 'a').output, `${dir} UTC\n`);
  const text = await run('--spec=tasks.json');
  assert.equal(text.exit, 0);
  assert.match(text.out, /^early-red: pass +\d+ ms {2}a\nearly-red: pass +\d+ ms {2}b\nearly-red: GREEN \(2 passed in \d+ ms\)\n$/);
});

test('--concurrency N runs N at once: two checks that wait for each other both pass', async (t) => {
  const { spec, json } = setup(t);
  spec([{ id: 'a', js: touch('a') + waitFor('b', '') }, { id: 'b', js: touch('b') + waitFor('a', '') }]);
  assert.equal((await json('--spec', 'tasks.json', '--concurrency', '2')).ok, true);
});

test('a failure stops the checks already running, with SIGKILL for one that ignores SIGTERM', async (t) => {
  const { spec, json } = setup(t);
  spec([
    { id: 'red', js: waitFor('polite', waitFor('deaf', 'process.exit(7)')), durationMs: 1 },
    { id: 'polite', js: touch('polite') + HANGS, durationMs: 70_000 },
    { id: 'deaf', js: `process.on('SIGTERM', () => {}); ${touch('deaf')}${HANGS}`, durationMs: 80_000 },
  ]);
  const r = await json('--spec', 'tasks.json', '--concurrency', '3');
  assert.deepEqual([by(r, 'red').status, by(r, 'polite').status, by(r, 'deaf').status], ['fail', 'cancelled', 'cancelled']);
  assert.deepEqual([by(r, 'red').code, by(r, 'red').output], [7, '']);
  assert.deepEqual([by(r, 'polite').signal, by(r, 'deaf').signal], ['SIGTERM', 'SIGKILL']);
  assert.equal(r.savedEstimatedMs, 150_000 - by(r, 'polite').ms - by(r, 'deaf').ms, 'the time they did run is not saved');
});

test('--fail-fast-budget lets running checks finish inside it and stops the rest at its end', async (t) => {
  const { spec, json } = setup(t);
  spec([
    { id: 'red', js: waitFor('up', 'process.exit(1)'), durationMs: 1 },
    { id: 'finishes', js: touch('up') + waitFor('up', 'setTimeout(() => {}, 300)'), durationMs: 2 },
    { id: 'queued', js: '', durationMs: 90_000 },
  ]);
  const inside = await json('--spec', 'tasks.json', '--concurrency', '2', '--fail-fast-budget', '60000');
  assert.deepEqual(inside.results.map((x) => x.status), ['fail', 'pass', 'skipped']);
  assert.equal(inside.ok, false);

  spec([{ id: 'red', js: 'process.exit(1)', durationMs: 1 }, { id: 'hangs', js: HANGS }]);
  const over = await json('--spec', 'tasks.json', '--concurrency', '2', '--fail-fast-budget', '400');
  assert.equal(by(over, 'hangs').status, 'cancelled');
  assert.ok(over.firstRedMs !== null && over.wallMs - over.firstRedMs >= 390, `stopped ${over.wallMs} ms in, red at ${over.firstRedMs}`);
});

// Node's own spawn timeout is never cleared for a program that does not exist: that held the process for five minutes.
test('neither an unspent budget nor a program that does not exist keeps the process alive', (t) => {
  const { dir } = setup(t);
  const js = `import { earlyRedMain } from ${JSON.stringify(import.meta.resolve('./early-red.ts'))};
    process.exitCode = await earlyRedMain(['--cmd', 'no-such-program-anywhere', '--fail-fast-budget', '60000'], '.', () => {}, () => {});`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', js], { cwd: dir, timeout: 30_000, encoding: 'utf8' });
  assert.deepEqual([r.status, r.signal], [1, null], r.stderr);
});

test('a check that outlives its time limit is killed and fails', async (t) => {
  const { dir } = setup(t);
  const r = await runEarlyRed(
    [{ id: 'hangs', argv: [process.execPath, '-e', HANGS], durationMs: 1 }],
    { concurrency: 1, cwd: dir, failFastBudgetMs: 0, changedFiles: [], taskTimeoutMs: 100 },
  );
  assert.deepEqual([r.ok, r.results[0]?.status, r.results[0]?.signal], [false, 'fail', 'SIGKILL']);
});

test('the report for people names each failure and why', async (t) => {
  const { spec, run } = setup(t);
  spec([{ id: 'exits', js: 'console.log("broken invariant"); process.exitCode = 3;' }]);
  const exits = await run('--spec', 'tasks.json');
  assert.equal(exits.exit, 1);
  assert.match(exits.out, /^::error::early-red: exits FAILED \(exit 3, \d+ ms\)\nbroken invariant\nearly-red: fail +\d+ ms {2}exits\n/);
  assert.match(exits.out, /\nearly-red: RED first=exits at \d+ ms \(about 0 ms not run\)\n$/);
  spec([{ id: 'dies', js: 'process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000);' }]);
  assert.match((await run('--spec', 'tasks.json')).out, /dies FAILED \(killed by SIGKILL,/);
  const missing = await run('--cmd', 'no-such-program-anywhere');
  assert.equal(missing.exit, 1);
  assert.match(missing.out, /FAILED \(spawn no-such-program-anywhere ENOENT,/);
});

test('--changed and touchedFiles move a check to the front', async (t) => {
  const { spec, json } = setup(t);
  spec([{ id: 'other', js: '', durationMs: 900 }, { id: 'touches', js: '', touchedFiles: ['src/a.ts'] }]);
  assert.deepEqual((await json('--spec', 'tasks.json')).results.map((x) => x.id), ['other', 'touches']);
  assert.deepEqual((await json('--spec', 'tasks.json', '--changed', 'src/a.ts')).results.map((x) => x.id), ['touches', 'other']);
});

test('bad usage exits 2, says why on stderr, and runs nothing', async (t) => {
  const { dir, run } = setup(t);
  const specs: Record<string, string> = {
    'object.json': '{}', 'empty.json': '[]', 'no-cmd.json': '[{"id":"a"}]', 'no-id.json': '[{"cmd":"true"}]', 'text.json': '["true"]',
  };
  for (const [name, text] of Object.entries(specs)) writeFileSync(join(dir, name), text);
  const bad: readonly (readonly [readonly string[], RegExp])[] = [
    [[], /provide at least one --cmd/],
    [['--cmd', 'true || true'], /unquoted shell operator/],
    [['--cmd', 'true', '--concurrency', '0'], /--concurrency must be a positive integer/],
    [['--cmd', 'true', '--fail-fast-budget', 'x'], /--fail-fast-budget must be a non-negative integer/],
    [['--cmd', 'true', '--fail-fst-budget', '5'], /Unknown option '--fail-fst-budget'/],
    [['--spec', 'absent.json'], /ENOENT/],
    [['--spec', 'object.json'], /spec must be a JSON array/],
    [['--spec', 'empty.json'], /provide at least one --cmd/],
    [['--spec', 'no-cmd.json'], /require a string id and cmd/],
    [['--spec', 'no-id.json'], /require a string id and cmd/],
    [['--spec', 'text.json'], /require a string id and cmd/],
  ];
  for (const [args, why] of bad) {
    const r = await run(...args);
    assert.deepEqual([r.exit, r.out], [2, ''], args.join(' '));
    assert.match(r.err, why);
    assert.match(r.err, /usage: siso ci early-red/);
  }
  for (const flag of ['--help', '-h']) {
    const r = await run(flag);
    assert.deepEqual([r.exit, r.err], [0, '']);
    assert.match(r.out, /^usage: siso ci early-red .*--spec tasks\.json/);
  }
});
