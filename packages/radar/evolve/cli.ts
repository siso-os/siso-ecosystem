// siso-evolve: the Impossible-Goal ratchet CLI.
//   siso-evolve status     [--goals IMPOSSIBLE-GOALS.json]
//   siso-evolve next       [--goals F] [--tombstones EVOLVE-TOMBSTONES.jsonl]
//   siso-evolve evaluate   --goal ID --diff-file PATH [--diff-file PATH ...] --hypothesis-id ID --summary TEXT
//                          [--goals F] [--tombstones F] [--log IMPROVEMENT-LOG.jsonl] [--write]
//   siso-evolve tombstones [--tombstones F] [--goal ID]
// evaluate prints the JSON verdict; with --write a KEEP ratchets the goals file and appends the improvement log, and a
// REVERT appends its tombstone. Exit: 0 = ok / KEEP / PASS, 1 = rejected or reverted, 2 = usage or input error.
import { createPublicKey } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { briefPacket, buildBrief, estimateTokens, renderBrief } from './brief.ts';
import { achievedMultiplier, gapMultiplier, goalScore, parseGoals, progressToFloorPct, rankGoals, remainingMultiplier } from './goals.ts';
import type { GoalsFile } from './goals.ts';
import { evaluateCandidate } from './ratchet.ts';
import { judge } from '../../bench/miner/index.ts';
import { parseJson } from '../../contract/contract.api.ts';
import { defaultRunners } from './runners.ts';
import type { Runners } from './runners.ts';
import { parseTombstones, recentTombstones } from './tombstones.ts';
import type { Tombstone } from './tombstones.ts';

const USAGE = 'usage: siso-evolve status|next|evaluate|tombstones [--goals F] [--tombstones F] '
  + '[--goal ID --diff-file P.. --hypothesis-id ID --summary TEXT [--log F] [--write]]'
  + '\nor: siso-evolve judge --suite FILE --ledger JSONL --receipt FILE --public-key PEM --revision SHA --expected-head HASH|genesis';

export interface Io {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly runners?: Runners;
}
const defaultIo: Io = { out: (l) => console.log(l), err: (l) => console.error(l) };

class UsageError extends Error {}

const r2 = (n: number): string => n.toFixed(2);

function loadGoals(file: string): GoalsFile {
  if (!existsSync(file)) throw new UsageError(`goals file not found: ${file}`);
  return parseGoals(parseJson(readFileSync(file, 'utf8')));
}
const loadTombstones = (file: string): Tombstone[] => (existsSync(file) ? parseTombstones(readFileSync(file, 'utf8')) : []);

function display(value: number | null, floor = false): string {
  if (value === null || !Number.isFinite(value)) return floor ? 'at floor' : 'undefined';
  return `${r2(value)}x`;
}

function status(goals: GoalsFile, io: Io): number {
  io.out('rank  goal                          metric                  best/floor                   achieved  remaining  progress');
  let total = 1, won = 1, excluded = 0;
  for (const [i, g] of rankGoals(goals.goals).entries()) {
    const achieved = achievedMultiplier(g), gap = gapMultiplier(g);
    if (achieved === null || gap === null) excluded++;
    else { won *= achieved; total *= gap; }
    const atFloor = g.currentBest === g.physicalFloor;
    const best = `${g.currentBest}/${g.physicalFloor} ${g.unit}`;
    io.out(`${String(i + 1).padEnd(6)}${g.id.padEnd(30)}${g.metric.padEnd(24)}${best.padEnd(29)}`
      + `${display(achieved, atFloor).padEnd(10)}${display(remainingMultiplier(g), atFloor).padEnd(11)}${r2(progressToFloorPct(g))}%`);
  }
  const note = excluded ? ` (excluded ${excluded} for undefined ratios)` : '';
  io.out(`compound: ${display(won)} achieved of ${display(total)} physically possible${note}`);
  return 0;
}

function next(goals: GoalsFile, stones: readonly Tombstone[], io: Io): number {
  const top = rankGoals(goals.goals)[0];
  if (!top) throw new UsageError('no goals');
  if (goalScore(top) <= 0) { io.out(JSON.stringify({ done: true, reason: 'every goal sits on its physical floor' })); return 0; }
  const brief = buildBrief(top, stones);
  io.out(JSON.stringify({
    goal: top.id, score: Number(goalScore(top).toFixed(4)), briefTokens: estimateTokens(renderBrief(brief)), brief: briefPacket(brief),
  }));
  return 0;
}

