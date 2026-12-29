// The guard on approving new screenshots. An approval names one file's exact bytes (and optional paired ARIA snapshot),
// who approved it and why. A blank screenshot or blank ARIA snapshot is never approved, and a ledger entry written by
// hand does not get one through.
import { createHash } from 'node:crypto';
import { isRecord } from '../contract/contract.api.ts';
import { checkBlankGuard } from '../ui-verify/index.ts';

export interface Approval {
  readonly file: string;
  readonly sha256: string;
  readonly review?: string;
  readonly by: string;
  readonly why: string;
  readonly ariaPath?: string;
  readonly ariaSha256?: string;
}
export interface Shot {
  readonly file: string;
  readonly bytes: Buffer;
  readonly ariaPath?: string;
  readonly ariaBytes?: Buffer | string;
}
export interface BlessOptions {
  /** Require every screenshot to carry a paired ARIA/AX snapshot hash. */
  readonly requireAria?: boolean;
  /** Exact changes acknowledged after inspecting the check report. */
  readonly reviewed?: readonly string[];
}

const MIN_REASON = 20;
const SHA256_RE = /^[0-9a-f]{64}$/;
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

function ariaBlank(bytes: Buffer | string): boolean {
  const text = typeof bytes === 'string' ? bytes : bytes.toString('utf8');
  return text.trim().length === 0;
}

/** null when the picture shows something, else why it cannot be approved. */
function unusable(shot: Shot): string | null {
  try {
    const r = checkBlankGuard({ image: shot.bytes, dom: { textLength: 0, landmarks: [] }, label: shot.file });
    return r.ok ? null : `blank: ${(r.stats.dominantRatio * 100).toFixed(2)}% is one colour`;
  } catch (e) {
    return `not a readable PNG (${e instanceof Error ? e.message : String(e)})`;
  }
}

function unusableAria(shot: Shot, requireAria: boolean): string | null {
  if (shot.ariaPath !== undefined && shot.ariaPath.trim().length === 0) return 'empty ARIA path';
  if (shot.ariaPath !== undefined && shot.ariaBytes === undefined) return `missing ARIA snapshot (${shot.ariaPath})`;
  if (requireAria && shot.ariaBytes === undefined) return 'ARIA snapshot is required';
  if (shot.ariaBytes !== undefined && ariaBlank(shot.ariaBytes)) return 'blank ARIA snapshot';
  return null;
}

function unsigned(by: string, why: string): string | null {
  if (by.trim().length === 0 || /pending|unknown|todo/i.test(by)) return 'no approver named';
  return why.trim().length < MIN_REASON ? `the reason is shorter than ${MIN_REASON} characters` : null;
}

export function readApprovals(ledger: unknown): Approval[] {
  const rows = isRecord(ledger) && Array.isArray(ledger['approvals']) ? ledger['approvals'] : [];
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return rows.filter(isRecord).map((r) => ({
    file: text(r['file']),
    sha256: text(r['sha256']),
    ...(typeof r['review'] === 'string' ? { review: r['review'] } : {}),
    by: text(r['by']),
    why: text(r['why']),
    ...(typeof r['ariaPath'] === 'string' ? { ariaPath: r['ariaPath'] } : {}),
    ...(typeof r['ariaSha256'] === 'string' ? { ariaSha256: r['ariaSha256'] } : {}),
  }));
}

function checkAriaPairing(shot: Shot, approval: Approval, requireAria: boolean): string[] {
  const problems: string[] = [];
  const shotHasAria = shot.ariaBytes !== undefined || shot.ariaPath !== undefined;
  const approvalHasAria = approval.ariaSha256 !== undefined || approval.ariaPath !== undefined;
  if (!shotHasAria && !approvalHasAria) {
    if (requireAria) problems.push(`${shot.file}: ARIA snapshot is required`);
    return problems;
  }
  if (shot.ariaPath !== undefined && shot.ariaPath.trim().length === 0) {
    problems.push(`${shot.file}: empty ARIA path`);
  }
  if (approval.ariaPath !== undefined && approval.ariaPath.trim().length === 0) {
    problems.push(`${shot.file}: empty approved ARIA path`);
  }
  if (shot.ariaBytes === undefined) {
    const ref = shot.ariaPath ?? approval.ariaPath;
    problems.push(
      approvalHasAria
        ? `${shot.file}: approved with ARIA snapshot${ref ? ` (${ref})` : ''} but ARIA snapshot is missing`
        : `${shot.file}: missing ARIA snapshot${ref ? ` (${ref})` : ''}`,
    );
    return problems;
  }
  if (ariaBlank(shot.ariaBytes)) {
    problems.push(`${shot.file}: blank ARIA snapshot`);
    return problems;
  }
  if (approval.ariaSha256 === undefined) {
    problems.push(`${shot.file}: ARIA snapshot is not approved (missing ariaSha256)`);
    return problems;
  }
  if (!SHA256_RE.test(approval.ariaSha256)) {
    problems.push(`${shot.file}: invalid ARIA sha256`);
  } else if (approval.ariaSha256 !== sha(shot.ariaBytes)) {
    problems.push(`${shot.file}: ARIA snapshot changed since ${approval.by} approved it`);
  }
  if (shot.ariaPath !== undefined && approval.ariaPath !== undefined && shot.ariaPath !== approval.ariaPath) {
    problems.push(`${shot.file}: ARIA path changed (${approval.ariaPath} -> ${shot.ariaPath})`);
  }
  return problems;
}

