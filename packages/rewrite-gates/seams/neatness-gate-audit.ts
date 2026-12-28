// Static Seam X-Ray — neatness & gate-integrity audit.
// Detects cap-ratcheting (`seam9.cap-ratchet`): loosening a numeric cap/threshold in gate/lint/budget/baseline config files
// in the same diff as new code or suppressions. Waivers require an explicit non-empty reason (`Cap-Waiver: <file>:<key>: <reason>`).
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { normalizeRelPath, seamFinding, seamReport } from './common.ts';
import type { SeamFinding, SeamReport, SourceTree } from './common.ts';

const GATE = 'seams.neatness-gate-audit';

export interface DiffFile { readonly path: string; readonly added: readonly string[]; readonly removed: readonly string[] }
export interface CapChange {
  readonly file: string;
  readonly key: string;
  readonly oldValue: number;
  readonly newValue: number;
  readonly direction: 'raised' | 'lowered';
  readonly loosened: boolean;
}
export interface CapWaiver { readonly file: string; readonly key: string; readonly reason: string }
export interface NeatnessAuditConfig {
  readonly capKeyPatterns?: readonly RegExp[];
  readonly allowCapChanges?: readonly CapWaiver[];
  readonly requireNonEmptyDiff?: boolean;
  readonly violationPatterns?: readonly RegExp[];
}

const UPPER_CAP_RX = new RegExp(
  String.raw`(?:^|[_.-])(?:max|MAX|cap|CAP|limit|LIMIT|budget|BUDGET|ceiling|CEILING|allowed|ALLOWED|baseline|BASELINE`
    + String.raw`|ratchet|RATCHET|quota|QUOTA|threshold|THRESHOLD|violations?|VIOLATIONS?|warnings?|WARNINGS?|errors?|ERRORS?`
    + String.raw`|debt|DEBT|suppress(?:ions?)?|SUPPRESS(?:IONS?)?|waivers?|WAIVERS?|overrides?|OVERRIDES?|lineLength)(?:$|[_.-]|[A-Z])`
    + String.raw`|(?:[a-z0-9])(?:Max|Cap|Limit|Budget|Ceiling|Allowed|Baseline|Ratchet|Quota|Threshold`
    + String.raw`|Violations?|Warnings?|Errors?|Debt|Waivers?|Overrides?)(?:$|[_.-]|[A-Z])`,
);
const IGNORED_CAP_KEYS = new Set(['max-parallel', 'timeout-minutes']);
const LOWER_CAP_RX = new RegExp(
  String.raw`(?:^|[_.-])(?:min|MIN)(?:_?(?:Coverage|coverage|COVERAGE|Score|score|SCORE|Pass|pass|PASS`
    + String.raw`|Branches|branches|BRANCHES|Lines|lines|LINES|Functions|functions|FUNCTIONS`
    + String.raw`|Trust|trust|TRUST|Strictness|strictness|STRICTNESS))(?:$|[_.-]|[A-Z])|^coverageThreshold$`,
);
const NUM_ASSIGN_RX = /["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*(?::|=)\s*(-?\d+(?:\.\d+)?)\b/g;
const DEFAULT_VIOLATIONS: readonly RegExp[] = [
  /@ts-(?:ignore|expect-error|nocheck)\b/,
  /\b(?:eslint|oxlint)-disable\b/,
  /\bTODO\b|\bFIXME\b/,
  /\bany\b/,
];
const isConfigFile = (path: string): boolean =>
  /(?:config|gate|policy|ratchet|rules|budget|limits|baseline|manifest|oxlint|eslint|tsconfig|\.ya?ml$|\.json$)/i.test(path);
const isExcludedCapFile = (path: string): boolean =>
  path.startsWith('.github/workflows/')
  || /(?:^|\/)proof-costs\.json$/i.test(path)
  || /(?:^|\/)(?:fixtures?|__fixtures__|test-fixtures?)\//i.test(path)
  || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path);
const isGateConfigFile = (path: string): boolean => !isExcludedCapFile(path) && isConfigFile(path);

