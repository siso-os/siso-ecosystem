// The doc GC in one call: policy -> scope -> the six checks -> the ratchet. Exit 0 clean (warnings allowed); 1 a
// finding beyond the baseline, a stale baseline entry or a refused baseline rewrite; 2 when it cannot judge (no policy,
// not a git work tree, a bad --now, an unreadable baseline, a numbers-tool error). An error is never reported as 0.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { batchAddedOn, lifecycle, overCap, type Finding } from './checks.ts';
import { unreadCorpus } from './corpus.ts';
import { parseFrontmatter, scalar } from './frontmatter.ts';
import { growth } from './growth.ts';
import { ungradedNumbers } from './numbers.ts';
import { parsePolicy, readJson } from './parse.ts';
import { applyBaseline, entryLine, growsBy, loadBaseline, saveBaseline } from './ratchet.ts';
import { classifier, scope } from './scope.ts';

export interface DocGcOptions {
  readonly repo: string;
  readonly policy: string;
  readonly now: string;
  readonly numbersTool: string | null;
  readonly baseline: string | null;
  readonly writeBaseline: string | null;
}

export interface Stale { readonly entry: string; readonly file: string; readonly line: number }

export interface DocGcReport {
  readonly exit: 0 | 1 | 2;
  readonly error: string | null;
  readonly inbox: number;
  readonly permanent: number;
  readonly findings: readonly Finding[];
  readonly fresh: readonly Finding[];
  readonly tolerated: readonly Finding[];
  readonly stale: readonly Stale[];
  readonly warnings: readonly string[];
  readonly wrote: string | null;
}

const EMPTY = { inbox: 0, permanent: 0, findings: [], fresh: [], tolerated: [], stale: [], warnings: [], wrote: null } as const;
const failed = (error: string): DocGcReport => ({ ...EMPTY, exit: 2, error });
const byPlace = (a: Finding, b: Finding): number => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code);

export function runDocGc(o: DocGcOptions): DocGcReport {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.now) || Number.isNaN(Date.parse(`${o.now}T00:00:00Z`))) return failed(`--now ${o.now} is not YYYY-MM-DD`);
  const policy = parsePolicy(readJson(o.policy));
  if (!policy) return failed(`policy ${o.policy} is missing or lacks scope.inboxGlobs, scope.permanentAllowlist or lifecycle.inboxTtlDays`);
  if (spawnSync('git', ['--no-optional-locks', 'rev-parse', '--is-inside-work-tree'], { cwd: o.repo, encoding: 'utf8' }).stdout?.trim() !== 'true') {
    return failed(`${o.repo} is not a git work tree: the GC reads commit dates and distillation commits`);
  }
  const scoped = scope(o.repo, policy);
  const counts = { inbox: scoped.inbox.length, permanent: scoped.permanent.length };
  const numbers = ungradedNumbers(o.repo, scoped.inbox, o.numbersTool);
  if ('error' in numbers) return { ...failed(numbers.error), ...counts };
  const kindOf = classifier(policy);
  const grew = growth(o.repo, o.now, [...scoped.inbox, ...scoped.permanent.map((p) => p.file)], (f) => kindOf(f) !== null);
  if ('error' in grew) return { ...failed(grew.error), ...counts };
  const nowDay = Date.parse(`${o.now}T00:00:00Z`);
  const openInbox = scoped.inbox.filter((f) => {
    const fm = parseFrontmatter(readFileSync(join(o.repo, f), 'utf8'));
    if (!fm || scalar(fm, 'status') !== 'open') return false;
    const created = scalar(fm, 'created');
    if (!scalar(fm, 'owner') || !/^\d{4}-\d{2}-\d{2}/.test(created)) return false;
    const born = Date.parse(`${created.slice(0, 10)}T00:00:00Z`);
    return !Number.isNaN(born) && born <= nowDay;
  });
  const addedDates = batchAddedOn(o.repo, openInbox);
  const findings = [
    ...scoped.inbox.flatMap((f) => lifecycle(o.repo, f, o.now, policy.ttlDays, addedDates)),
    ...scoped.permanent.flatMap(({ file, allow }) => overCap(o.repo, file, allow)),
    ...numbers.findings,
    ...unreadCorpus(o.repo),
    ...(grew.finding ? [grew.finding] : []),
  ].toSorted(byPlace);
  const base = { ...EMPTY, ...counts, findings, warnings: grew.warning ? [grew.warning] : [] };
  if (o.writeBaseline) {
    const old = existsSync(o.writeBaseline) ? loadBaseline(o.writeBaseline) : { entries: null };
    if ('error' in old) return { ...base, exit: 2, error: old.error };
    const grown = old.entries ? growsBy(findings, old.entries) : [];
    if (grown.length) {
      const msg = `refusing to grow ${o.writeBaseline} by ${grown.join(', ')}: fix those findings (the baseline only shrinks)`;
      return { ...base, exit: 1, error: msg };
    }
    saveBaseline(o.writeBaseline, findings);
    return { ...base, exit: 0, error: null, wrote: o.writeBaseline };
  }
  const loaded = o.baseline ? loadBaseline(o.baseline) : { entries: [] };
  if ('error' in loaded) return { ...base, exit: 2, error: loaded.error };
  const { fresh, tolerated, stale } = applyBaseline(findings, loaded.entries);
  const staleAt = stale.map((entry) => ({ entry, file: o.baseline ?? '', line: o.baseline ? entryLine(o.baseline, entry) : 0 }));
  return { ...base, exit: fresh.length || stale.length ? 1 : 0, error: null, fresh, tolerated, stale: staleAt };
}