function evaluate(v: Record<string, string | boolean | string[] | undefined>, io: Io): number {
  const s = (k: string): string => {
    const x = v[k];
    if (typeof x !== 'string' || x === '') throw new UsageError(`--${k} required`);
    return x;
  };
  const goalsFile = s('goals');
  const tombFile = s('tombstones');
  const goals = loadGoals(goalsFile);
  const id = s('goal');
  const goal = goals.goals.find((g) => g.id === id);
  if (!goal) throw new UsageError(`no goal ${id} in ${goalsFile}`);
  const diff = v['diff-file'];
  const files = Array.isArray(diff) ? diff.flatMap((d) => d.split(',')).filter((d) => d !== '') : [];
  const verdict = evaluateCandidate({
    goal, candidateDiffFiles: files, hypothesisId: s('hypothesis-id'), hypothesisSummary: s('summary'),
    tombstones: loadTombstones(tombFile), goalsFile,
  }, io.runners ?? defaultRunners());
  if (v['write'] === true) {
    if (verdict.improvement) {
      writeFileSync(goalsFile, `${JSON.stringify({ ...goals, goals: goals.goals.map((g) => (g.id === id ? verdict.goal : g)) }, null, 2)}\n`);
      appendFileSync(s('log'), `${JSON.stringify(verdict.improvement)}\n`);
    }
    if (verdict.tombstone) appendFileSync(tombFile, `${JSON.stringify(verdict.tombstone)}\n`);
  }
  io.out(JSON.stringify(verdict, null, 2));
  return verdict.verdict === 'KEEP' || verdict.verdict === 'PASS' ? 0 : 1;
}

// Read-only: the deployment supplies its own public key, revision and last trusted witness.
function judgeFiles(argv: readonly string[], io: Io): number {
  const file = { type: 'string' } as const;
  const { values } = parseArgs({ args: [...argv], options: {
    suite: file, ledger: file, receipt: file, 'public-key': file, revision: file, 'expected-head': file,
  } });
  const { suite, ledger, receipt, 'public-key': key, revision, 'expected-head': head } = values;
  if (!suite || !ledger || !receipt || !key || !revision || !head) throw new UsageError('missing judge input');
  const result = judge({
    suite: readFileSync(suite, 'utf8'), publicKey: createPublicKey(readFileSync(key)),
    ledger: readFileSync(ledger, 'utf8').split('\n').filter(line => line.trim() !== ''),
    expectedHead: head === 'genesis' ? null : head, revision, candidate: readFileSync(receipt, 'utf8'),
  });
  io.out(JSON.stringify(result));
  return result.verdict === 'REVERT' ? 1 : 0;
}

export function main(argv: readonly string[], io: Io = defaultIo): number {
  try {
    if (argv[0] === 'judge') return judgeFiles(argv.slice(1), io);
    const { values, positionals } = parseArgs({
      args: [...argv], allowPositionals: true, options: {
        goals: { type: 'string', default: 'IMPOSSIBLE-GOALS.json' }, tombstones: { type: 'string', default: 'EVOLVE-TOMBSTONES.jsonl' },
        log: { type: 'string', default: 'IMPROVEMENT-LOG.jsonl' }, goal: { type: 'string' }, 'diff-file': { type: 'string', multiple: true },
        'hypothesis-id': { type: 'string' }, summary: { type: 'string' }, write: { type: 'boolean', default: false },
      },
    });
    const goalsFile = values.goals;
    const cmd = positionals[0];
    if (positionals.length !== 1) throw new UsageError('exactly one command expected');
    if (cmd === 'status') return status(loadGoals(goalsFile), io);
    if (cmd === 'next') return next(loadGoals(goalsFile), loadTombstones(values.tombstones), io);
    if (cmd === 'evaluate') return evaluate(values, io);
    if (cmd === 'tombstones') {
      for (const t of recentTombstones(loadTombstones(values.tombstones), values.goal, Number.MAX_SAFE_INTEGER)) io.out(JSON.stringify(t));
      return 0;
    }
    throw new UsageError(`unknown command ${String(cmd)}`);
  } catch (e) {
    io.err(`siso-evolve: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
}
