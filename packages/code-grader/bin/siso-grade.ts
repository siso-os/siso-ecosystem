// siso-grade: rate a TypeScript/Postgres/React codebase in 100 deterministic, zero-AI ways across 7 layers.
//   node bin/siso-grade.ts [--repo DIR] [--json] [--out FILE] [--html FILE] [--min-score N] [--verbose]
//                          [--agent] [--only ID] [--top N]
// Prints the scorecard (or the canonical JSON with --json, which adds every fix group). --agent prints an NDJSON
// punch list for coding agents: a summary line, then the top N fix groups (default 5) with real source lines, why,
// exact fix, verify / false-positive commands and a bead stub. --only ID narrows --agent to one signal or ceiling.
// --out writes GRADE-100-REPORT.json bytes; --html writes the dark-mode visual report. Exit 1 when --min-score is
// given and the score is below it; 2 on bad arguments.
import { writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { canonicalJson, fixGroups, renderAgent, renderHtml, renderText } from '../kit/index.ts';
import type { FixGroup } from '../kit/index.ts';
import { SIGNALS, gradeRepoWithFacts } from '../signals/index.ts';
import type { Graded } from '../signals/index.ts';

const USAGE = 'usage: siso-grade [--repo DIR] [--json] [--out FILE] [--html FILE] [--min-score N] [--verbose] [--agent] [--only ID] [--top N]\n';
const VALUED = ['--repo', '--out', '--html', '--min-score', '--only', '--top'];
const FLAGS = ['--json', '--verbose', '--agent', '--help'];
const SAMPLES = 3;
const ALL_SAMPLES = 25;

export interface Args {
  readonly repo: string; readonly json: boolean; readonly out: string | null; readonly html: string | null; readonly minScore: number | null
  readonly verbose: boolean; readonly agent: boolean; readonly only: string | null; readonly top: number
}

export function parseArgs(argv: readonly string[]): Args | string {
  const value = (name: string): string | null => {
    const i = argv.indexOf(name);
    return i < 0 ? null : argv[i + 1] ?? '';
  };
  const known = new Set([...VALUED, ...FLAGS]);
  const unknown = argv.filter((a, i) => a.startsWith('--') && !known.has(a) && !VALUED.includes(argv[i - 1] ?? ''));
  if (unknown.length > 0) return `unknown option ${unknown[0] ?? ''}`;
  const positional = argv.filter((a, i) => !a.startsWith('--') && !VALUED.includes(argv[i - 1] ?? ''));
  if (positional.length > 0) return `unexpected positional argument ${positional[0] ?? ''} (pass --repo DIR)`;
  const min = value('--min-score');
  if (min !== null && !/^\d+(?:\.\d+)?$/.test(min)) return '--min-score needs a number';
  const top = value('--top');
  if (top !== null && !/^[1-9]\d*$/.test(top)) return '--top needs a positive integer';
  for (const k of ['--repo', '--out', '--html', '--only']) if (value(k) === '') return `${k} needs a value`;
  return {
    repo: value('--repo') ?? '.', json: argv.includes('--json'), out: value('--out'), html: value('--html'),
    minScore: min === null ? null : Number(min), verbose: argv.includes('--verbose'),
    agent: argv.includes('--agent'), only: value('--only'), top: top === null ? 5 : Number(top),
  };
}

function shellArg(s: string): string {
  return /^[\w./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", String.raw`'\''`)}'`;
}

/** The command that re-runs this grade: the bin relative to the working directory, plus the repo as given. */
function gradeCmd(repo: string): string {
  const bin = relative(process.cwd(), fileURLToPath(import.meta.url)) || 'siso-grade.ts';
  const rel = relative(process.cwd(), resolve(repo));
  const shown = rel === '' ? '.' : rel.startsWith('..') || rel.length > repo.length ? repo : rel;
  return `node ${shellArg(bin)} --repo ${shellArg(shown)}`;
}

/** Stdout for the chosen mode. JSON is the report plus every fix group (all retained samples), byte-stable. */
function output(args: Args, g: Graded, ms: number): { readonly stdout: string; readonly json: string } {
  const cmd = gradeCmd(args.repo);
  const groups = (samples: number, only: string | null = null): FixGroup[] => fixGroups(g.report, g.facts, SIGNALS, { cmd, samples }, only);
  const json = canonicalJson({ ...g.report, groups: groups(ALL_SAMPLES) });
  if (args.agent) {
    const picked = groups(args.verbose ? ALL_SAMPLES : SAMPLES, args.only);
    return { stdout: renderAgent(g.report, { groups: picked, top: args.only === null ? args.top : picked.length, runtimeMs: ms, cmd }), json };
  }
  return { stdout: args.json ? json : renderText(g.report, ms, args.verbose, { groups: groups(1), agentCmd: `${cmd} --agent` }), json };
}

export function main(argv: readonly string[]): number {
  if (argv.includes('--help')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n${USAGE}`);
    return 2;
  }
  const t0 = performance.now();
  const graded = gradeRepoWithFacts(resolve(args.repo));
  const ms = Math.round(performance.now() - t0);
  const { stdout, json } = output(args, graded, ms);
  if (args.out !== null) writeFileSync(resolve(args.out), json);
  if (args.html !== null) writeFileSync(resolve(args.html), renderHtml(graded.report));
  process.stdout.write(stdout);
  if (args.minScore !== null && graded.report.overall < args.minScore) {
    process.stderr.write(`score ${graded.report.overall.toFixed(2)} is below --min-score ${args.minScore}\n`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
