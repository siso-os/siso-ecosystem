// SPDX-License-Identifier: MIT
// Unified `bedrock bench` orchestrator: zero-config 7-dimension scorecard for any repository.
// Delegates each dimension to focused modules under packages/bench/unified/ and exposes CLI + API entrypoints.
import { existsSync, statSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { collectFacts, letter, scoreFacts } from '../code-grader/index.ts';
import { isRecord } from '../contract/contract.api.ts';
import { scoreAgentReadiness } from './unified/agent-readiness.ts';
import { CAPS_UNIFIED, scoreHygiene, SIGNALS_L1_TO_4 } from './unified/hygiene.ts';
import { scanJsSkippedTests, scoreLatency } from './unified/latency.ts';
import { buildAgentPunchList, buildBadges, emitBadges, formatAgentNdjson, formatHumanScorecard } from './unified/render.ts';
import { scoreScars } from './unified/scars.ts';
import { scoreSecurity } from './unified/security.ts';
import { round2, UNIFIED_AGENT_SCHEMA, UNIFIED_BENCH_SCHEMA } from './unified/types.ts';
import type {
  AgentFixItem,
  BenchBadges,
  BenchHit,
  BenchMode,
  CeilingHit,
  DimensionFinding,
  DimensionId,
  DimensionScore,
  DimensionStatus,
  PartnerMetric,
  ShieldsBadge,
  UnifiedBenchArgs,
  UnifiedBenchOptions,
  UnifiedBenchScorecard,
} from './unified/types.ts';
import { scoreWeb } from './unified/web.ts';
import { scoreWeight } from './unified/weight.ts';

export { buildBadges, emitBadges, formatAgentNdjson, formatHumanScorecard, UNIFIED_AGENT_SCHEMA, UNIFIED_BENCH_SCHEMA };
export type {
  AgentFixItem,
  BenchBadges,
  BenchHit,
  BenchMode,
  CeilingHit,
  DimensionFinding,
  DimensionId,
  DimensionScore,
  DimensionStatus,
  PartnerMetric,
  ShieldsBadge,
  UnifiedBenchArgs,
  UnifiedBenchOptions,
  UnifiedBenchScorecard,
};

const USAGE = [
  'usage: bedrock-bench [dir] [--fast | --full] [--json] [--agent] [--min-score N] [--emit-badges <dir>] [--top N]',
  '',
  '  [dir]                Target repository directory (default: .)',
  '  --fast               Static zero-RAM audit across all 7 dimensions (default)',
  '  --full               Adds timed compiler/lint probes when locally available',
  '  --json               Emit canonical siso.bench-scorecard/1 JSON to stdout',
  '  --agent              Emit NDJSON punch list ranked by pointsPerEdit',
  '  --min-score N        Exit 1 if overall score is below N',
  '  --emit-badges <dir>  Write Shields.io schemaVersion 1 JSON badges',
  '  --top N              Max fix lines in --agent output (default: 10)',
  '',
].join('\n');

function resolveTargetMeta(root: string, factsJson: unknown, displayTarget: string | undefined): { readonly name: string; readonly path: string } {
  const pkgName = isRecord(factsJson) && typeof factsJson['name'] === 'string' && factsJson['name'].trim() !== ''
    ? factsJson['name'].trim()
    : null;
  const name = pkgName ?? (basename(root) || 'repo');
  const relToCwd = relative(process.cwd(), root);
  const pathShown = displayTarget
    ?? (relToCwd === '' ? '.' : (!relToCwd.startsWith('..') && !relToCwd.startsWith('/') ? relToCwd : name));
  return { name, path: pathShown };
}

export function runUnifiedBench(targetDir: string, options: UnifiedBenchOptions = {}): UnifiedBenchScorecard {
  const mode: BenchMode = options.mode ?? 'fast';
  const root = resolve(targetDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`target directory does not exist: ${targetDir}`);
  }
  const t0 = performance.now();
  const facts = collectFacts(root);
  const grade = scoreFacts(facts, SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const jsSkipHits = scanJsSkippedTests(facts);
  const totalSkipCount = (grade.caps.find((c) => c.id === 'skipped-test')?.count ?? 0) + jsSkipHits.length;

  const latency = scoreLatency(root, facts, totalSkipCount, mode);
  const hygieneRes = scoreHygiene(grade, jsSkipHits);
  const securityRes = scoreSecurity(root, facts, grade);
  const dimensions: DimensionScore[] = [
    latency,
    hygieneRes.dimension,
    securityRes.dimension,
    scoreScars(root, facts),
    scoreWeight(root, facts),
    scoreWeb(facts),
    scoreAgentReadiness(root),
  ];
  const ceilings = [...securityRes.ceilings, ...hygieneRes.ceilings].toSorted(
    (a, b) => a.ceiling - b.ceiling || a.id.localeCompare(b.id),
  );
  const measured = dimensions.filter((d) => d.status === 'MEASURED' && d.score !== null);
  const rawOverall = measured.length === 0
    ? 0
    : round2(measured.reduce((sum, d) => sum + (d.score ?? 0), 0) / measured.length);
  const overall = round2(ceilings.reduce((acc, c) => (c.binding ? Math.min(acc, c.ceiling) : acc), rawOverall));
  const gradeLetter = letter(overall);
  const meta = resolveTargetMeta(root, facts.json('package.json'), options.displayTarget);

  return {
    schema: UNIFIED_BENCH_SCHEMA,
    generatedAt: new Date().toISOString(),
    target: {
      name: meta.name,
      path: meta.path,
      files: facts.files.length,
      tsFiles: facts.code.length,
      testFiles: Math.max(Number(latency.metrics['detectedTestFiles'] ?? 0), facts.tests.length),
    },
    mode,
    elapsedMs: Math.round(performance.now() - t0),
    rawOverall,
    overall,
    grade: gradeLetter,
    ceilings,
    dimensions,
    agentPunchList: buildAgentPunchList(rawOverall, overall, ceilings, dimensions, grade, facts, measured.length),
    badges: buildBadges(overall, gradeLetter),
  };
}

function parseNumericArg(flag: string, value: string | undefined, min: number, max: number | null): number | string {
  const re = max === null ? /^[1-9]\d*$/ : /^\d+(?:\.\d+)?$/;
  if (value === undefined || !re.test(value)) {
    return max === null ? `${flag} requires a positive integer` : `${flag} requires a number between ${min} and ${max}`;
  }
  const n = Number(value);
  if (n < min || (max !== null && n > max)) return `${flag} must be between ${min} and ${max}`;
  return n;
}

export function parseUnifiedBenchArgs(argv: readonly string[]): UnifiedBenchArgs | string {
  let dir: string | null = null;
  let mode: BenchMode = 'fast';
  let json = false;
  let agent = false;
  let minScore: number | null = null;
  let emitBadgesDir: string | null = null;
  let top = 10;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    switch (a) {
      case '--help':
      case '-h': help = true; break;
      case '--fast': mode = 'fast'; break;
      case '--full': mode = 'full'; break;
      case '--json': json = true; break;
      case '--agent': agent = true; break;
      case '--repo': {
        const v = argv[++i];
        if (!v) return '--repo requires a directory path';
        dir = v;
        break;
      }
      case '--min-score': {
        const parsed = parseNumericArg('--min-score', argv[++i], 0, 100);
        if (typeof parsed === 'string') return parsed;
        minScore = parsed;
        break;
      }
      case '--emit-badges': {
        const v = argv[++i];
        if (!v) return '--emit-badges requires an output directory';
        emitBadgesDir = v;
        break;
      }
      case '--top': {
        const parsed = parseNumericArg('--top', argv[++i], 1, null);
        if (typeof parsed === 'string') return parsed;
        top = parsed;
        break;
      }
      default:
        if (a.startsWith('-')) return `unknown option: ${a}`;
        if (dir !== null) return `unexpected extra positional argument: ${a}`;
        dir = a;
        break;
    }
  }
  return { dir: dir ?? '.', mode, json, agent, minScore, emitBadges: emitBadgesDir, top, help };
}

export function unifiedBenchMain(argv: readonly string[]): number {
  const parsed = parseUnifiedBenchArgs(argv);
  if (typeof parsed === 'string') {
    process.stderr.write(`bedrock-bench: ${parsed}\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  let card: UnifiedBenchScorecard;
  try {
    card = runUnifiedBench(parsed.dir, { mode: parsed.mode });
  } catch (err: unknown) {
    process.stderr.write(`bedrock-bench: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (parsed.emitBadges !== null) emitBadges(card, parsed.emitBadges);
  if (parsed.agent) process.stdout.write(formatAgentNdjson(card, parsed.top));
  else if (parsed.json) process.stdout.write(`${JSON.stringify(card, null, 2)}\n`);
  else process.stdout.write(formatHumanScorecard(card));
  if (parsed.minScore !== null && card.overall < parsed.minScore) {
    process.stderr.write(`bedrock-bench: overall score ${card.overall.toFixed(2)} is below --min-score ${parsed.minScore}\n`);
    return 1;
  }
  return 0;
}
