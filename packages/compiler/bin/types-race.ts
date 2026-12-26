#!/usr/bin/env node
// Do the Rust type checkers say what Microsoft's says, and how much sooner?
//   node packages/compiler/bin/types-race.ts parity [--typescript <microsoft/TypeScript>] [--shard 1/3] [--bloody <bloody-tsc>]
//   node packages/compiler/bin/types-race.ts repo <repo with node_modules> [--rounds 10] [--planted 48] [--bloody <bloody-tsc>] [--time gtime]
// `repo` measures with GNU time. On a Mac, where /usr/bin/time is another program, say --time gtime.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { mapBounded } from '../../contract/contract.api.ts';
import { ask, checkers, REFEREE } from '../bench/checkers.ts';
import { filesIn, read } from '../bench/contenders.ts';
import { agree, argumentsFor, caseOf, codesIn, refusedOptions, type Agreement, type Said } from '../cases.core.ts';
import type { Checker } from '../fast-typecheck.ts';
import { plant } from '../planted.core.ts';
import { quantile, row } from '../quantile.core.ts';

const { values: args, positionals: [mode, repo] } = parseArgs({
  allowPositionals: true,
  options: {
    typescript: { type: 'string' }, shard: { type: 'string', default: '1/1' },
    rounds: { type: 'string', default: '10' }, planted: { type: 'string', default: '48' },
    bloody: { type: 'string' }, time: { type: 'string', default: '/usr/bin/time' }, show: { type: 'string', default: '25' },
  },
});
const { referee, others, next } = await checkers(args.bloody);
const QUIET = ['--noEmit', '--pretty', 'false'];
/** What a user of this package waits for: Node, the planted mistake and the checker, all of it. From nothing, as everybody else here starts. */
const ours: Checker = {
  name: 'fastTypecheck', exe: process.execPath,
  args: [fileURLToPath(new URL('fast-typecheck.ts', import.meta.url)), '-p', 'tsconfig.json', '--no-incremental'],
};
const work = mkdtempSync(join(tmpdir(), 'types-race-'));

interface Difference { readonly at: string; readonly how: Agreement; readonly as: string; readonly codes: string; readonly lines: string }
class Tally {
  private readonly counts = new Map<string, Map<Agreement, number>>();
  private readonly found = new Map<string, Difference[]>();
  asked = 0;
  red = 0;
  errors = 0;
  unsure = 0;
  readonly codes = new Set<string>();

  /** The referee may give two answers itself: where it does, nobody can be wrong. */
  async hold(at: string, truth: Said, answers: ReadonlyMap<Checker, Said>, again: (checker: Checker) => Promise<Said>): Promise<void> {
    this.asked += 1;
    if (truth.code !== 0) this.red += 1;
    this.errors += (truth.text.match(/\berror TS\d+:/g) ?? []).length;
    for (const code of codesIn(truth.text)) this.codes.add(code);
    for (const [checker, said] of answers) {
      const how = agree(truth, said);
      const mine = this.counts.get(checker.name) ?? new Map<Agreement, number>();
      mine.set(how, (mine.get(how) ?? 0) + 1);
      this.counts.set(checker.name, mine);
      if (how === 'same') continue;
      const more = [await again(referee), await again(referee)];
      const varies = more.some((each) => each.text !== truth.text);
      const later = await again(next);
      const as = varies ? 'the referee itself changes its mind here' : agree(later, said) === 'same' ? 'exactly what TypeScript 7.2.0-dev says' : 'its own';
      const [a, b] = [truth.text.split('\n'), said.text.split('\n')];
      const gone = a.filter((line) => !b.includes(line)).slice(0, 2).map((line) => `- ${line}`);
      const come = b.filter((line) => !a.includes(line)).slice(0, 2).map((line) => `+ ${line}`);
      const lines = [...gone, ...come].map((line) => line.slice(0, 260)).join('\n        ');
      this.found.set(checker.name, [...(this.found.get(checker.name) ?? []), { at, how, as, codes: codesIn(truth.text).join(' '), lines }]);
    }
  }

