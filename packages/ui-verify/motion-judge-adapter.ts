// motion-judge-adapter: fail-closed adapter for CC0-1.0 andcross-studio/motion-judge v2.2.0
// (deterministic flash/jump/backtrack/pop/freeze motion QA + layout-aware PNG compare).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import type { GateExit } from './ui-gate.ts';

export type MotionJudgeTarget = 'linux-x86_64' | 'macos-arm64';

export interface MotionJudgeReleaseAsset {
  readonly archive: string;
  readonly url: string;
  readonly sha256: string;
}

export interface MotionJudgeReleaseManifest {
  readonly repo: string;
  readonly version: string;
  readonly license: string;
  readonly assets: Readonly<Record<MotionJudgeTarget, MotionJudgeReleaseAsset>>;
}

export const MOTION_JUDGE_RELEASE: MotionJudgeReleaseManifest = {
  repo: 'andcross-studio/motion-judge',
  version: '2.2.0',
  license: 'CC0-1.0',
  assets: {
    'linux-x86_64': {
      archive: 'motion-judge-linux-x86_64.tar.gz',
      url: 'https://github.com/andcross-studio/motion-judge/releases/download/v2.2.0/motion-judge-linux-x86_64.tar.gz',
      sha256: 'e8915797860abbbdf9cbcc4ad6f513cdff280a651b0e86c2fb6edfe3aff0742b',
    },
    'macos-arm64': {
      archive: 'motion-judge-macos-arm64.tar.gz',
      url: 'https://github.com/andcross-studio/motion-judge/releases/download/v2.2.0/motion-judge-macos-arm64.tar.gz',
      sha256: '597396f00669220eab540c773d7dfa8a18f13c22e21bb908ff9a150684909ee4',
    },
  },
};

export interface MotionJudgeLookupOptions {
  readonly bin?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly cacheDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly home?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
}

export type MotionJudgeBinaryLookup =
  | {
      readonly ok: true;
      readonly path: string;
      readonly sha256: string;
      readonly source: 'explicit' | 'env' | 'cache' | 'local-bin' | 'path';
    }
  | {
      readonly ok: false;
      readonly reason: 'missing' | 'sha256-mismatch' | 'invalid-sha256';
      readonly path: string | null;
      readonly actualSha256: string | null;
      readonly expectedSha256: string | null;
      readonly searched: readonly string[];
      readonly message: string;
    };

