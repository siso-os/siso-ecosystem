// status: how many rows each tier holds, by status, and every reviewBy date that falls due within the window
// (14 days by default; a date already past is listed as expired). The date is an argument, never the wall clock.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadCold } from './cold.ts';
import { loadHot } from './hot.ts';
import type { KbRecord } from './record.ts';

export interface Due { readonly ref: string; readonly reviewBy: string; readonly days: number }
export interface StatusResult {
  readonly now: string; readonly windowDays: number; readonly hot: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly cold: Readonly<Record<string, Readonly<Record<string, number>>>> | null; readonly due: readonly Due[];
}

const DAY_MS = 86_400_000;
const registry = (ref: string): string => (ref.startsWith('GOD-QUESTIONS/registry/') ? 'GOD-QUESTIONS/registry' : ref.split('#')[0] ?? ref);
function tally(records: readonly KbRecord[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const r of records) {
    const row = (out[registry(r.ref)] ??= {});
    row[r.status || '(none)'] = (row[r.status || '(none)'] ?? 0) + 1;
  }
  return out;
}

export function status(repo: string, vault: string | null, now: string, windowDays = 14): StatusResult {
  const hot = loadHot(repo);
  const cold = vault ? tally(loadCold(vault)) : null;
  if (cold && vault) {
    const research = join(vault, 'research');
    const count = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(dir, e.name)) : 1), 0);
    cold['vault:research'] = { files: existsSync(research) ? count(research) : 0 };
  }
  const t = Date.parse(`${now}T00:00:00Z`);
  const due = hot.reviews.map((r) => ({ ...r, days: Math.round((Date.parse(`${r.reviewBy.slice(0, 10)}T00:00:00Z`) - t) / DAY_MS) }))
    .filter((r) => Number.isFinite(r.days) && r.days <= windowDays).toSorted((a, b) => a.days - b.days || (a.ref < b.ref ? -1 : 1));
  return { now, windowDays, hot: tally(hot.records), cold, due };
}

export function formatStatus(s: StatusResult): string {
  const block = (tier: Readonly<Record<string, Readonly<Record<string, number>>>>): string[] => Object.entries(tier).toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([reg, by]) => {
      const total = Object.values(by).reduce((a, b) => a + b, 0);
      const counts = Object.entries(by).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ');
      return `  ${reg}: ${total} rows (${counts})`;
    });
  const expired = s.due.filter((d) => d.days < 0).length;
  return `${[
    `siso-kb status on ${s.now}`, 'HOT (the repo\'s registries)', ...block(s.hot),
    ...(s.cold ? ['COLD (the vault)', ...block(s.cold)] : ['COLD: no --vault given']),
    `REVIEW DUE within ${s.windowDays} days: ${s.due.length} (${expired} already expired)`,
    ...s.due.map((d) => `  ${d.reviewBy.slice(0, 10)} ${d.days < 0 ? `EXPIRED ${-d.days} d ago` : `in ${d.days} d`}  ${d.ref}`),
  ].join('\n')}\n`;
}
