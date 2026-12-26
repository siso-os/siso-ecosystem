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
import type { AgentFixItem, BenchBadges, BenchHit, BenchMode, CeilingHit, DimensionFinding, DimensionId } from './unified/types.ts';
import type { DimensionScore, DimensionStatus, PartnerMetric, ShieldsBadge } from './unified/types.ts';
import type { UnifiedBenchArgs, UnifiedBenchOptions, UnifiedBenchScorecard } from './unified/types.ts';
import { scoreWeb } from './unified/web.ts';
import { scoreWeight } from './unified/weight.ts';

export { buildBadges, emitBadges, formatAgentNdjson, formatHumanScorecard, UNIFIED_AGENT_SCHEMA, UNIFIED_BENCH_SCHEMA };
export type { AgentFixItem, BenchBadges, BenchHit, BenchMode, CeilingHit, DimensionFinding, DimensionId };
export type { DimensionScore, DimensionStatus, PartnerMetric, ShieldsBadge, UnifiedBenchArgs, UnifiedBenchOptions, UnifiedBenchScorecard };

const USAGE = 'usage: bedrock-bench [dir] [--fast | --full] [--json] [--agent] [--min-score N] [--emit-badges <dir>] [--top N]\n';

function resolveTargetMeta(root: string, factsJson: unknown, displayTarget: string | undefined): { readonly name: string; readonly path: string } {
  const pkgName = isRecord(factsJson) && typeof factsJson['name'] === 'string' && factsJson['name'].trim() !== '' ? factsJson['name'].trim() : null;
  const name = pkgName ?? (basename(root) || 'repo');
  const relToCwd = relative(process.cwd(), root);
  const pathShown = displayTarget ?? (relToCwd === '' ? '.' : !relToCwd.startsWith('..') && !relToCwd.startsWith('/') ? relToCwd : name);
  return { name, path: pathShown };
}

export function runUnifiedBench(targetDir: string, options: UnifiedBenchOptions = {}): UnifiedBenchScorecard {
  const mode: BenchMode = options.mode ?? 'fast';
  const root = resolve(targetDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`target directory does not exist: ${targetDir}`);
  const t0 = performance.now();
  const facts = collectFacts(root);
  const grade = scoreFacts(facts, SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const jsSkipHits = scanJsSkippedTests(facts);
  const totalSkipCount = (grade.caps.find((c) => c.id === 'skipped-test')?.count ?? 0) + jsSkipHits.length;
  const latency = scoreLatency(root, facts, totalSkipCount, mode);
  const hygieneRes = scoreHygiene(grade, jsSkipHits);
  const securityRes = scoreSecurity(root, facts, grade);
  const dimensions: DimensionScore[] = [
    latency, hygieneRes.dimension, securityRes.dimension, scoreScars(root, facts), scoreWeight(root, facts), scoreWeb(facts), scoreAgentReadiness(root),
  ];
  const ceilings = [...securityRes.ceilings, ...hygieneRes.ceilings].toSorted((a, b) => a.ceiling - b.ceiling || a.id.localeCompare(b.id));
  const measured = dimensions.filter((d) => d.status === 'MEASURED' && d.score !== null);
  const rawOverall = measured.length === 0 ? 0 : round2(measured.reduce((sum, d) => sum + (d.score ?? 0), 0) / measured.length);
  const overall = round2(ceilings.reduce((acc, c) => (c.binding ? Math.min(acc, c.ceiling) : acc), rawOverall));
  const gradeLetter = letter(overall);
  const meta = resolveTargetMeta(root, facts.json('package.json'), options.displayTarget);
  const testFiles = Number(latency.metrics['detectedTestFiles'] ?? 0);
  const target = { name: meta.name, path: meta.path, files: facts.files.length, tsFiles: facts.code.length, testFiles };
  const agentPunchList = buildAgentPunchList(rawOverall, overall, ceilings, dimensions, grade, facts, measured.length);
  const badges = buildBadges(overall, gradeLetter);
  const elapsedMs = Math.round(performance.now() - t0);
  const metaFields = { generatedAt: new Date().toISOString(), target, mode, elapsedMs, rawOverall, overall, grade: gradeLetter };
  return { schema: UNIFIED_BENCH_SCHEMA, ...metaFields, ceilings, dimensions, agentPunchList, badges };
}

function parseNumericArg(flag: string, value: string | undefined, min: number, max: number | null): number | string {
  const re = max === null ? /^[1-9]\d*$/ : /^\d+(?:\.\d+)?$/;
  const badMsg = max === null ? `${flag} requires a positive integer` : `${flag} requires a number between ${min} and ${max}`;
  if (value === undefined || !re.test(value)) return badMsg;
  const n = Number(value);
  return n < min || (max !== null && n > max) ? `${flag} must be between ${min} and ${max}` : n;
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
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--fast') mode = 'fast';
    else if (a === '--full') mode = 'full';
    else if (a === '--json') json = true;
    else if (a === '--agent') agent = true;
    else if (a === '--repo') {
      const v = argv[++i];
      if (!v) return '--repo requires a directory path';
      dir = v;
    } else if (a === '--min-score') {
      const parsed = parseNumericArg('--min-score', argv[++i], 0, 100);
      if (typeof parsed === 'string') return parsed;
      minScore = parsed;
    } else if (a === '--emit-badges') {
      const v = argv[++i];
      if (!v) return '--emit-badges requires an output directory';
      emitBadgesDir = v;
    } else if (a === '--top') {
      const parsed = parseNumericArg('--top', argv[++i], 1, null);
      if (typeof parsed === 'string') return parsed;
      top = parsed;
    } else if (a.startsWith('-')) return `unknown option: ${a}`;
    else if (dir !== null) return `unexpected extra positional argument: ${a}`;
    else dir = a;
  }
  return { dir: dir ?? '.', mode, json, agent, minScore, emitBadges: emitBadgesDir, top, help };
}

interface UnifiedBenchIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}
const DEFAULT_IO: UnifiedBenchIo = { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } };

export function unifiedBenchMain(argv: readonly string[], io: UnifiedBenchIo = DEFAULT_IO): number {
  const parsed = parseUnifiedBenchArgs(argv);
  if (typeof parsed === 'string') { io.err(`bedrock-bench: ${parsed}\n${USAGE}`); return 2; }
  if (parsed.help) { io.out(USAGE); return 0; }
  let card: UnifiedBenchScorecard;
  try { card = runUnifiedBench(parsed.dir, { mode: parsed.mode }); } catch (err: unknown) {
    io.err(`bedrock-bench: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (parsed.emitBadges !== null) emitBadges(card, parsed.emitBadges);
  if (parsed.agent) io.out(formatAgentNdjson(card, parsed.top));
  else if (parsed.json) io.out(`${JSON.stringify(card, null, 2)}\n`);
  else io.out(formatHumanScorecard(card));
  if (parsed.minScore !== null && card.overall < parsed.minScore) {
    io.err(`bedrock-bench: overall score ${card.overall.toFixed(2)} is below --min-score ${parsed.minScore}\n`);
    return 1;
  }
  return 0;
}
