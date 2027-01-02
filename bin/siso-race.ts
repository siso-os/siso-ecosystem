// siso race: is this rewrite right, and is it faster? In any language, on any machine, however busy. The logic is packages/dst/race.
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { field, isRecord } from '../packages/contract/contract.api.ts';
import { race, render } from '../packages/dst/race/index.ts';
import type { Race } from '../packages/dst/race/index.ts';

const USAGE = `usage: siso race <folder> [--seed N] [--rounds N] [--json]
Races today's code against a rewrite in any language. The folder holds a race.ts that exports \`race\`:

  export const race: Race = {
    name: 'split cents', tree: '../..', today: { file: 'packages/contract/money.ts', fn: 'splitCents' },
    rivals: { c: { build: [['cc', '-O2', 'split.c', '-o', 'split']], run: ['./split'] } },   // a line of JSON in, a line out
    cases: [[100, [5000, 5000]]], make: (r) => [r.int(0, 1_000_000), [r.int(0, 9), r.int(1, 9)]],
    laws: { 'no cent is lost': ([total], out) => (out as number[]).reduce((a, b) => a + b, 0) === total },
  };

A program races as { run: [...] } on both sides, one run a case. A faster runner of our own code adds \`follows: true\` and \`edit: [files]\`:
it must follow every edit made after it warmed up. Exit 0: a winner. 1: none, and it says why. 2: the race could not be run.
`;

const isRace = (v: unknown): v is Race => isRecord(v) && typeof field(v, 'name') === 'string' && isRecord(field(v, 'today')) && isRecord(field(v, 'rivals'));

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true,
    options: { seed: { type: 'string' }, rounds: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  const [folder] = positionals, file = resolve(folder ?? '.', 'race.ts');
  if (values.help || !folder || !existsSync(file)) {
    process.stderr.write(folder && !values.help ? `siso race: no ${file}\n` : USAGE);
    return values.help ? 0 : 2;
  }
  const spec = field(await import(pathToFileURL(file).href), 'race');
  if (!isRace(spec)) { process.stderr.write(`siso race: ${file} exports no \`race\` with a name, today and rivals\n`); return 2; }
  const seed = values.seed === undefined ? randomInt(2 ** 31) : Number(values.seed);
  const rounds = values.rounds === undefined ? {} : { rounds: Number(values.rounds) };
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  const report = await race(spec, { folder: resolve(folder), seed, ...rounds, say });
  process.stdout.write(`${values.json ? JSON.stringify(report, null, 2) : render(report)}\n`);
  return report.verdict.winner ? 0 : 1;
}

try { process.exitCode = await main(process.argv.slice(2)); } catch (e) {
  process.stderr.write(`siso race: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}
