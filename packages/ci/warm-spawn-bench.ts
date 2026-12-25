// SPDX-License-Identifier: MIT
// Command lines, each as `spawnSync(node)` and on a warm pool, in turns, for many rounds. Is it faster, by how much, and is it the same?
//   node packages/ci/warm-spawn-bench.ts packages/ci/warm-spawn-commands.txt [--rounds 30] [--size 2] [--floor 1.5] [--out <file.json>]
// Every answer is compared byte for byte (exit code, both outputs). In every round a file that a program imports changes to other text of the same
// length and date, and the new text must come out. Exit 1 at one difference or old answer, or when wall time or CPU time gain less than the floor.
//
// The list has 50 programs that read this repo and answer; six of them refuse their arguments, as the suites often ask for. What needs a npm package
// (siso-ctx, siso-connected) would get a real process from the pool and is not in it.
//
// What counts for the pool: everything. Its start, its processes that end and are replaced, and the calls that it hands to a real process. The real
// ones have their compile cache filled before the clock starts. CPU time is what Linux says that this process and all it started have used.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { WarmPool } from './warm-spawn.ts';

interface Answer { readonly status: number | null; readonly stdout: Buffer; readonly stderr: Buffer }
/** One command line: how long each run took in milliseconds, how many answers differed, and why it was not warm or ended its process. */
interface Row { readonly command: string; readonly node: number[]; readonly pool: number[]; different: number; readonly notes: Set<string> }
export interface Measured {
  readonly rows: readonly Row[]; readonly rounds: number; readonly processes: number;
  /** Milliseconds until the first warm process was free. */
  readonly boot: number;
  readonly cpu: { readonly node: number; readonly pool: number };
  /** Edits that the next call saw, one in each round. */
  readonly fresh: number;
}
const alike = (a: Answer, b: Answer): boolean => a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
const STAT = '/proc/self/stat', TICK = 10; // milliseconds, on every Linux of today
/** CPU milliseconds in the words of Linux: those of the process, and of all it started and has seen end. */
export const cpuOf = (stat: string): number => sum(stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(11, 15).map(Number)) * TICK;
/** Not a number where there is no such file, as on macOS: then there is no gain in CPU time to speak of. */
const used = (): number => existsSync(STAT) ? cpuOf(readFileSync(STAT, 'utf8')) : NaN;
const sum = (all: readonly number[]): number => all.reduce((a, b) => a + b, 0);
const middle = (all: readonly number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;

async function measure(commands: readonly string[], rounds: number, size: number, scratch: string): Promise<Measured> {
  const cwd = join(import.meta.dirname, '../..');
  const env = { PATH: process.env['PATH'], HOME: process.env['HOME'], LANG: 'C.UTF-8', TZ: 'UTC', NODE_COMPILE_CACHE: join(scratch, 'compiled') };
  const start = (command: string): Answer => spawnSync(process.execPath, command.split(' '), { cwd, env, maxBuffer: Infinity });
  // This fills the compile cache. It also finds programs that never say the same twice (a time in their words): nothing to compare with.
  const restless = commands.filter((command) => !alike(start(command), start(command)));
  if (restless.length > 0) throw new Error(`not the same in two real processes: ${restless.join(', ')}`);

  const word = join(scratch, 'word.ts'), says = join(scratch, 'says.ts');
  const write = (now: string): void => { writeFileSync(word, `export const word = '${now}';`); };
  writeFileSync(join(scratch, 'package.json'), '{"type":"module"}');
  writeFileSync(says, `import { word } from './word.ts'; console.log(word);`);
  write('round 000');
  const date = statSync(word), rows = commands.map((command): Row => ({ command, node: [], pool: [], different: 0, notes: new Set() }));
  let node = 0, fresh = 0;
  const before = used(), clock = performance.now(), pool = new WarmPool(size, env);
  await pool.ready(60_000);
  const boot = performance.now() - clock;
  const real = (row: Row): Answer => {
    const cpu = used(), at = performance.now(), answer = start(row.command);
    row.node.push(performance.now() - at);
    node += used() - cpu;
    return answer;
  };
  const warm = (row: Row): Answer => {
    const [file = '', ...args] = row.command.split(' '), at = performance.now(), { how, ended, ...answer } = pool.run(file, args, { cwd, env });
    row.pool.push(performance.now() - at);
    if (how !== 'warm') row.notes.add(how);
    if (ended !== null) row.notes.add(ended.why);
    return answer;
  };
  for (let n = 1; n <= rounds; n++) {
    for (const [i, row] of rows.entries()) {
      const [first, second] = (i + n) % 2 === 0 ? [real, warm] : [warm, real];
      if (!alike(first(row), second(row))) row.different++;
      await turn(); // so that Node sees which processes have ended
    }
    const now = `round ${String(n).padStart(3, '0')}`;
    write(now);
    utimesSync(word, date.atime, date.mtime);
    await pool.ready(60_000); // a real process would see it for sure
    const { how, stdout } = pool.run(says, [], { cwd: scratch, env });
    if (how === 'warm' && String(stdout) === `${now}\n`) fresh++;
  }
  await pool.close();
  return { rows, rounds, processes: pool.started, boot, cpu: { node, pool: used() - before - node }, fresh };
}

const round = (x: number, digits = 2): number => Number(x.toFixed(digits));
/** By how long the real process takes, in which the pool has no part: the quick ones are mostly the start of Node, the slow ones their own work. */
const BANDS = [[0, 50], [50, 100], [100, Infinity]] as const;
export function report({ rows, rounds, processes, boot, cpu, fresh }: Measured) {
  const total = (of: readonly Row[], side: 'node' | 'pool'): number => sum(of.flatMap((row) => row[side]));
  const each = rows.map((row) => ({ row, node: middle(row.node), pool: middle(row.pool), gain: middle(row.node) / middle(row.pool) }));
  return {
    on: `Node ${process.version}, ${String(cpus().length)} x ${cpus()[0]?.model ?? ''}`,
    pairs: rows.length * rounds, different: sum(rows.map((row) => row.different)), edits: rounds, fresh, processes, boot: round(boot),
    /** With everything: first processes, replacements, and calls that were handed to a real one. */
    gain: { wall: round(total(rows, 'node') / (boot + total(rows, 'pool'))), cpu: round(cpu.node / cpu.pool) },
    bands: BANDS.map(([from, to]) => {
      const here = each.filter(({ node }) => node >= from && node < to), of = here.map(({ row }) => row);
      return {
        node: `${String(from)} to ${String(to)} ms`, commands: here.length, wall: round(total(of, 'node') / total(of, 'pool')),
        fiveTimes: here.filter(({ gain }) => gain >= 5).length,
      };
    }),
    rows: each.map(({ row, node, pool, gain }) => ({
      command: row.command, node: round(node, 1), pool: round(pool, 1), gain: round(gain, 1), different: row.different, notes: [...row.notes].join('; '),
    })),
  };
}

const print = (line: string): void => { process.stdout.write(`${line}\n`); };
async function main(): Promise<number> {
  const text = { type: 'string' } as const, { values, positionals: [list = ''] } = parseArgs({ allowPositionals: true, options: {
    rounds: { ...text, default: '30' }, size: { ...text, default: '2' }, floor: { ...text, default: '0' }, out: text,
  } });
  const scratch = mkdtempSync(join(tmpdir(), 'siso-warm-bench-')), floor = Number(values.floor);
  try {
    const all = report(await measure(readFileSync(list, 'utf8').trim().split('\n'), Number(values.rounds), Number(values.size), scratch));
    const { rows, ...short } = all, { different, edits, fresh, gain } = all;
    print('| command | node, ms | pool, ms | gain | different | not warm, or ended |\n|---|--:|--:|--:|--:|---|');
    for (const row of rows) print(`| ${Object.values(row).map(String).join(' | ')} |`);
    print(`\n${JSON.stringify(short)}`);
    if (values.out !== undefined) writeFileSync(values.out, JSON.stringify(all, null, 1));
    const red = different > 0 || fresh < edits || gain.wall < floor || gain.cpu < floor;
    if (red) print(`\nRED: ${String(different)} different, ${String(fresh)} of ${String(edits)} edits seen, floor ${String(floor)}`);
    return Number(red);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
if (import.meta.main) process.exitCode = await main();
