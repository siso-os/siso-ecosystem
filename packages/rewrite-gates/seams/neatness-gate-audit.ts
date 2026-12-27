// Static Seam X-Ray — neatness & gate-integrity audit.
// Detects cap-ratcheting (`seam9.cap-ratchet`): loosening a numeric cap/threshold in the same diff as new code or violations.
import { normalizeRelPath, seamFinding, seamReport } from './common.ts';
import type { SeamFinding, SeamReport, SourceTree } from './common.ts';

const GATE = 'seams.neatness-gate-audit';

export interface DiffFile { readonly path: string; readonly added: readonly string[]; readonly removed: readonly string[] }
export interface CapChange { readonly file: string; readonly key: string; readonly oldValue: number; readonly newValue: number; readonly direction: 'raised' | 'lowered'; readonly loosened: boolean }
export interface CapWaiver { readonly file: string; readonly key: string; readonly reason: string }
export interface NeatnessAuditConfig {
  readonly capKeyPatterns?: readonly RegExp[];
  readonly allowCapChanges?: readonly CapWaiver[];
  readonly requireNonEmptyDiff?: boolean;
  readonly violationPatterns?: readonly RegExp[];
}

const UPPER_CAP_RX = /(?:^|[_.-])(?:max|MAX|cap|CAP|limit|LIMIT|budget|BUDGET|ceiling|CEILING|allowed|ALLOWED|baseline|BASELINE|ratchet|RATCHET|quota|QUOTA|threshold|THRESHOLD|violations?|VIOLATIONS?|warnings?|WARNINGS?|errors?|ERRORS?|debt|DEBT|suppress(?:ions?)?|SUPPRESS(?:IONS?)?|waivers?|WAIVERS?|overrides?|OVERRIDES?)(?:$|[_.-]|[A-Z])|(?:[a-z0-9])(?:Max|Cap|Limit|Budget|Ceiling|Allowed|Baseline|Ratchet|Quota|Threshold|Violations?|Warnings?|Errors?|Debt|Waivers?|Overrides?)(?:$|[_.-]|[A-Z])/;
const LOWER_CAP_RX = /(?:^|[_.-])(?:min|MIN)(?:_?(?:Coverage|coverage|COVERAGE|Score|score|SCORE|Pass|pass|PASS|Branches|branches|BRANCHES|Lines|lines|LINES|Functions|functions|FUNCTIONS|Trust|trust|TRUST|Strictness|strictness|STRICTNESS))(?:$|[_.-]|[A-Z])|^coverageThreshold$/;
const NUM_ASSIGN_RX = /["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*(?::|=)\s*(-?\d+(?:\.\d+)?)\b/g;
const DEFAULT_VIOLATIONS: readonly RegExp[] = [/@ts-(?:ignore|expect-error|nocheck)\b/, /\b(?:eslint|oxlint)-disable\b/, /\bTODO\b|\bFIXME\b/, /\bany\b/];
const isConfigFile = (path: string): boolean => /(?:config|gate|policy|ratchet|rules|budget|limits|baseline|manifest|oxlint|eslint|tsconfig|\.ya?ml$|\.json$)/i.test(path);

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
    const rem = extractBindings(file.removed), add = extractBindings(file.added);
    for (const [key, oldVals] of rem) {
      const newVals = add.get(key);
      if (newVals === undefined) continue;
      const isLower = LOWER_CAP_RX.test(key);
      const isUpper = !isLower && (UPPER_CAP_RX.test(key) || extra.some((rx) => rx.test(key)));
      if (!isUpper && !isLower) continue;
      for (let i = 0; i < Math.min(oldVals.length, newVals.length); i += 1) {
        const oldValue = oldVals[i], newValue = newVals[i];
        if (oldValue === undefined || newValue === undefined || oldValue === newValue) continue;
        const direction: 'raised' | 'lowered' = newValue > oldValue ? 'raised' : 'lowered';
        changes.push({ file: file.path, key, oldValue, newValue, direction, loosened: (isUpper && direction === 'raised') || (isLower && direction === 'lowered') });
      }
    }
  }
  return changes;
}

export const detectCapChanges = (diff: string, config: NeatnessAuditConfig = {}): CapChange[] =>
  detectCapChangesInFiles(parseUnifiedDiff(diff), config);

function evaluateDiffFiles(files: readonly DiffFile[], config: NeatnessAuditConfig): SeamReport {
  if (files.length === 0) {
    return seamReport(GATE, [], { files: 0, capChanges: 0, loosened: 0, addedCodeLines: 0 },
      config.requireNonEmptyDiff === true ? { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: empty diff supplied` } : {});
  }
  const capChanges = detectCapChangesInFiles(files, config);
  const loosened = capChanges.filter((c) => c.loosened);
  const loosenedFiles = new Set(loosened.map((c) => c.file));
  const violationRxs = config.violationPatterns ?? DEFAULT_VIOLATIONS;
  let addedCodeLines = 0, hasViolation = false;
  for (const file of files) {
    const cfg = isConfigFile(file.path);
    for (const line of file.added) {
      const t = line.trim();
      if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#')) continue;
      if (violationRxs.some((rx) => rx.test(t))) hasViolation = true;
      if (!cfg || (!loosenedFiles.has(file.path) && /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sql)$/.test(file.path))) addedCodeLines += 1;
    }
  }
  const allowed = new Set((config.allowCapChanges ?? []).filter((w) => w.reason.trim().length >= 8).map((w) => `${normalizeRelPath(w.file)}::${w.key}`));
  const findings: SeamFinding[] = [];
  for (const c of loosened) {
    if (allowed.has(`${c.file}::${c.key}`)) continue;
    findings.push(addedCodeLines > 0 || hasViolation
      ? seamFinding(GATE, 'seam9.cap-ratchet', 'P0', `${c.file}:${c.key}`, `cap "${c.key}" ${c.direction} from ${c.oldValue} to ${c.newValue} in the same diff as new code/violations`, { blocking: true, evidence: `addedCodeLines=${addedCodeLines}, hasViolation=${String(hasViolation)}` })
      : seamFinding(GATE, 'seam9.cap-raised-standalone', 'P1', `${c.file}:${c.key}`, `cap "${c.key}" ${c.direction} from ${c.oldValue} to ${c.newValue} without written waiver`));
  }
  return seamReport(GATE, findings, { files: files.length, capChanges: capChanges.length, loosened: loosened.length, addedCodeLines });
}

export const auditNeatnessDiff = (diff: string, config: NeatnessAuditConfig = {}): SeamReport =>
  evaluateDiffFiles(parseUnifiedDiff(diff), config);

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
