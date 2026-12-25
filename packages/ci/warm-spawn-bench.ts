// SPDX-License-Identifier: MIT
// 50 command lines of this repo, each as `spawnSync(node)` and on a warm pool, in turns, for many rounds. Is it faster, by how much, and is it the same?
//   node packages/ci/warm-spawn-bench.ts [--rounds 30] [--size 2] [--floor 1.5] [--out <file.json>]
// Every answer is compared byte for byte (exit code, both outputs). In every round a file that a program imports changes to other text of the same
// length and date, and the new text must come out. Exit 1 at one difference or old answer, or when wall time or CPU time gain less than the floor.
//
// What counts for the pool: everything. Its start, its processes that end and are replaced, and the calls that it hands to a real process. The real
// ones have their compile cache filled before the clock starts. CPU time is what Linux says that a process and all it started have used.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { WarmPool } from './warm-spawn.ts';

/** Programs that read this repo and answer; six of them refuse their arguments, as the suites often ask for. What needs a npm package (siso-ctx,
 *  siso-connected) would get a real process from the pool and is not here. */
const COMMANDS = `
bin/siso-bugs.ts --check
bin/siso-bugs.ts --list
bin/siso-cache-lint.ts
bin/siso-ci.ts migrations --base HEAD
bin/siso-ci.ts physics
bin/siso-ci.ts status
bin/siso-doc-gc.ts
bin/siso-evolve.ts next
bin/siso-evolve.ts status
bin/siso-evolve.ts tombstones
bin/siso-format-check.ts
bin/siso-kb.ts status
bin/siso-kit.ts
bin/siso-kit.ts laws .
bin/siso-promote-gate.ts packages/ci
bin/siso-promote-gate.ts packages/contract
bin/siso-scaffold-slice.ts
bin/siso-spell.ts cast god-questions
bin/siso-spell.ts cast superintelligence general
bin/siso-spell.ts steward-check god-questions
bin/siso-spell.ts validate
bin/siso-stack.ts check
bin/siso-stack.ts list
bin/siso-stack.ts show D01
bin/siso-stack.ts show D02
bin/siso-stack.ts show D03
bin/siso-trace-compile.ts
bin/siso-unsourced-numbers.ts --check --retired corpus/RETIRED-CLAIMS.json AGENTS.md GOALS GOD-QUESTIONS FIRST-PRINCIPLES-OS.md
bin/siso-vault.ts check
bin/siso.ts
bin/siso.ts map
bin/siso.ts spell validate
evals/verify-skills.ts
packages/code-grader/bin/siso-grade.ts --help
packages/compound/bin/siso-compound.ts
packages/deploy/bin/siso-release-config.ts --check .
packages/fleet/bin/wiring-audit.ts . --strict-wiring
packages/fleet/map-gen.ts --repo . --check
packages/flywheel/bin/siso-shipped-hash.ts
packages/formal/bin/siso-formal.ts scan
packages/formal/bin/siso-formal.ts status
packages/god-questions/bin/siso-gq-falsify.ts
packages/god-questions/bin/siso-gq-project.ts --registry GOD-QUESTIONS/registry --check
packages/lint/rule-pruner.ts --repo .
packages/lint/typeaware-and-deadcode.ts rule-tests sgconfig.yml packages/lint/ast-grep/opt-in/sgconfig.yml
packages/radar/bin/siso-radar-bench.ts --check
packages/teeth/bin/siso-locks.ts --repo .
packages/truth/bin/siso-every-test-runs.ts
packages/truth/bin/siso-greens.ts test
packages/truth/bin/siso-truth-score.ts
`.trim().split('\n');

