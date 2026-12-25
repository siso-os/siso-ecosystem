// SPDX-License-Identifier: MIT
// 50 command lines of this repo, each as `spawnSync(node)` and on a warm pool, in turns, for many rounds. Is it faster, by how much, and is it the same?
//   node packages/ci/warm-spawn-bench.ts [--rounds 30] [--size 2] [--floor 5] [--out <file.json>]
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
bin/siso-agents-md-congruence-lint.ts
bin/siso-bugs.ts --check
bin/siso-bugs.ts --list
bin/siso-cache-lint.ts
bin/siso-ci-preflight.ts
bin/siso-ci.ts migrations --base HEAD
bin/siso-ci.ts physics
bin/siso-ci.ts status
bin/siso-doc-gc.ts
bin/siso-evolve.ts next
bin/siso-evolve.ts status
bin/siso-evolve.ts tombstones
bin/siso-format-check.ts
bin/siso-kb.ts query cache
bin/siso-kb.ts query merge queue
bin/siso-kb.ts status
bin/siso-kit.ts
bin/siso-kit.ts laws .
bin/siso-promote-gate.ts packages/ci
bin/siso-scaffold-slice.ts
bin/siso-spell.ts cast superintelligence general
bin/siso-spell.ts steward-check god-questions
bin/siso-spell.ts validate
bin/siso-stack.ts check
bin/siso-stack.ts list
bin/siso-stack.ts show D01
bin/siso-stack.ts show D02
bin/siso-trace-compile.ts
bin/siso-unsourced-numbers.ts --check --retired corpus/RETIRED-CLAIMS.json AGENTS.md GOALS GOD-QUESTIONS FIRST-PRINCIPLES-OS.md
bin/siso-vault.ts check
bin/siso.ts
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

const { values } = parseArgs({ options: {
  rounds: { type: 'string', default: '30' }, size: { type: 'string', default: '2' }, floor: { type: 'string', default: '0' }, out: { type: 'string' },
} });
const rounds = Number(values.rounds), floor = Number(values.floor), repo = join(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'siso-warm-bench-'));
const env = { PATH: process.env['PATH'], HOME: process.env['HOME'], LANG: 'C.UTF-8', TZ: 'UTC', NODE_COMPILE_CACHE: join(scratch, 'compiled') };

interface Side { wall: number; cpu: number }
interface Row {
  readonly command: string; readonly cold: number[]; readonly warm: number[]; different: number; readonly how: Set<string>; readonly ended: Set<string>;
}
const rows: Row[] = COMMANDS.map((command) => ({ command, cold: [], warm: [], different: 0, how: new Set(), ended: new Set() }));
const each: { readonly cold: Side; readonly warm: Side }[] = [];
let real = 0;

function runCold(command: string, side: Side): Answer {
  const before = used('self') + own(), at = performance.now();
  const answer = spawnSync(process.execPath, command.split(' '), { cwd: repo, env, maxBuffer: Infinity });
  side.wall += performance.now() - at;
  const cpu = used('self') + own() - before;
  side.cpu += cpu;
  real += cpu;
  return answer;
}
/** Not the same twice in a real process either (a time in its words): no program to compare with. */
const none: Side = { wall: 0, cpu: 0 };
const restless = COMMANDS.filter((command) => !alike(runCold(command, none), runCold(command, none)));
if (restless.length > 0) throw new Error(`not the same in two real processes: ${restless.join(', ')}`);

const word = join(scratch, 'word.ts'), says = join(scratch, 'says.ts');
writeFileSync(join(scratch, 'package.json'), '{"type":"module"}');
writeFileSync(says, `import { word } from './word.ts'; console.log(word);`);
writeFileSync(word, `export const word: string = 'round 000';`);
const date = statSync(word);
let fresh = 0;

real = 0;
const begin = used('self') + own(), clock = performance.now();
const pool = new WarmPool(Number(values.size), env);
pool.ready(60_000);
const boot = { wall: performance.now() - clock, cpu: 0 };
/** All CPU time since the start that no real process of the other side has used. */
const pooled = (): number => used('self') + own() + sum(pool.pids.map(used)) - begin - real;
boot.cpu = pooled();