export interface MotionJudgeAnalyzeOptions extends MotionJudgeLookupOptions {
  readonly touch?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface MotionJudgeInPlaceBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export type MotionJudgeSeverity = 'low' | 'medium' | 'high';

export interface MotionJudgeCompareOptions extends MotionJudgeLookupOptions {
  readonly picture?: string | undefined;
  readonly jsonOutPath?: string | undefined;
  readonly inPlace?: MotionJudgeInPlaceBox | undefined;
  readonly offset?: readonly [number, number] | undefined;
  readonly levels?: number | undefined;
  readonly minSeverity?: MotionJudgeSeverity | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface MotionJudgeEvent {
  readonly frame: number;
  readonly ms: number;
  readonly kind: string;
  readonly size: number | null;
  readonly y: number | null;
  readonly bottom: number | null;
  readonly bands: number | null;
  readonly text: string;
}

export interface MotionJudgeNote {
  readonly ms: number;
  readonly kind: string;
  readonly text: string;
}

export interface MotionJudgeVideoReport {
  readonly video: string;
  readonly result: 'clean' | 'findings' | 'unreadable';
  readonly frames: number;
  readonly seconds: number;
  readonly movingFrames: number;
  readonly events: readonly MotionJudgeEvent[];
  readonly finger: readonly MotionJudgeEvent[];
  readonly notes: readonly MotionJudgeNote[];
}

export interface MotionJudgeReport {
  readonly schema: string;
  readonly videos: readonly MotionJudgeVideoReport[];
}

export interface MotionJudgeDifference {
  readonly n: number;
  readonly kind: string;
  readonly what: string;
  readonly severity: MotionJudgeSeverity;
  readonly dx: number | null;
  readonly dy: number | null;
  readonly dw: number | null;
  readonly dh: number | null;
  readonly firstColour: string | null;
  readonly secondColour: string | null;
  readonly note: string;
}

export interface MotionJudgeCompareReport {
  readonly schema: string;
  readonly differences: readonly MotionJudgeDifference[];
  readonly scrollPx: number;
  readonly outOfViewCount: number;
}

export interface MotionJudgeGateResult<TReport> {
  readonly exit: GateExit;
  readonly tool: 'motion-judge' | 'motion-judge-compare';
  readonly checked: number;
  readonly findings: readonly string[];
  readonly launched: boolean;
  readonly binaryPath: string | null;
  readonly binarySha256: string | null;
  readonly report: TReport | null;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;
const SEVERITY_RANK: Readonly<Record<MotionJudgeSeverity, number>> = { low: 1, medium: 2, high: 3 };

/** Maps Node platform+arch to the published motion-judge v2.2.0 asset key, or null if unsupported. */
export function motionJudgeTargetKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): MotionJudgeTarget | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  return null;
}

function isRegularFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function installHintFor(target: MotionJudgeTarget | null): string {
  const asset = target === null ? MOTION_JUDGE_RELEASE.assets['linux-x86_64'] : MOTION_JUDGE_RELEASE.assets[target];
  return `install motion-judge v${MOTION_JUDGE_RELEASE.version} (${asset.url}, sha256=${asset.sha256}) into ~/.local/bin/motion-judge`;
}

/**
 * Deterministic binary lookup for CC0-1.0 andcross-studio/motion-judge v2.2.0 with optional SHA256 check.
 * Order: explicit opts.bin -> $SISO_MOTION_JUDGE_BIN -> cached release dir -> ~/.local/bin/motion-judge -> $PATH.
 */
export function resolveMotionJudgeBinary(opts: MotionJudgeLookupOptions = {}): MotionJudgeBinaryLookup {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const target = motionJudgeTargetKey(platform, arch);
  const rawExpected = opts.expectedSha256 ?? env['SISO_MOTION_JUDGE_SHA256'];
  const expected = rawExpected !== undefined && rawExpected.trim() !== '' ? rawExpected.trim().toLowerCase() : null;
  if (expected !== null && !SHA256_RE.test(expected)) {
    return {
      ok: false,
      reason: 'invalid-sha256',
      path: null,
      actualSha256: null,
      expectedSha256: expected,
      searched: [],
      message: `motion-judge: expectedSha256 must be 64 hex chars (got "${expected}")`,
    };
  }

  const candidates: Array<{ readonly path: string; readonly source: 'explicit' | 'env' | 'cache' | 'local-bin' | 'path' }> = [];
  if (opts.bin !== undefined && opts.bin.trim() !== '') {
    candidates.push({ path: opts.bin, source: 'explicit' });
  } else {
    const fromEnv = env['SISO_MOTION_JUDGE_BIN']?.trim() ?? '';
    if (fromEnv !== '') candidates.push({ path: fromEnv, source: 'env' });
    const cacheRoot = opts.cacheDir ?? env['SISO_BIN_CACHE'] ?? join(home, '.cache', 'siso', 'bin');
    if (target !== null) {
      candidates.push({
        path: join(cacheRoot, 'motion-judge', `v${MOTION_JUDGE_RELEASE.version}`, target, 'motion-judge'),
        source: 'cache',
      });
    }
    candidates.push({ path: join(home, '.local', 'bin', 'motion-judge'), source: 'local-bin' });
    for (const dir of (env['PATH'] ?? '').split(delimiter)) {
      if (dir !== '') candidates.push({ path: join(dir, 'motion-judge'), source: 'path' });
    }
  }

  const searched: string[] = [];
  for (const cand of candidates) {
    searched.push(cand.path);
    if (!isRegularFile(cand.path)) continue;
    const actualSha256 = sha256OfFile(cand.path);
    if (expected !== null && actualSha256 !== expected) {
      return {
        ok: false,
        reason: 'sha256-mismatch',
        path: cand.path,
        actualSha256,
        expectedSha256: expected,
        searched,
        message: `motion-judge: SHA256 mismatch for ${cand.path} (expected ${expected}, got ${actualSha256})`,
      };
    }
    return { ok: true, path: cand.path, sha256: actualSha256, source: cand.source };
  }

  return {
    ok: false,
    reason: 'missing',
    path: null,
    actualSha256: null,
    expectedSha256: expected,
    searched,
    message: `motion-judge is MISSING: ${installHintFor(target)}; this gate never passes unrun`,
  };
}

/** Builds exact CLI args for `motion-judge <videos...> --json [--touch <file>]`. */
export function motionJudgeAnalyzeArgs(
  videos: readonly string[],
  opts: MotionJudgeAnalyzeOptions = {},
): string[] {
  const args = [...videos];
  if (opts.touch !== undefined) args.push('--touch', opts.touch);
  args.push('--json');
  return args;
}

/** Builds exact CLI args for `motion-judge compare <first.png> <second.png> --json <file>`. */
export function motionJudgeCompareArgs(
  firstPng: string,
  secondPng: string,
  jsonOutPath: string,
  opts: MotionJudgeCompareOptions = {},
): string[] {
  const args = ['compare', firstPng, secondPng, '--json', jsonOutPath];
  if (opts.picture !== undefined) args.push('--picture', opts.picture);
  if (opts.inPlace !== undefined) {
    const b = opts.inPlace;
    args.push('--in-place', `${String(b.x0)},${String(b.y0)},${String(b.x1)},${String(b.y1)}`);
  }
  if (opts.offset !== undefined) args.push('--offset', `${String(opts.offset[0])},${String(opts.offset[1])}`);
  if (opts.levels !== undefined) args.push('--levels', String(opts.levels));
  return args;
}

const numOrNull = (rec: Readonly<Record<string, unknown>>, key: string): number | null => {
  const v = rec[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

const numOrZero = (rec: Readonly<Record<string, unknown>>, key: string): number => numOrNull(rec, key) ?? 0;

const strOr = (rec: Readonly<Record<string, unknown>>, key: string, fallback = ''): string => {
  const v = rec[key];
  return typeof v === 'string' ? v : fallback;
};

function parseEvents(raw: unknown): MotionJudgeEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: MotionJudgeEvent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    out.push({
      frame: numOrZero(item, 'frame'),
      ms: numOrZero(item, 'ms'),
      kind: strOr(item, 'kind', 'unknown'),
      size: numOrNull(item, 'size'),
      y: numOrNull(item, 'y'),
      bottom: numOrNull(item, 'bottom'),
      bands: numOrNull(item, 'bands'),
      text: strOr(item, 'text'),
    });
  }
  return out;
}

function parseNotes(raw: unknown): MotionJudgeNote[] {
  if (!Array.isArray(raw)) return [];
  const out: MotionJudgeNote[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    out.push({
      ms: numOrZero(item, 'ms'),
      kind: strOr(item, 'kind', 'note'),
      text: strOr(item, 'text'),
    });
  }
  return out;
}

/** Parses `motion-judge --json` (`motion-judge/1`) output without unsafe casts. */
export function parseMotionJudgeReport(stdout: string): MotionJudgeReport {
  const parsed: unknown = parseJson(stdout.trim());
  if (!isRecord(parsed)) throw new Error('motion-judge: JSON output must be an object');
  const schema = strOr(parsed, 'schema');
  if (schema !== 'motion-judge/1') {
    throw new Error(`motion-judge: unexpected schema "${schema}" (expected "motion-judge/1")`);
  }
  const rawVideos = parsed['videos'];
  if (!Array.isArray(rawVideos)) throw new Error('motion-judge: missing videos array');
  const videos: MotionJudgeVideoReport[] = [];
  for (const item of rawVideos) {
    if (!isRecord(item)) continue;
    const rawResult = strOr(item, 'result');
    const result: MotionJudgeVideoReport['result'] =
      rawResult === 'clean' || rawResult === 'findings' || rawResult === 'unreadable' ? rawResult : 'unreadable';
    videos.push({
      video: strOr(item, 'video'),
      result,
      frames: numOrZero(item, 'frames'),
      seconds: numOrZero(item, 'seconds'),
      movingFrames: numOrZero(item, 'moving_frames'),
      events: parseEvents(item['events']),
      finger: parseEvents(item['finger']),
      notes: parseNotes(item['notes']),
    });
  }
  return { schema, videos };
}

function parseSeverity(raw: unknown): MotionJudgeSeverity {
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw;
  return 'medium';
}

/** Parses `motion-judge compare --json FILE` (`motion-judge-compare/1`) output without unsafe casts. */
export function parseMotionJudgeCompareReport(jsonText: string): MotionJudgeCompareReport {
  const parsed: unknown = parseJson(jsonText.trim());
  if (!isRecord(parsed)) throw new Error('motion-judge compare: JSON output must be an object');
  const schema = strOr(parsed, 'schema');
  if (schema !== 'motion-judge-compare/1') {
    throw new Error(`motion-judge compare: unexpected schema "${schema}" (expected "motion-judge-compare/1")`);
  }
  const rawDiffs = parsed['differences'];
  if (!Array.isArray(rawDiffs)) throw new Error('motion-judge compare: missing differences array');
  const differences: MotionJudgeDifference[] = [];
  for (const item of rawDiffs) {
    if (!isRecord(item)) continue;
    differences.push({
      n: numOrZero(item, 'n'),
      kind: strOr(item, 'kind', 'changed'),
      what: strOr(item, 'what', 'region'),
      severity: parseSeverity(item['severity']),
      dx: numOrNull(item, 'dx'),
      dy: numOrNull(item, 'dy'),
      dw: numOrNull(item, 'dw'),
      dh: numOrNull(item, 'dh'),
      firstColour: typeof item['first_colour'] === 'string' ? item['first_colour'] : null,
      secondColour: typeof item['second_colour'] === 'string' ? item['second_colour'] : null,
      note: strOr(item, 'note'),
    });
  }
  const outOfView = Array.isArray(parsed['out_of_view']) ? parsed['out_of_view'].length : 0;
  return {
    schema,
    differences,
    scrollPx: numOrZero(parsed, 'scroll_px'),
    outOfViewCount: outOfView,
  };
}

function failResult<TReport>(
  tool: MotionJudgeGateResult<TReport>['tool'],
  why: string,
  binaryPath: string | null = null,
  binarySha256: string | null = null,
  launched = false,
): MotionJudgeGateResult<TReport> {
  return { exit: 2, tool, checked: 0, findings: [why], launched, binaryPath, binarySha256, report: null };
}

/** Runs `motion-judge <videos...> --json` fail-closed for flash/jump/backtrack/pop/freeze regressions. */
export function runMotionJudge(
  videos: readonly string[],
  opts: MotionJudgeAnalyzeOptions = {},
): MotionJudgeGateResult<MotionJudgeReport> {
  const tool = 'motion-judge';
  if (videos.length === 0) return failResult(tool, 'motion-judge requires at least one video path');
  if (opts.touch !== undefined && videos.length > 1) {
    return failResult(tool, 'motion-judge --touch accepts only one video at a time');
  }
  for (const v of videos) {
    if (!isRegularFile(v)) return failResult(tool, `missing video input: ${v}`);
  }
  if (opts.touch !== undefined && !isRegularFile(opts.touch)) {
    return failResult(tool, `missing --touch file: ${opts.touch}`);
  }
  const bin = resolveMotionJudgeBinary(opts);
  if (!bin.ok) return failResult(tool, bin.message, bin.path, bin.actualSha256);

  const args = motionJudgeAnalyzeArgs(videos, opts);
  const proc = spawnSync(bin.path, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, maxBuffer: 16 << 20 });
  if (proc.error !== undefined) {
    return failResult(tool, `motion-judge spawn failed: ${proc.error.message}`, bin.path, bin.sha256);
  }
  if (proc.status !== 0 && proc.status !== 1) {
    return failResult(tool, `motion-judge exited ${String(proc.status)}: ${(proc.stderr || proc.stdout).trim().slice(-300)}`, bin.path, bin.sha256, true);
  }
  let report: MotionJudgeReport;
  try {
    report = parseMotionJudgeReport(proc.stdout);
  } catch (e) {
    return failResult(tool, `motion-judge invalid JSON: ${e instanceof Error ? e.message : String(e)}`, bin.path, bin.sha256, true);
  }
  if (report.videos.length === 0) {
    return failResult(tool, 'motion-judge returned 0 analyzed videos: failing closed', bin.path, bin.sha256, true);
  }

