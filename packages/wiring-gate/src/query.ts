import { checkLifecycle } from './checks/shard-lifecycle.ts';
import { webUrl } from './shard-schema.ts';

export type Filters = {
  pillar?: string | undefined; sub_pillar?: string | undefined; stage?: string | undefined; kind?: string | undefined;
  text?: string | undefined; stuck?: boolean | undefined; urls_only?: boolean | undefined;
};

export function buildIndex(input: string, now = Date.now()) {
  const { errors, shards, graves, stuck } = checkLifecycle(input, now);
  const ids = new Set(shards.map(s => s.id));
  const entries = [...shards, ...Array.from(graves.values()).filter(g => !ids.has(g.id)).map(g => ({ ...g, stage: 'cut' }))];
  const rows = entries.map(s => ({
    id: s.id, title: s.title ?? s.id, pillar: s.pillar, sub_pillar: s.sub_pillar, stage: s.stage, kind: s.kind,
    stuck: stuck.has(s.id), cut_reason: s.cut_reason, graveyard_ref: s.graveyard_ref,
    urls: 'sources' in s ? s.sources.map(source => source.ref).filter(webUrl) : [],
    search: JSON.stringify(s).toLowerCase(),
  }));
  // Expired records are queryable so an agent can find and resolve the failure.
  const invalid = errors.filter(error => error.code !== 'stuck');
  function query(filters: Filters = {}) {
    const needle = filters.text?.toLowerCase();
    const matches = rows.filter(row =>
      (!filters.pillar || row.pillar === filters.pillar)
      && (!filters.sub_pillar || row.sub_pillar === filters.sub_pillar || row.sub_pillar?.startsWith(filters.sub_pillar + '/'))
      && (!filters.stage || row.stage === filters.stage) && (!filters.kind || row.kind === filters.kind)
      && (!filters.stuck || row.stuck) && (!needle || row.search.includes(needle)));
    if (filters.urls_only) return [...new Set(matches.flatMap(row => row.urls))].toSorted();
    return matches.map(({ search: _search, ...row }) => row);
  }
  return { ok: !invalid.length, errors: invalid, query };
}