function extractBindings(lines: readonly string[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const line of lines) {
    NUM_ASSIGN_RX.lastIndex = 0;
    for (const m of line.matchAll(NUM_ASSIGN_RX)) {
      const key = m[1], val = Number(m[2]);
      if (key === undefined || !Number.isFinite(val)) continue;
      const bucket = map.get(key);
      if (bucket !== undefined) bucket.push(val);
      else map.set(key, [val]);
    }
  }
  return map;
}

export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let path: string | undefined, added: string[] = [], removed: string[] = [];
  const flush = (): void => {
    if (path !== undefined) files.push({ path: normalizeRelPath(path), added, removed });
    path = undefined; added = []; removed = [];
  };
  for (const raw of diff.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      flush();
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (m !== null) path = m[2];
    } else if (line.startsWith('+++ b/')) path = line.slice(6).trim();
    else if (line.startsWith('+++ /dev/null') || line.startsWith('--- ')) continue;
    else if (path !== undefined && line.startsWith('+')) added.push(line.slice(1));
    else if (path !== undefined && line.startsWith('-')) removed.push(line.slice(1));
  }
  flush();
  return files;
}

function detectCapChangesInFiles(files: readonly DiffFile[], config: NeatnessAuditConfig): CapChange[] {
  const extra = config.capKeyPatterns ?? [], changes: CapChange[] = [];
  for (const file of files) {
    if (!isGateConfigFile(file.path)) continue;
    const rem = extractBindings(file.removed), add = extractBindings(file.added);
    for (const [key, oldVals] of rem) {
      if (IGNORED_CAP_KEYS.has(key)) continue;
      const newVals = add.get(key);
      if (newVals === undefined) continue;
      const isLower = LOWER_CAP_RX.test(key);
      const isUpper = !isLower && (UPPER_CAP_RX.test(key) || extra.some((rx) => rx.test(key)));
      if (!isUpper && !isLower) continue;
      for (let i = 0; i < Math.min(oldVals.length, newVals.length); i += 1) {
        const oldValue = oldVals[i], newValue = newVals[i];
        if (oldValue === undefined || newValue === undefined || oldValue === newValue) continue;
        const direction: 'raised' | 'lowered' = newValue > oldValue ? 'raised' : 'lowered';
        changes.push({ file: file.path, key, oldValue, newValue, direction, loosened: isUpper ? newValue > oldValue : newValue < oldValue });
      }
    }
  }
  return changes;
}