  let totalFrames = 0;
  const findings: string[] = [];
  for (const v of report.videos) {
    if (v.result === 'unreadable' || v.frames <= 0) {
      return failResult(tool, `motion-judge could not read ${v.video || 'video'} (${String(v.frames)} frames)`, bin.path, bin.sha256, true);
    }
    totalFrames += v.frames;
    for (const ev of v.events) {
      findings.push(`${v.video} @${String(ev.ms)}ms [frame ${String(ev.frame)}] ${ev.kind}${ev.text ? `: ${ev.text}` : ''}`);
    }
    for (const fg of v.finger) {
      findings.push(`${v.video} @${String(fg.ms)}ms [touch] ${fg.kind}${fg.text ? `: ${fg.text}` : ''}`);
    }
    if (v.result === 'findings' && v.events.length === 0 && v.finger.length === 0) {
      findings.push(`${v.video}: motion-judge reported findings with empty event list`);
    }
  }
  const failed = proc.status === 1 || findings.length > 0;
  if (failed && findings.length === 0) findings.push('motion-judge exited 1 without structured events');
  return {
    exit: failed ? 1 : 0,
    tool,
    checked: totalFrames,
    findings,
    launched: true,
    binaryPath: bin.path,
    binarySha256: bin.sha256,
    report,
  };
}

