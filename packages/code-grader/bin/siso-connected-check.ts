// siso-connected-check: verify declared parts are reachable at runtime from real starting points.
//   node packages/code-grader/bin/siso-connected-check.ts [--repo DIR] [--config FILE] [--as-of YYYY-MM-DD] [--json]
// Exit: 0 all declared parts connected or validly waived, 1 unwaived tests-only/unconnected or invalid/expired waiver,
// 2 bad arguments or unreadable/invalid config file.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  canonicalJson, censusAt, censusData, checkConnectedPartsAt, formatCensusText, formatConnectedPartsText, parseCensusConfig, parseConnectedConfig,
} from '../kit/index.ts';

const USAGE = 'usage: siso-connected-check [--repo DIR] [--config FILE] [--as-of YYYY-MM-DD] [--json]\n'
  + '       siso-connected-check --census [--strict] [--explain FILE] [--repo DIR] [--config FILE] [--json]\n';
const VALUED = ['--repo', '--config', '--as-of', '--explain'];
const FLAGS = ['--json', '--help', '--census', '--strict'];

export interface ConnectedCheckArgs {
  readonly repo: string;
  readonly config: string;
  readonly asOf: string | undefined;
  readonly json: boolean;
  readonly census: boolean;
  readonly strict: boolean;
  readonly explain: string | undefined;
}

export function parseConnectedCheckArgs(argv: readonly string[]): ConnectedCheckArgs | string {
  const value = (name: string): string | null => {
    const i = argv.indexOf(name);
    return i < 0 ? null : argv[i + 1] ?? '';
  };
  const known = new Set([...VALUED, ...FLAGS]);
  const unknown = argv.filter((a, i) => a.startsWith('--') && !known.has(a) && !VALUED.includes(argv[i - 1] ?? ''));
  if (unknown.length > 0) return `unknown option ${unknown[0] ?? ''}`;
  const positional = argv.filter((a, i) => !a.startsWith('--') && !VALUED.includes(argv[i - 1] ?? ''));
  if (positional.length > 0) return `unexpected positional argument ${positional[0] ?? ''}`;
  for (const k of VALUED) if (value(k) === '') return `${k} needs a value`;
  return {
    repo: value('--repo') ?? '.',
    config: value('--config') ?? 'connected-parts.json',
    asOf: value('--as-of') ?? undefined,
    json: argv.includes('--json'),
    census: argv.includes('--census') || argv.includes('--explain'),
    strict: argv.includes('--strict'),
    explain: value('--explain') ?? undefined,
  };
}

// Exit: 0 measured (and, with --strict, no failure), 1 strict failure, 2 bad config or nothing measured.
function runCensus(repo: string, cfgPath: string, raw: unknown, args: ConnectedCheckArgs): number {
  const config = parseCensusConfig(raw);
  if (typeof config === 'string') {
    process.stderr.write(`siso-connected-check: invalid config ${cfgPath}: ${config}\n`);
    return 2;
  }
  const report = censusAt(repo, config);
  if (args.explain !== undefined) {
    const chain = report.chainFor(args.explain);
    const use = report.files.find((f) => f.file === args.explain)?.use ?? 'not counted';
    process.stdout.write(`${use} ${args.explain}\n${chain.length > 1 ? `  ${chain.join('\n  -> ')}\n` : ''}`);
    return report.measured ? 0 : 2;
  }
  process.stdout.write(args.json ? canonicalJson(censusData(report)) : formatCensusText(report));
  if (!report.measured) return 2;
  return args.strict && report.failures.length > 0 ? 1 : 0;
}

export function runConnectedCheckCli(argv: readonly string[]): number {
  if (argv.includes('--help')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parseConnectedCheckArgs(argv);
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n${USAGE}`);
    return 2;
  }
  const repo = resolve(args.repo);
  const cfgPath = isAbsolute(args.config)
    ? args.config
    : existsSync(join(repo, args.config)) ? join(repo, args.config) : resolve(args.config);
  if (!existsSync(cfgPath)) {
    process.stderr.write(`siso-connected-check: config not found: ${cfgPath}\n`);
    return 2;
  }
  let raw: unknown;
  try {
    const text = readFileSync(cfgPath, 'utf8');
    const parsed: unknown = JSON.parse(text);
    raw = parsed;
  } catch (err: unknown) {
    process.stderr.write(`siso-connected-check: invalid JSON in ${cfgPath}: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (args.census) return runCensus(repo, cfgPath, raw, args);
  if (args.strict) {
    process.stderr.write(`--strict goes with --census; the declared-parts check already fails on its own\n${USAGE}`);
    return 2;
  }
  const config = parseConnectedConfig(raw);
  if (typeof config === 'string') {
    process.stderr.write(`siso-connected-check: invalid config ${cfgPath}: ${config}\n`);
    return 2;
  }
  const report = checkConnectedPartsAt(repo, config, args.asOf === undefined ? {} : { asOf: args.asOf });
  process.stdout.write(args.json ? canonicalJson(report) : formatConnectedPartsText(report));
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = runConnectedCheckCli(process.argv.slice(2));