  tell(title: string): void {
    const unsure = this.unsure > 0 ? `; ${this.unsure} left out because the referee crashed or gave up` : '';
    console.log(`\n== ${title}: ${this.asked} programs, ${this.red} with errors, ${this.errors} errors of ${this.codes.size} kinds${unsure}`);
    const unexplained = 'not explained by 7.2 or by the referee changing its mind';
    console.log(row('checker', 'same bytes', 'another order', 'other lines', 'false red', 'FALSE GREEN', 'stopped', unexplained));
    console.log(row(...Array.from({ length: 8 }, () => '---')));
    for (const [name, counts] of this.counts) {
      const n = (how: Agreement): number => counts.get(how) ?? 0;
      const own = (this.found.get(name) ?? []).filter(({ as }) => as === 'its own');
      const green = own.filter(({ how }) => how === 'false green').length;
      const all = [n('same'), n('another order'), n('other lines'), n('false red'), n('false green'), n('stopped')];
      console.log(row(name, ...all, `${own.length} (${green} false green)`));
    }
    for (const [name, all] of this.found) {
      const weight = (one: { readonly how: Agreement; readonly as: string }): number => 2 * Number(one.how === 'false green') + Number(one.as === 'its own');
      for (const { at, how, as, codes, lines } of all.toSorted((a, b) => weight(b) - weight(a)).slice(0, Number(args.show))) {
        console.log(`  [${name}] ${how}: ${at} (${codes}); ${as}\n        ${lines}`);
      }
    }
  }
}

