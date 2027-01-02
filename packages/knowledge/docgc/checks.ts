// The policy's per-file checks. orphan: an inbox doc without valid lifecycle frontmatter (created, owner, status);
// expired: status open and older than inboxTtlDays at --now, counted from the earlier of `created:` and the commit that
// added the file (a rewritten date cannot reset the clock); fake-distill: status distilled with a ref that does not
// resolve or a commit that does not name the doc; over-cap: a permanent doc longer than its maxLines.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { distillProblem } from './distill.ts';
import { list, parseFrontmatter, scalar } from './frontmatter.ts';
import type { Allow } from './parse.ts';

export type Code = 'orphan' | 'expired' | 'fake-distill' | 'over-cap' | 'ungraded-number' | 'growth' | 'unread-corpus';
export interface Finding { readonly code: Code; readonly file: string; readonly line: number; readonly message: string; readonly fix: string }

const STATUSES: ReadonlySet<string> = new Set(['open', 'distilled', 'retired']);
const DAY_MS = 86_400_000;
const GIT_LOG_CHUNK = 500;
const RETIRE = 'git rm it (history is the archive), or move an untracked note to _data/archive/YYYY-MM-DD-<slug>/';
const day = (iso: string): number => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
const utcDay = (iso: string): string | null => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 10) : null);

/** The UTC date of the commit that first added the file, or null when git never saw it. */
function addedOn(root: string, file: string): string | null {
  const r = spawnSync('git', ['--no-optional-locks', 'log', '--diff-filter=A', '--format=%cI', '--', file], { cwd: root, encoding: 'utf8' });
  const oldest = (r.stdout ?? '').trim().split('\n').at(-1) ?? '';
  return utcDay(oldest);
}

/** Batches first-added UTC dates for many files into minimal `git log` calls (exact parity with addedOn's `.at(-1)`). */
export function batchAddedOn(root: string, files: readonly string[]): ReadonlyMap<string, string | null> {
  const out = new Map<string, string | null>(files.map((f) => [f, null]));
  if (!files.length) return out;
  for (let i = 0; i < files.length; i += GIT_LOG_CHUNK) {
    const chunk = files.slice(i, i + GIT_LOG_CHUNK);
    const args = ['--no-optional-locks', 'log', '--diff-filter=A', '--name-only', '-z', '--format=%x01%cI', '--', ...chunk];
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) continue;
    let current: string | null = null;
    let afterHeader = false;
    for (const raw of (r.stdout ?? '').split('\0')) {
      if (raw === '') continue;
      if (raw.startsWith('\x01')) {
        current = utcDay(raw.slice(1));
        afterHeader = true;
        continue;
      }
      // Git emits a single newline after the format's NUL before the first filename of a commit.
      const file = afterHeader && raw.startsWith('\n') ? raw.slice(1) : raw;
      afterHeader = false;
      if (current && out.has(file)) out.set(file, current);
    }
  }
  return out;
}

export function lifecycle(root: string, file: string, now: string, ttlDays: number, addedDates?: ReadonlyMap<string, string | null>): Finding[] {
  const fm = parseFrontmatter(readFileSync(join(root, file), 'utf8'));
  const at = (code: Code, line: number, message: string, fix: string): Finding[] => [{ code, file, line, message, fix }];
  if (!fm) {
    return at('orphan', 1, 'no frontmatter and not in permanentAllowlist',
      'add frontmatter (created: YYYY-MM-DD, owner: <lane>, status: open), distill it, or retire it');
  }
  const missing = ['created', 'owner', 'status'].filter((k) => !scalar(fm, k));
  if (missing.length) {
    return at('orphan', 1, `frontmatter lacks ${missing.join(', ')}`,
      'add the missing lifecycle fields (DOC-GC-POLICY.json lifecycle.requiredFrontmatter)');
  }
  const status = scalar(fm, 'status');
  if (!STATUSES.has(status)) return at(
    'orphan', fm.get('status')?.line ?? 1, `status "${status}" is not open|distilled|retired`, 'set status to open, distilled or retired',
  );
  const created = scalar(fm, 'created');
  const createdLine = fm.get('created')?.line ?? 1;
  if (!/^\d{4}-\d{2}-\d{2}/.test(created) || Number.isNaN(day(created))) {
    return at('orphan', createdLine, `created "${created}" is not YYYY-MM-DD`, 'write created as YYYY-MM-DD');
  }
  if (day(created) > day(now)) return at('orphan', createdLine, `created ${created} is after --now ${now}`, 'write the date the doc was really created');
  if (status === 'open') {
    const added = addedDates?.has(file) ? (addedDates.get(file) ?? null) : addedOn(root, file);
    const born = added && day(added) < day(created) ? added : created.slice(0, 10);
    const age = (day(now) - day(born)) / DAY_MS;
    const since = born === created.slice(0, 10) ? `created ${born}` : `first committed ${born} (frontmatter says ${created})`;
    return age > ttlDays
      ? at('expired', createdLine, `open for ${age} days (TTL ${ttlDays}), ${since}`,
        `distill it into ASSUMPTIONS, SOURCES, radar or a code gate (status: distilled + distill_to), or retire it: ${RETIRE}`)
      : [];
  }
  if (status !== 'distilled') return [];
  const refs = list(fm, 'distill_to');
  const line = fm.get('distill_to')?.line ?? fm.get('status')?.line ?? 1;
  if (!refs.length) return at('fake-distill', line, 'status distilled with no distill_to refs', 'list each target as path#id in distill_to');
  return refs.map((r) => distillProblem(root, file, r)).filter((p): p is string => p !== null)
    .map((message) => ({
      code: 'fake-distill' as const, file, line, message,
      fix: 'point distill_to at the real target, landed in a commit whose message names this doc',
    }));
}

export function overCap(root: string, file: string, allow: Allow): Finding[] {
  if (allow.maxLines === null) return [];
  const lines = readFileSync(join(root, file), 'utf8').replace(/\n$/, '').split('\n').length;
  return lines > allow.maxLines
    ? [{
      code: 'over-cap', file, line: allow.maxLines + 1,
      message: `${lines} lines over the ${allow.maxLines}-line cap (${allow.glob})`,
      fix: 'move detail into a machine-read registry or a linked doc; keep this one a map',
    }]
    : [];
}