/** Bind a review to the path and both versions, including paired accessibility evidence. */
function changeId(a: Approval, s: Shot): string {
  return sha(JSON.stringify([a.file, a.sha256, sha(s.bytes), a.ariaPath, s.ariaPath?.trim(),
    a.ariaSha256, s.ariaBytes === undefined ? null : sha(s.ariaBytes)]));
}

function changed(a: Approval, s: Shot): boolean {
  return a.sha256 !== sha(s.bytes) || a.ariaPath !== s.ariaPath?.trim()
    || a.ariaSha256 !== (s.ariaBytes === undefined ? undefined : sha(s.ariaBytes));
}

/** Everything wrong between the screenshots on disk and the ledger. */
export function checkApprovals(
  shots: readonly Shot[],
  approvals: readonly Approval[],
  options?: BlessOptions,
): string[] {
  const requireAria = options?.requireAria === true;
  const byFile = new Map<string, Approval>();
  const approvalAriaPaths = new Map<string, string>();
  const shotAriaPaths = new Map<string, string>();
  const problems: string[] = [];

  for (const a of approvals) {
    if (byFile.has(a.file)) problems.push(`${a.file}: duplicate approval entry`);
    else byFile.set(a.file, a);
    if (a.ariaPath !== undefined && a.ariaPath.trim().length > 0) {
      const prev = approvalAriaPaths.get(a.ariaPath);
      if (prev !== undefined && prev !== a.file) {
        problems.push(`${a.file}: duplicate ARIA path (${a.ariaPath} already bound to ${prev})`);
      } else {
        approvalAriaPaths.set(a.ariaPath, a.file);
      }
    }
  }

  const onDisk = new Set<string>();
  for (const shot of shots) {
    onDisk.add(shot.file);
    if (shot.ariaPath !== undefined && shot.ariaPath.trim().length > 0) {
      const prev = shotAriaPaths.get(shot.ariaPath);
      if (prev !== undefined && prev !== shot.file) {
        problems.push(`${shot.file}: duplicate ARIA path (${shot.ariaPath} already bound to ${prev})`);
      } else {
        shotAriaPaths.set(shot.ariaPath, shot.file);
      }
    }
    const blank = unusable(shot);
    const a = byFile.get(shot.file);
    if (blank !== null) {
      problems.push(`${shot.file}: ${blank}`);
    } else if (a === undefined) {
      problems.push(`${shot.file}: nobody approved it`);
    } else {
      if (a.sha256 !== sha(shot.bytes)) {
        problems.push(`${shot.file}: changed since ${a.by} approved it (${a.sha256} -> ${sha(shot.bytes)}), review ${changeId(a, shot)}`);
      }
      const aria = checkAriaPairing(shot, a, requireAria);
      problems.push(...aria.map((reason) => changed(a, shot) ? `${reason}, review ${changeId(a, shot)}` : reason));
      const bad = unsigned(a.by, a.why);
      if (bad !== null) problems.push(`${shot.file}: ${bad}`);
    }
  }
  for (const a of approvals) if (!onDisk.has(a.file)) problems.push(`${a.file}: approved but the screenshot is gone`);
  return problems;
}

/** The new ledger, or every reason it was refused. All or nothing. */
export function approve(
  shots: readonly Shot[],
  approvals: readonly Approval[],
  who: { readonly by: string; readonly why: string },
  options?: BlessOptions,
): { readonly approvals: readonly Approval[]; readonly refused: readonly string[] } {
  const requireAria = options?.requireAria === true;
  const bad = unsigned(who.by, who.why);
  const refused: string[] = [];
  const previous = new Map(approvals.map((a) => [a.file, a]));
  if (previous.size !== approvals.length) refused.push('duplicate approval entry');
  if (shots.length === 0) refused.push('no screenshots selected');
  if (bad !== null) {
    refused.push(bad);
  } else {
    for (const s of shots) {
      const old = previous.get(s.file);
      if (old && changed(old, s)) {
        if (!options?.reviewed?.includes(changeId(old, s))) refused.push(`${s.file}: review the change with check before replacing it`);
        if (old.ariaSha256 !== undefined && s.ariaBytes === undefined) refused.push(`${s.file}: cannot drop an approved ARIA snapshot`);
      }
      const why = unusable(s);
      if (why !== null) refused.push(`${s.file}: ${why}`);
      const ariaWhy = unusableAria(s, requireAria);
      if (ariaWhy !== null) refused.push(`${s.file}: ${ariaWhy}`);
    }
  }
  if (refused.length > 0) return { approvals, refused };
  const next = previous;
  for (const s of shots) {
    const ariaPath = s.ariaPath?.trim();
    const old = previous.get(s.file);
    if (old && !changed(old, s)) continue;
    next.set(s.file, {
      ...(old ? { review: changeId(old, s) } : {}),
      file: s.file,
      sha256: sha(s.bytes),
      by: who.by.trim(),
      why: who.why.trim(),
      ...(ariaPath !== undefined ? { ariaPath } : {}),
      ...(s.ariaBytes !== undefined ? { ariaSha256: sha(s.ariaBytes) } : {}),
    });
  }
  const boundAria = new Map<string, string>();
  const collisions: string[] = [];
  for (const a of next.values()) {
    if (a.ariaPath === undefined || a.ariaPath.length === 0) continue;
    const prev = boundAria.get(a.ariaPath);
    if (prev !== undefined && prev !== a.file) {
      collisions.push(`${a.file}: duplicate ARIA path (${a.ariaPath} already bound to ${prev})`);
    } else {
      boundAria.set(a.ariaPath, a.file);
    }
  }
  if (collisions.length > 0) return { approvals, refused: collisions };
  return { approvals: [...next.values()].toSorted((a, b) => (a.file < b.file ? -1 : 1)), refused };
}