function write(dir: string, files: readonly { readonly path: string; readonly text: string }[]): void {
  for (const { path, text } of files) {
    const to = join(dir, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  }
}

async function parity(title: string, paths: readonly string[], from: string): Promise<number> {
  const tally = new Tally();
  let missed = 0;
  const one = async (path: string): Promise<void> => {
    const found = caseOf(basename(path, '.txt'), read(path));
    const dir = mkdtempSync(join(work, 'case-'));
    try {
      write(dir, found.files);
      const { flags: asked, roots } = argumentsFor(found);
      const flags = new Map(asked);
      if (roots.length === 0 && !flags.has('project')) return;
      // The harness knows options the compiler does not, and older cases ask for what TypeScript 7 no longer has. Those are dropped, for everybody alike.
      const line = (): string[] => [...QUIET, ...[...flags].flatMap(([name, value]) => [`--${name}`, value]), ...roots];
      let truth = await ask(referee, line(), dir);
      for (let tries = 0; tries < 8; tries += 1) {
        const refused = refusedOptions(truth.text).filter((name) => flags.delete(name));
        if (refused.length === 0) break;
        truth = await ask(referee, line(), dir);
      }
      if (truth.code === null) {
        tally.unsure += 1;
        return;
      }
      const codes = codesIn(truth.text);
      if (found.expect !== null && (found.expect.some((code) => !codes.includes(code)) || (found.expect.length === 0 && codes.length > 0))) {
        missed += 1;
        const [meant, said] = [found.expect.join(' ') || 'no error', codes.join(' ') || 'nothing'];
        console.log(`  ${basename(path)} was written for ${meant}, and ${REFEREE} says ${said}\n${truth.text}`);
      }
      const answers = new Map<Checker, Said>();
      for (const checker of others) answers.set(checker, await ask(checker, line(), dir));
      await tally.hold(relative(from, path), truth, answers, (checker) => ask(checker, line(), dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  await mapBounded(paths, availableParallelism(), one);
  tally.tell(title);
  return missed;
}

interface Took { readonly wall: number[]; readonly cpu: number[]; readonly rss: number[] }
/** One run, with the kernel's own count of its processor time and memory (GNU time). */
function clocked(checker: Checker, argv: readonly string[], cwd: string, took: Took): string {
  const note = join(work, 'time');
  const start = performance.now();
  const under = ['-q', '-f', '%U %S %M', '-o', note, checker.exe, ...(checker === ours ? [] : argv), ...checker.args];
  const ran = spawnSync(args.time, under, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  took.wall.push(performance.now() - start);
  const [user = 0, system = 0, kb = 0] = readFileSync(note, 'utf8').trim().split(' ').map(Number);
  took.cpu.push((user + system) * 1000);
  took.rss.push(kb / 1024);
  return [ran.status, .../checked by .*/.exec(ran.stderr) ?? []].join(' ');
}

function race(title: string, argv: readonly string[], cwd: string, rounds: number, more: readonly Checker[] = []): void {
  const all = [referee, ...others, ...more];
  const took = new Map<Checker, Took>(all.map((checker) => [checker, { wall: [], cpu: [], rss: [] }]));
  const codes = new Map<string, Set<string>>();
  // One round nobody counts, so that everybody finds the files in memory. Then each goes first as often as the others.
  for (let round = 0; round <= rounds; round += 1) {
    const from = round % all.length;
    for (const checker of [...all.slice(from), ...all.slice(0, from)]) {
      const mine = took.get(checker);
      if (mine === undefined) continue;
      const code = clocked(checker, argv, cwd, round === 0 ? { wall: [], cpu: [], rss: [] } : mine);
      codes.set(checker.name, (codes.get(checker.name) ?? new Set()).add(code));
    }
  }
  const base = took.get(referee);
  console.log(`\n== ${title}, n=${rounds}, taking turns`);
  console.log(row('checker', 'wall p50 ms', 'wall p95 ms', 'CPU p50 ms', 'CPU p95 ms', 'peak RSS p50 MB', 'peak RSS p95 MB', 'wall', 'CPU', 'RSS', 'exit'));
  console.log(row(...Array.from({ length: 11 }, () => '---')));
  for (const [checker, { wall, cpu, rss }] of took) {
    const ratio = (mine: readonly number[], other: readonly number[] = []): string => `${(quantile(other, 0.5) / quantile(mine, 0.5)).toFixed(2)}x`;
    const spread = [wall, cpu, rss].flatMap((each) => [quantile(each, 0.5).toFixed(0), quantile(each, 0.95).toFixed(0)]);
    const against = [ratio(wall, base?.wall), ratio(cpu, base?.cpu), ratio(rss, base?.rss)];
    console.log(row(checker.name, ...spread, ...against, [...(codes.get(checker.name) ?? [])].join(',')));
  }
}

/** Breaks a copy of the repo in many small ways, one at a time, and asks everybody about each. */
async function planted(root: string, count: number): Promise<void> {
  const copy = join(work, 'copy');
  mkdirSync(copy);
  execFileSync('tar', ['x', '-C', copy], { input: execFileSync('git', ['-C', root, 'archive', 'HEAD'], { maxBuffer: 1 << 30 }) });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  const listed = await ask(referee, [...QUIET, '-p', 'tsconfig.json', '--listFilesOnly'], copy);
  const files = listed.text.split('\n').filter((path) => path.startsWith(copy) && !path.includes('node_modules'))
    .map((path) => ({ path: relative(copy, path), text: read(path) }));
  const tally = new Tally();
  const argv = [...QUIET, '-p', 'tsconfig.json'];
  for (const { kind, path, text } of plant(files, count)) {
    const whole = read(join(copy, path));
    writeFileSync(join(copy, path), text);
    const truth = await ask(referee, argv, copy);
    const answers = new Map<Checker, Said>();
    for (const checker of others) answers.set(checker, await ask(checker, argv, copy));
    await tally.hold(`${kind}, in ${path}`, truth, answers, (checker) => ask(checker, argv, copy));
    writeFileSync(join(copy, path), whole);
  }
  tally.tell(`mistakes planted one at a time among the ${files.length} files of ${basename(root)}`);
}

try {
  if (mode === 'parity') {
    const mine = fileURLToPath(new URL('../fixtures/types/', import.meta.url));
    const [shard = 1, of = 1] = args.shard.split('/').map(Number);
    // They end in .txt because they are cases for a compiler: the repo's own checks would try to read them as its code.
    if (shard === 1 && await parity('our hard cases', filesIn(mine, /\.tsx?\.txt$/), mine) > 0) process.exitCode = 1;
    if (args.typescript !== undefined) {
      const cases = join(args.typescript, 'tests/cases');
      const paths = ['compiler', 'conformance'].flatMap((folder) => filesIn(join(cases, folder), /\.tsx?$/)).filter((_, n) => n % of === shard - 1);
      await parity(`TypeScript's own cases, part ${shard} of ${of}`, paths, cases);
    }
  } else if (mode === 'repo' && repo !== undefined) {
    race(`the whole of ${basename(repo)}`, [...QUIET, '-p', 'tsconfig.json'], repo, Number(args.rounds), [ours]);
    const small = join(work, 'small');
    write(small, [{ path: 'a.ts', text: 'export const a: number = 1;\n' }]);
    race('one file of one line', [...QUIET, '--strict', 'a.ts'], small, Number(args.rounds));
    await planted(repo, Number(args.planted));
  } else throw new Error('say parity, or repo <dir>');
} finally {
  rmSync(work, { recursive: true, force: true });
}