interface Answer { readonly status: number | null; readonly stdout: Buffer; readonly stderr: Buffer }
const alike = (a: Answer, b: Answer): boolean => a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const TICK = 10; // milliseconds, on every Linux of today
/** CPU milliseconds of a process (0: only of what it started and has seen end). */
function used(pid: number | 'self'): number {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  } catch { // it is gone, and this process has its time by now
    return 0;
  }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(11, 15).map(Number);
  return fields.slice(pid === 'self' ? 2 : 0).reduce((a, b) => a + b, 0) * TICK;
}
const own = (): number => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
const sum = (all: readonly number[]): number => all.reduce((a, b) => a + b, 0);
const middle = (all: readonly number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
const round = (x: number, digits = 2): number => Number(x.toFixed(digits));

interface Side { wall: number; cpu: number }
interface Row {
  readonly command: string; readonly cold: number[]; readonly warm: number[]; different: number; readonly how: Set<string>; readonly ended: Set<string>;
}
interface Round { readonly cold: Side; readonly warm: Side }
interface Measured {
  readonly rows: readonly Row[]; readonly each: readonly Round[]; readonly boot: Side;
  /** Edits that the next call saw. */
  readonly fresh: number;
  /** CPU time of the whole pool, from its first process to the end of its last. */
  readonly cpu: number; readonly processes: number;
}

async function measure(rounds: number, size: number, scratch: string): Promise<Measured> {
  const repo = join(import.meta.dirname, '../..');
  const env = { PATH: process.env['PATH'], HOME: process.env['HOME'], LANG: 'C.UTF-8', TZ: 'UTC', NODE_COMPILE_CACHE: join(scratch, 'compiled') };
  let real = 0;
  const runCold = (command: string, side: Side): Answer => {
    const before = used('self') + own(), at = performance.now();
    const answer = spawnSync(process.execPath, command.split(' '), { cwd: repo, env, maxBuffer: Infinity });
    side.wall += performance.now() - at;
    const cpu = used('self') + own() - before;
    side.cpu += cpu;
    real += cpu;
    return answer;
  };
  // This fills the compile cache. It also finds programs that never say the same twice (a time in their words): nothing to compare with.
  const none: Side = { wall: 0, cpu: 0 }, restless = COMMANDS.filter((command) => !alike(runCold(command, none), runCold(command, none)));
  if (restless.length > 0) throw new Error(`not the same in two real processes: ${restless.join(', ')}`);

  const word = join(scratch, 'word.ts'), says = join(scratch, 'says.ts');
  const write = (n: number): string => {
    const now = `round ${String(n).padStart(3, '0')}`;
    writeFileSync(word, `export const word: string = '${now}';`);
    return now;
  };
  writeFileSync(join(scratch, 'package.json'), '{"type":"module"}');
  writeFileSync(says, `import { word } from './word.ts'; console.log(word);`);
  write(0);
  const date = statSync(word);

  real = 0;
  const begin = used('self') + own(), clock = performance.now(), pool = new WarmPool(size, env);
  /** All CPU time since the start that no real process of the other side has used. */
  const pooled = (): number => used('self') + own() + sum(pool.pids.map(used)) - begin - real;
  pool.ready(60_000);
  const boot = { wall: performance.now() - clock, cpu: pooled() }, each: Round[] = [];
  const rows: Row[] = COMMANDS.map((command) => ({ command, cold: [], warm: [], different: 0, how: new Set(), ended: new Set() }));
  const runPooled = (row: Row, side: Side): Answer => {
    const [file = '', ...args] = row.command.split(' '), at = performance.now();
    const { how, ended, ...answer } = pool.run(file, args, { cwd: repo, env }), wall = performance.now() - at;
    side.wall += wall;
    row.warm.push(wall);
    row.how.add(how);
    if (ended !== null) row.ended.add(ended.why);
    return answer;
  };
  let fresh = 0;
  for (let n = 1; n <= rounds; n++) {
    const cold: Side = { wall: 0, cpu: 0 }, warm: Side = { wall: 0, cpu: 0 }, before = pooled();
    for (const [i, row] of rows.entries()) {
      const once = (): Answer => {
        const was = cold.wall, answer = runCold(row.command, cold);
        row.cold.push(cold.wall - was);
        return answer;
      };
      const first = (i + n) % 2 === 0 ? once() : null, answer = runPooled(row, warm);
      if (!alike(first ?? once(), answer)) row.different++;
      await turn(); // so that Node sees which processes have ended
    }
    warm.cpu = pooled() - before;
    each.push({ cold, warm });
    const now = write(n);
    utimesSync(word, date.atime, date.mtime);
    const { how, stdout } = pool.run(says, [], { cwd: scratch, env });
    if (how === 'warm' && String(stdout) === `${now}\n` && statSync(word).size === date.size) fresh++;
  }
  const processes = pool.started;
  await pool.close();
  return { rows, each, boot, fresh, cpu: pooled(), processes };
}

/** By how long the real process takes, in which the pool has no part: the quick ones are mostly the start of Node, the slow ones their own work. */
const BANDS = [[0, 50], [50, 100], [100, Infinity]] as const;
const gainOf = (row: Row): number => middle(row.cold) / middle(row.warm);
function band(rows: readonly Row[], [from, to]: readonly [number, number]): Readonly<Record<string, unknown>> {
  const here = rows.filter(({ cold }) => middle(cold) >= from && middle(cold) < to);
  const wall = round(sum(here.flatMap(({ cold }) => cold)) / sum(here.flatMap(({ warm }) => warm)));
  return { node: `${String(from)} to ${String(to)} ms`, commands: here.length, wall, fiveTimes: here.filter((row) => gainOf(row) >= 5).length };
}

interface Report {
  readonly different: number; readonly edits: number; readonly fresh: number; readonly gain: Side; readonly rows: readonly Record<string, unknown>[];
}
function report({ rows, each, boot, fresh, cpu, processes }: Measured): Report & Readonly<Record<string, unknown>> {
  const [first] = each, later = each.slice(1), pairs = rows.length * each.length;
  if (first === undefined) throw new Error('--rounds: at least 1');
  const total = (of: readonly Round[], side: keyof Round, what: keyof Side): number => sum(of.map((r) => r[side][what]));
  const cold = { wall: total(each, 'cold', 'wall'), cpu: total(each, 'cold', 'cpu') }, warm = { wall: total(each, 'warm', 'wall') + boot.wall, cpu };
  const gain = (what: keyof Side): number => round(total(later, 'cold', what) / total(later, 'warm', what));
  return {
    node: process.version, processors: cpus().length, model: cpus()[0]?.model ?? '', rounds: each.length, commands: rows.length, pairs,
    different: sum(rows.map((row) => row.different)), edits: each.length, fresh,
    /** With everything: first processes, replacements, and calls that were handed to a real one. */
    gain: { wall: round(cold.wall / warm.wall), cpu: round(cold.cpu / warm.cpu) },
    firstRoundWithBoot: { wall: round(first.cold.wall / (first.warm.wall + boot.wall)), cpu: round(first.cold.cpu / (first.warm.cpu + boot.cpu)) },
    laterRounds: { wall: gain('wall'), cpu: gain('cpu') },
    perCall: { coldWall: round(cold.wall / pairs), warmWall: round(warm.wall / pairs), coldCpu: round(cold.cpu / pairs), warmCpu: round(warm.cpu / pairs) },
    bands: BANDS.map((limits) => band(rows, limits)),
    processes, boot: { wall: round(boot.wall), cpu: round(boot.cpu) },
    rows: rows.map((row) => ({
      command: row.command, cold: round(middle(row.cold), 1), warm: round(middle(row.warm), 1), gain: round(gainOf(row), 1),
      different: row.different, notes: [...[...row.how].filter((how) => how !== 'warm'), ...row.ended].join('; '),
    })),
  };
}

export async function warmSpawnBench(argv: readonly string[]): Promise<number> {
  const text = { type: 'string' } as const, { values } = parseArgs({ args: [...argv], options: {
    rounds: { ...text, default: '30' }, size: { ...text, default: '2' }, floor: { ...text, default: '0' }, out: text,
  } });
  const scratch = mkdtempSync(join(tmpdir(), 'siso-warm-bench-')), floor = Number(values.floor);
  try {
    const all = report(await measure(Number(values.rounds), Number(values.size), scratch)), { rows, ...short } = all;
    print('| command | node, ms | pool, ms | gain | different | not warm, or ended |\n|---|--:|--:|--:|--:|---|');
    for (const row of rows) print(`| ${Object.values(row).map(String).join(' | ')} |`);
    print(`\n${JSON.stringify(short)}`);
    if (values.out !== undefined) writeFileSync(values.out, JSON.stringify(all, null, 1));
    if (all.different === 0 && all.fresh === all.edits && all.gain.wall >= floor && all.gain.cpu >= floor) return 0;
    print(`\nRED: ${String(all.different)} different, ${String(all.fresh)} of ${String(all.edits)} edits seen, floor ${String(floor)}`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
if (import.meta.main) process.exitCode = await warmSpawnBench(process.argv.slice(2));