function evaluateDiffFiles(files: readonly DiffFile[], config: NeatnessAuditConfig = {}): SeamReport {
  if (files.length === 0) {
    return seamReport(
      GATE, [],
      { diffFiles: 0, capChanges: 0, loosenedCaps: 0, newViolations: 0 },
      config.requireNonEmptyDiff === true ? { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: diff is empty` } : {},
    );
  }
  const waivers = config.allowCapChanges ?? [], violRx = config.violationPatterns ?? DEFAULT_VIOLATIONS;
  const changes = detectCapChangesInFiles(files, config);
  const loosened = changes.filter(
    (c) => c.loosened && !waivers.some((w) => normalizeRelPath(w.file) === c.file && w.key === c.key && w.reason.trim().length > 0),
  );
  let newViolations = 0, nonConfigAdded = 0;
  for (const file of files) {
    if (!isConfigFile(file.path)) nonConfigAdded += file.added.filter((l) => l.trim().length > 0).length;
    for (const line of file.added) if (violRx.some((rx) => rx.test(line))) newViolations += 1;
  }
  const findings: SeamFinding[] = [];
  for (const c of loosened) {
    const context = newViolations > 0
      ? `in the same diff as ${newViolations} new violation marker(s)`
      : nonConfigAdded > 0 ? `in the same diff as ${nonConfigAdded} added non-config line(s)` : 'without a waiver';
    findings.push(seamFinding(
      GATE, 'seam9.cap-ratchet', 'P0', `${c.file}:${c.key}`,
      `gate cap "${c.key}" in ${c.file} was ${c.direction} from ${c.oldValue} to ${c.newValue} ${context}`,
      { blocking: true },
    ));
  }
  return seamReport(GATE, findings, {
    diffFiles: files.length,
    capChanges: changes.length,
    loosenedCaps: loosened.length,
    newViolations,
  });
}

export const auditNeatnessDiff = (unifiedDiff: string, config: NeatnessAuditConfig = {}): SeamReport =>
  evaluateDiffFiles(parseUnifiedDiff(unifiedDiff), config);

export function auditNeatnessFiles(before: SourceTree, after: SourceTree, config: NeatnessAuditConfig = {}): SeamReport {
  const files: DiffFile[] = [];
  for (const path of [...new Set([...before.keys(), ...after.keys()])].toSorted()) {
    const prev = before.get(path), next = after.get(path);
    if (prev === next) continue;
    const prevLines = prev === undefined ? [] : prev.split('\n');
    const nextLines = next === undefined ? [] : next.split('\n');
    const prevCounts = new Map<string, number>(), nextCounts = new Map<string, number>();
    for (const l of prevLines) prevCounts.set(l, (prevCounts.get(l) ?? 0) + 1);
    for (const l of nextLines) nextCounts.set(l, (nextCounts.get(l) ?? 0) + 1);
    const removed: string[] = [], added: string[] = [];
    for (const l of prevLines) { const c = nextCounts.get(l) ?? 0; if (c > 0) nextCounts.set(l, c - 1); else removed.push(l); }
    for (const l of nextLines) { const c = prevCounts.get(l) ?? 0; if (c > 0) prevCounts.set(l, c - 1); else added.push(l); }
    if (added.length > 0 || removed.length > 0) files.push({ path: normalizeRelPath(path), added, removed });
  }
  return evaluateDiffFiles(files, config);
}

/** Parse `Cap-Waiver: <file>:<key>: <reason>` trailers; empty reasons are ignored so waivers must name why. */
function parseWaiverTrailers(text: string): CapWaiver[] {
  const waivers: CapWaiver[] = [];
  for (const raw of text.split('\n')) {
    const m = /^\s*Cap-Waiver:\s*([^:\s]+):([^:\s]+):\s*(.+?)\s*$/i.exec(raw);
    if (m === null) continue;
    const file = m[1], key = m[2], reason = m[3];
    if (file !== undefined && key !== undefined && reason !== undefined && reason.length > 0) {
      waivers.push({ file: normalizeRelPath(file), key, reason });
    }
  }
  return waivers;
}

function runCli(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      repo: { type: 'string', default: '.' },
      waiverText: { type: 'string', default: '' },
    },
  });
  const base = values.base?.trim() ?? '';
  if (base.length === 0 || base.startsWith('-')) {
    process.stderr.write('FAIL cap-ratchet: missing or invalid --base <git-ref>\n');
    return 2;
  }
  const head = values.head.trim();
  if (head.length === 0 || head.startsWith('-')) {
    process.stderr.write('FAIL cap-ratchet: invalid --head <git-ref>\n');
    return 2;
  }
  const git = (args: readonly string[]): string =>
    execFileSync('git', ['-C', values.repo, ...args], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  let diff: string;
  let logText: string;
  try {
    diff = git(['diff', `${base}..${head}`]);
    logText = git(['log', '--format=%B', `${base}..${head}`]);
  } catch (err) {
    process.stderr.write(`FAIL cap-ratchet: git diff failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const waivers = parseWaiverTrailers(`${logText}\n${values.waiverText}`);
  const report = auditNeatnessDiff(diff, { allowCapChanges: waivers });
  if (!report.ok) {
    for (const f of report.findings) process.stderr.write(`FAIL ${f.code}: ${f.message}\n`);
    process.stderr.write('Add a commit trailer "Cap-Waiver: <file>:<key>: <reason>" if the cap change is intentional.\n');
    return 1;
  }
  const filesChecked = report.stats['diffFiles'] ?? 0;
  const caps = report.stats['capChanges'] ?? 0;
  process.stdout.write(`PASS cap-ratchet: ${filesChecked} file(s), ${caps} cap change(s), 0 unwaived loosenings\n`);
  return 0;
}

if (import.meta.main) process.exitCode = runCli(process.argv.slice(2));