/** Runs `motion-judge compare <first.png> <second.png> --json <file>` fail-closed. */
export function runMotionJudgeCompare(
  firstPng: string,
  secondPng: string,
  opts: MotionJudgeCompareOptions = {},
): MotionJudgeGateResult<MotionJudgeCompareReport> {
  const tool = 'motion-judge-compare';
  if (!isRegularFile(firstPng)) return failResult(tool, `missing first image: ${firstPng}`);
  if (!isRegularFile(secondPng)) return failResult(tool, `missing second image: ${secondPng}`);
  const bin = resolveMotionJudgeBinary(opts);
  if (!bin.ok) return failResult(tool, bin.message, bin.path, bin.actualSha256);

  const ownedTmp = opts.jsonOutPath === undefined ? mkdtempSync(join(tmpdir(), 'siso-motion-judge-')) : null;
  const jsonOutPath = opts.jsonOutPath ?? join(ownedTmp ?? tmpdir(), 'compare.json');
  try {
    const args = motionJudgeCompareArgs(firstPng, secondPng, jsonOutPath, opts);
    const proc = spawnSync(bin.path, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 << 20 });
    if (proc.error !== undefined) {
      return failResult(tool, `motion-judge compare spawn failed: ${proc.error.message}`, bin.path, bin.sha256);
    }
    if (proc.status !== 0 && proc.status !== 1) {
      return failResult(
        tool,
        `motion-judge compare exited ${String(proc.status)}: ${(proc.stderr || proc.stdout).trim().slice(-300)}`,
        bin.path,
        bin.sha256,
        true,
      );
    }
    if (!isRegularFile(jsonOutPath)) {
      return failResult(tool, `motion-judge compare did not write JSON report at ${jsonOutPath}`, bin.path, bin.sha256, true);
    }
    let report: MotionJudgeCompareReport;
    try {
      report = parseMotionJudgeCompareReport(readFileSync(jsonOutPath, 'utf8'));
    } catch (e) {
      return failResult(tool, `motion-judge compare invalid JSON: ${e instanceof Error ? e.message : String(e)}`, bin.path, bin.sha256, true);
    }
    const minRank = SEVERITY_RANK[opts.minSeverity ?? 'low'];
    const matching = report.differences.filter((d) => SEVERITY_RANK[d.severity] >= minRank);
    const findings = matching.map((d) => {
      const delta = d.dx !== null || d.dy !== null ? ` (dx=${String(d.dx ?? 0)}, dy=${String(d.dy ?? 0)})` : '';
      return `#${String(d.n)} [${d.severity}] ${d.kind} ${d.what}${delta}${d.note ? `: ${d.note}` : ''}`;
    });
    const failed = findings.length > 0 || (opts.minSeverity === undefined && proc.status === 1);
    if (failed && findings.length === 0) findings.push('motion-judge compare exited 1 with no differences listed');
    return {
      exit: failed ? 1 : 0,
      tool,
      checked: 1,
      findings,
      launched: true,
      binaryPath: bin.path,
      binarySha256: bin.sha256,
      report,
    };
  } finally {
    if (ownedTmp !== null) rmSync(ownedTmp, { recursive: true, force: true });
  }
}
