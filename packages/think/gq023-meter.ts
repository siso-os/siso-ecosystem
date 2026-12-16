// Git measures churn. Only independent, scoped change receipts can supply the cost denominator.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson, unknownKeys } from '../contract/contract.api.ts';
import { divideHalfUp, isCalendarDay, tallyChanges, type CostPerChangeReport } from './token-ledger.ts';
export interface Gq023Report extends Pick<CostPerChangeReport, 'window' | 'receipts' | 'acceptedChanges' | 'pendingChanges' | 'rejected'> {
  readonly schema: 'siso.gq023-meter/1';
  readonly repo: string; readonly headSha: string;
  readonly windowDays: number; readonly asOf: string;
  readonly totalCommits: number; readonly productCommits: number;
  readonly metaOnlyCommits: number; readonly revertedCommits: number;
  readonly acceptedProductCommits: number; // Compatibility alias for acceptedChanges.
  readonly metaChurnExceeded: boolean;
  readonly metaOnlyRatio: number;
  readonly linesAdded: number; readonly linesDeleted: number; readonly deletionRatio: number;
  readonly tokensObserved: number | null;
  readonly costPerAcceptedChangeTokens: number | null;
  readonly hasRemote: boolean;
  readonly exit: 0 | 1 | 2;
  readonly verdict: 'PASS' | 'FAIL' | 'UNMEASURABLE';
  readonly reasons: readonly string[];
}
const META_PATH_RE = new RegExp([
  '(^|\\/)(docs|skills|corpus|GOD-QUESTIONS|GOALS|plans|audits|evals|\\.github|\\.agents)\\/',
  '|(^|\\/)(README|AGENTS|CLAUDE|FIRST-PRINCIPLES-OS|REPO-MAP|OBJECTIVES).*\\.md$',
  '|(^|\\/)[A-Z0-9_-]+\\.json$|\\.(md|jsonl)$',
].join(''));
export function isMetaOnlyPath(filePath: string): boolean {
  return META_PATH_RE.test(filePath);
}
const dayMs = 86_400_000;
const day = (v: unknown): v is string => typeof v === 'string' && isCalendarDay(v);
const evidenceKeys = ['repo', 'from', 'to', 'asOf', 'tokensObserved', 'receipts'];
/** One repository and inclusive UTC cohort. asOf is when the revert checks were observed, possibly after the cohort closed. */
function readEvidence(input: unknown, repo: string, days: number, today: string) {
  if (!isRecord(input) || input['repo'] !== repo || unknownKeys(input, evidenceKeys).length > 0) return null;
  const { from, to, asOf, tokensObserved, receipts } = input;
  if (!day(from) || !day(to) || !day(asOf) || to > asOf || asOf > today || Date.parse(to) - Date.parse(from) !== (days - 1) * dayMs) return null;
  return { window: { from, to }, asOf, tokensObserved, receipts };
}
export function measureGq023(repoPath: string, windowDays = 14, input: unknown = null): Gq023Report {
  if (!Number.isSafeInteger(windowDays) || windowDays < 1) throw new RangeError('Expected a positive whole number of days');
  const git = (args: readonly string[]): string =>
    execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
  const repo = git(['rev-parse', '--show-toplevel']), headSha = git(['rev-parse', '--revs-only', 'HEAD']);
  const hasRemote = git(['remote']).length > 0;
  const today = new Date().toISOString().slice(0, 10);
  const reasons: string[] = [];
  const evidence = readEvidence(input, repo, windowDays, today);
  if (!evidence && input !== null && typeof input !== 'number') reasons.push('Invalid evidence or repository/window mismatch.');
  const window = evidence?.window ?? { from: new Date(Date.parse(today) - (windowDays - 1) * dayMs).toISOString().slice(0, 10), to: today };
  if (!day(window.from)) throw new RangeError('Window starts outside the supported calendar');
  const asOf = evidence?.asOf ?? today, observed = evidence ? evidence.tokensObserved : input;
  const tokensObserved = typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0 ? observed : null;
  let changes: ReturnType<typeof tallyChanges>;
  try { changes = tallyChanges(evidence ? evidence.receipts : [], window, asOf); }
  catch { reasons.push('Invalid or duplicate change receipts.'); changes = tallyChanges([], window, asOf); }
  const { acceptedChanges } = changes;
  const raw = headSha ? git(['log', `--since=${window.from}T00:00:00Z`, `--until=${window.to}T23:59:59Z`,
    '--no-merges', '--pretty=format:===COMMIT===%H|%s', '--numstat', headSha]) : '';
  let totalCommits = 0, productCommits = 0, metaOnlyCommits = 0, revertedCommits = 0;
  let linesAdded = 0, linesDeleted = 0;
  const blocks = raw ? raw.split('===COMMIT===').filter(Boolean) : [];
  for (const blk of blocks) {
    const lines = blk.split('\n').filter((l) => l.trim().length > 0);
    const header = lines[0] ?? '';
    const [, subject = ''] = header.split('|');
    totalCommits += 1;
    if (/^revert\b/i.test(subject) || /this reverts commit/i.test(blk)) revertedCommits += 1;
    let touchesProduct = false;
    for (const statLine of lines.slice(1)) {
      const parts = statLine.split('\t');
      if (parts.length < 3) continue;
      const add = Number.parseInt(parts[0] ?? '0', 10);
      const del = Number.parseInt(parts[1] ?? '0', 10);
      const file = parts.slice(2).join('\t');
      if (Number.isFinite(add)) linesAdded += add;
      if (Number.isFinite(del)) linesDeleted += del;
      if (!isMetaOnlyPath(file)) touchesProduct = true;
    }
    if (touchesProduct) productCommits += 1;
    else metaOnlyCommits += 1;
  }
  const metaOnlyRatio = totalCommits > 0 ? round4(metaOnlyCommits / totalCommits) : 0;
  const deletionRatio = linesAdded > 0 ? round4(linesDeleted / linesAdded) : 0;
  if (!tokensObserved) reasons.push('Missing, invalid or zero observed usage.');
  if (!acceptedChanges) reasons.push('No mature accepted change receipts in the window.');
  if (!hasRemote) { reasons.push('Repo has 0 git remotes.'); }
  if (totalCommits < 5) reasons.push(`Only ${totalCommits} commits in ${windowDays}d window (minimum 5).`);
  const metaChurnExceeded = metaOnlyCommits * 5 > totalCommits;
  const exit = reasons.length ? 2 : metaChurnExceeded ? 1 : 0;
  if (metaChurnExceeded) reasons.push(`metaOnlyRatio ${metaOnlyRatio} exceeds GQ-023 falsifier-2 cap of 0.20.`);
  return {
    schema: 'siso.gq023-meter/1', repo, headSha, windowDays, window, asOf, tokensObserved, ...changes, hasRemote,
    totalCommits, productCommits, metaOnlyCommits, revertedCommits, metaOnlyRatio, metaChurnExceeded,
    linesAdded, linesDeleted, deletionRatio, acceptedProductCommits: acceptedChanges,
    costPerAcceptedChangeTokens: exit === 2 || tokensObserved === null ? null : divideHalfUp(tokensObserved, acceptedChanges),
    exit, verdict: exit === 0 ? 'PASS' : exit === 1 ? 'FAIL' : 'UNMEASURABLE', reasons,
  };
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
export function gq023Cli(rest: readonly string[]): number {
  const usage = 'usage: siso gq023 [--repo DIR] [--days N] [--evidence FILE]\n'
    + 'Aggregate JSON {repo: absolute git root, from, to, asOf, tokensObserved, receipts: [{id, mergedDay, merged, reverted14d, reachedDev}]}\n'
    + 'Use YYYY-MM-DD UTC. The inclusive window spans N days (default 14). asOf is the day reverts were checked.\n';
  if (rest.length === 1 && rest[0] === '--help') { process.stdout.write(usage); return 0; }
  try {
    const { repo, days, evidence } = parseArgs({ args: [...rest], options: {
      repo: { type: 'string' }, days: { type: 'string', default: '14' }, evidence: { type: 'string' },
    } }).values;
    if (!/^[1-9]\d*$/.test(days)) throw new Error('Invalid days');
    let input: unknown = null;
    if (evidence !== undefined) {
      try {
        const parsed = parseStrictJson(readFileSync(evidence, 'utf8'));
        input = parsed.ok ? parsed.value : {};
      } catch { input = {}; }
    }
    const report = measureGq023(resolve(repo ?? '.'), Number(days), input);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.exit;
  } catch { process.stderr.write(usage); return 2; }
}
