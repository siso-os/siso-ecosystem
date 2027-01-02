// What trades pay for, from the Software Hub, beside the business blocks this repo plans to build (corpus/store). Each block
// names the Hub's jobs it does; a daily job writes what those jobs are worth into the feeds folder as trades.json.
import { join } from 'node:path';
import { objs, readJson, str } from './parse.ts';

export interface Job { readonly id: string; readonly name: string; readonly trades: readonly string[]; readonly paid: number; readonly best: string }
export interface Demand { readonly read: string; readonly trades: number; readonly jobs: readonly Job[] }
export interface Block { readonly id: string; readonly name: string; readonly status: string; readonly jobs: readonly string[] }

export function toDemand(v: unknown): Demand | null {
  const [d] = objs([v]);
  if (!d) return null;
  const jobs = objs(d['jobs']).map((j) => ({ id: str(j['id']), name: str(j['name']), paid: Number(j['paid']) || 0, best: str(j['best']),
    trades: Array.isArray(j['trades']) ? j['trades'].map(str) : [] }));
  return jobs.length > 0 && str(d['read']) ? { read: str(d['read']), trades: Number(d['trades']) || 0, jobs } : null;
}
export const toBlocks = (v: unknown): Block[] => objs(objs([v])[0]?.['blocks']).map((b) => ({
  id: str(b['id']), name: str(b['name']), status: str(b['status']), jobs: Array.isArray(b['jobs']) ? b['jobs'].map(str) : [],
}));

export interface Wanted { readonly block: Block; readonly jobs: readonly Job[]; readonly trades: number; readonly paid: number }
/** The blocks still to build, the one most trades pay somebody else for first; then the jobs trades pay for that no block does. */
export function wanted(
  blocks: readonly Block[], demand: Demand,
): { readonly next: readonly Wanted[]; readonly uncovered: readonly Job[]; readonly lost: readonly string[] } {
  const jobs = new Map(demand.jobs.map((j) => [j.id, j])), covered = new Set(blocks.flatMap((b) => b.jobs));
  const next = blocks.filter((b) => b.status !== 'built').map((block) => {
    const mine = block.jobs.flatMap((id) => jobs.get(id) ?? []);
    return { block, jobs: mine, trades: new Set(mine.flatMap((j) => j.trades)).size, paid: mine.reduce((n, j) => n + j.paid, 0) };
  }).filter((w) => w.trades > 0).toSorted((a, b) => b.trades - a.trades || b.paid - a.paid);
  const uncovered = demand.jobs.filter((j) => !covered.has(j.id) && j.trades.length > 0)
    .toSorted((a, b) => b.trades.length - a.trades.length || b.paid - a.paid);
  return { next, uncovered, lost: [...covered].filter((id) => !jobs.has(id)).toSorted() };
}

const DAY = 86_400_000;
const STALE_DAYS = 3; // the job that writes it runs every day
export function formatWanted(blocks: readonly Block[], demand: Demand | null, today: string, limit = 5): string {
  if (!demand || blocks.length === 0) return '';
  const { next, uncovered, lost } = wanted(blocks, demand), old = Math.floor((Date.parse(today) - Date.parse(demand.read)) / DAY);
  const rows = next.slice(0, limit).map((w, i) => {
    const best = [...new Set(w.jobs.map((j) => j.best).filter(Boolean))].join(', ') || 'none';
    return `${i + 1}. ${w.block.name} (${w.block.id}), ${w.block.status === 'partial' ? 'half built' : 'not started'}\n`
      + `   ${w.trades} of ${demand.trades} trades need it, and ${w.paid.toLocaleString('en-US')} paid products sell it. Best open source: ${best}.\n`;
  });
  const body = rows.length > 0 ? rows.join('') : `All ${blocks.length} planned business blocks are built.\n`;
  const others = uncovered.slice(0, limit).map((j) => `${j.name} (${j.trades.length})`).join(', ');
  return `\nBusiness blocks to build next, by what trades pay for (Software Hub, read ${demand.read}):\n${body}`
    + (others ? `Trades need these too, and no block of ours does them: ${others}.\n` : '')
    + (lost.length > 0 ? `The Software Hub no longer has these jobs, so mend "jobs" in corpus/store/starter-25-blocks.json: ${lost.join(', ')}.\n` : '')
    + (old > STALE_DAYS ? `This list is ${old} days old: the daily job com.siso.bedrock-feeds has stopped.\n` : '');
}

/** The section `ask --next` prints, or nothing when this machine has no feed. */
export const wantedHere = (repo: string, feeds: string, today: string): string =>
  formatWanted(toBlocks(readJson(join(repo, 'corpus', 'store', 'starter-25-blocks.json'))), toDemand(readJson(join(feeds, 'trades.json'))), today);