function runPooled(row: Row, side: Side): Answer {
  const [file = '', ...args] = row.command.split(' '), at = performance.now();
  const { how, ended, ...answer } = pool.run(file, args, { cwd: repo, env }), wall = performance.now() - at;
  side.wall += wall;
  row.warm.push(wall);
  row.how.add(how);
  if (ended !== null) row.ended.add(ended.why);
  return answer;
}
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

  const now = `round ${String(n).padStart(3, '0')}`;
  writeFileSync(word, `export const word: string = '${now}';`);
  utimesSync(word, date.atime, date.mtime);
  const said = pool.run(says, [], { cwd: scratch, env });
  if (String(said.stdout) === `${now}\n` && said.how === 'warm' && statSync(word).size === date.size) fresh++;
}
const beforeClose = pooled(), started = pool.started;
await pool.close();
const whole = pooled();

const cold = { wall: sum(each.map((e) => e.cold.wall)), cpu: sum(each.map((e) => e.cold.cpu)) };
const warm = { wall: sum(each.map((e) => e.warm.wall)) + boot.wall, cpu: whole };
const later = each.slice(1), gain = { wall: cold.wall / warm.wall, cpu: cold.cpu / warm.cpu };
const [one] = each;
if (one === undefined) throw new Error('--rounds: at least 1');
const report = {
  node: process.version, processors: cpus().length, model: cpus()[0]?.model ?? '', rounds, commands: rows.length, pairs: rows.length * rounds,
  different: sum(rows.map((row) => row.different)), edits: rounds, fresh,
  /** Everything: boots, replacements, handed on. */
  gain: { wall: round(gain.wall), cpu: round(gain.cpu) },
  firstRoundWithBoot: { wall: round(one.cold.wall / (one.warm.wall + boot.wall)), cpu: round(one.cold.cpu / (one.warm.cpu + boot.cpu)) },
  laterRounds: {
    wall: round(sum(later.map((e) => e.cold.wall)) / sum(later.map((e) => e.warm.wall))),
    cpu: round(sum(later.map((e) => e.cold.cpu)) / sum(later.map((e) => e.warm.cpu))),
  },
  perCall: {
    coldWall: round(cold.wall / rows.length / rounds), warmWall: round(warm.wall / rows.length / rounds),
    coldCpu: round(cold.cpu / rows.length / rounds), warmCpu: round(warm.cpu / rows.length / rounds),
  },
  processes: started, boot: { wall: round(boot.wall), cpu: round(boot.cpu) }, closing: round(whole - beforeClose),
  rows: rows.map((row) => ({
    command: row.command, cold: round(middle(row.cold), 1), warm: round(middle(row.warm), 1), gain: round(middle(row.cold) / middle(row.warm), 1),
    different: row.different, how: [...row.how], ended: [...row.ended],
  })),
};
console.log('| command | node, ms | pool, ms | gain | different | not warm, or ended |\n|---|--:|--:|--:|--:|---|');
for (const { command, cold: a, warm: b, gain: g, different, how, ended } of report.rows) {
  console.log(`| ${[command, a, b, g, different, [...how.filter((x) => x !== 'warm'), ...ended].join('; ')].map(String).join(' | ')} |`);
}
const { rows: _rows, ...short } = report;
console.log(`\n${JSON.stringify(short)}`);
if (values.out !== undefined) writeFileSync(values.out, JSON.stringify(report, null, 1));
rmSync(scratch, { recursive: true, force: true });
if (report.different > 0 || fresh !== rounds || gain.wall < floor || gain.cpu < floor) {
  const { different, gain: reached } = report;
  console.log(`RED: ${String(different)} different, ${String(fresh)} of ${String(rounds)} edits seen, gain ${JSON.stringify(reached)}, floor ${String(floor)}`);
  process.exitCode = 1;
}
