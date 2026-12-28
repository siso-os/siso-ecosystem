// The guard on approving new screenshots. An approval names one file's exact bytes, who approved it and why.
// A blank screenshot is never approved, and a ledger entry written by hand does not get one through.
import { createHash } from 'node:crypto';
import { isRecord } from '../contract/contract.api.ts';
import { checkBlankGuard } from '../ui-verify/index.ts';

export interface Approval { readonly file: string; readonly sha256: string; readonly by: string; readonly why: string }
export interface Shot { readonly file: string; readonly bytes: Buffer }

const MIN_REASON = 20;
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** null when the picture shows something, else why it cannot be approved. */
function unusable(shot: Shot): string | null {
  try {
    const r = checkBlankGuard({ image: shot.bytes, dom: { textLength: 0, landmarks: [] }, label: shot.file });
    return r.ok ? null : `blank: ${(r.stats.dominantRatio * 100).toFixed(2)}% is one colour`;
  } catch (e) {
    return `not a readable PNG (${e instanceof Error ? e.message : String(e)})`;
  }
}

function unsigned(by: string, why: string): string | null {
  if (by.trim().length === 0 || /pending|unknown|todo/i.test(by)) return 'no approver named';
  return why.trim().length < MIN_REASON ? `the reason is shorter than ${MIN_REASON} characters` : null;
}

export function readApprovals(ledger: unknown): Approval[] {
  const rows = isRecord(ledger) && Array.isArray(ledger['approvals']) ? ledger['approvals'] : [];
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return rows.filter(isRecord).map((r) => ({ file: text(r['file']), sha256: text(r['sha256']), by: text(r['by']), why: text(r['why']) }));
}

/** Everything wrong between the screenshots on disk and the ledger. */
export function checkApprovals(shots: readonly Shot[], approvals: readonly Approval[]): string[] {
  const byFile = new Map(approvals.map((a) => [a.file, a]));
  const onDisk = new Set(shots.map((s) => s.file));
  const problems: string[] = [];
  for (const shot of shots) {
    const blank = unusable(shot);
    const a = byFile.get(shot.file);
    if (blank !== null) problems.push(`${shot.file}: ${blank}`);
    else if (a === undefined) problems.push(`${shot.file}: nobody approved it`);
    else if (a.sha256 !== sha(shot.bytes)) problems.push(`${shot.file}: changed since ${a.by} approved it`);
    else {
      const bad = unsigned(a.by, a.why);
      if (bad !== null) problems.push(`${shot.file}: ${bad}`);
    }
  }
  for (const a of approvals) if (!onDisk.has(a.file)) problems.push(`${a.file}: approved but the screenshot is gone`);
  return problems;
}

/** The new ledger, or every reason it was refused. All or nothing. */
export function approve(shots: readonly Shot[], approvals: readonly Approval[], who: { readonly by: string; readonly why: string }): {
  readonly approvals: readonly Approval[]; readonly refused: readonly string[];
} {
  const bad = unsigned(who.by, who.why);
  const refused = bad !== null ? [bad] : shots.flatMap((s) => {
    const why = unusable(s);
    return why === null ? [] : [`${s.file}: ${why}`];
  });
  if (refused.length > 0) return { approvals, refused };
  const next = new Map(approvals.map((a) => [a.file, a]));
  for (const s of shots) next.set(s.file, { file: s.file, sha256: sha(s.bytes), by: who.by.trim(), why: who.why.trim() });
  return { approvals: [...next.values()].toSorted((a, b) => (a.file < b.file ? -1 : 1)), refused };
}
