// The cold tier: the reasoning vault (siso-bedrock-vault), never read at boot, pulled only by a query or a proposal.
// tombstones.jsonl rows and rejected attempts are dead ends; other attempts and the research dossiers are corpus.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isObj, objs, readJson, readJsonl, str, type Json } from './parse.ts';
import { clip, record } from './record.ts';
import type { KbRecord } from './record.ts';

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []))
    .toSorted();
}

export function loadCold(vault: string): KbRecord[] {
  const out: KbRecord[] = [];
  for (const t of readJsonl(join(vault, 'tombstones.jsonl'))) {
    const ev = isObj(t['evidence']) ? str(t['evidence']['cmd']) : '';
    out.push(record({
      section: 'dead', tier: 'cold', ref: `vault:tombstones.jsonl#${str(t['key'])}`,
      title: `${str(t['item'])}: ${str(t['approach'])}`, status: 'TOMBSTONED',
      why: str(t['why']), reopen: `evidence that this no longer holds${ev ? ` (the kill was read from \`${ev}\`)` : ''}, passed as --reopen-evidence`,
      handles: [str(t['key']), str(t['item'])], raw: t }));
  }
  for (const a of readJsonl(join(vault, 'attempts.jsonl'))) {
    const rejected = str(a['verdict']) === 'rejected';
    out.push(record({
      section: rejected ? 'dead' : 'corpus', tier: 'cold', ref: `vault:attempts.jsonl#${str(a['key'])}`,
      title: `${str(a['item'])}: ${str(a['action'])}`,
      status: rejected ? 'REJECTED' : str(a['verdict']), why: str(a['reason']),
      reopen: rejected ? 'a new attempt with evidence the reason no longer holds' : '',
      handles: rejected ? [str(a['key']), str(a['item'])] : [], raw: a }));
  }
  return out;
}

/** Research dossiers whose text holds every term: path and the first matching line. Read only for a query. */
export function searchResearch(vault: string, terms: readonly string[]): KbRecord[] {
  const out: KbRecord[] = [];
  for (const f of files(join(vault, 'research'))) {
    const text = readFileSync(f, 'utf8');
    const lower = text.toLowerCase();
    if (!terms.every((t) => lower.includes(t))) continue;
    const line = text.split('\n').find((l) => l.toLowerCase().includes(terms[0] ?? '')) ?? '';
    const ref = `vault:${relative(vault, f).split(sep).join('/')}`;
    out.push(record({ section: 'corpus', tier: 'cold', ref, title: 'research dossier', status: 'RESEARCH', why: clip(line.trim(), 200), raw: ref }));
  }
  return out;
}

const CORPUS_KEYS = [
  'atoms', 'blocks', 'builders', 'verticals', 'theses', 'tiers', 'layers', 'questions', 'freeModels', 'candidates', 'landmines', 'archivedDoNotBuildOn',
  'pillars', 'picks', 'libraryItems', 'permissiveEntries', 'blockedEntries', 'entries', 'sources',
] as const;
const ID_KEYS = ['id', 'name', 'slug', 'vertical', 'pick', 'layer'];
/** Strata name their fields differently. A record is titled by what it says; its bare id is the last resort. */
const TITLE_KEYS = ['title', 'name', 'vertical', 'work', 'pick', 'mechanism', 'question', 'law', 'whatHappened', 'principle', 'rule', 'claim'];
const WHY_KEYS = [
  'thesis', 'finding', 'doctrine', 'summary', 'claim', 'mechanism', 'question', 'rule', 'reason', 'detail', 'trap', 'steal', 'note', 'physicsFloor',
  'principle', 'coreLaw', 'concreteFixImplemented', 'operationalRule', 'law', 'physics', 'description', 'why', 'decisionGate',
];
const pick = (item: Json, keys: readonly string[], not = ''): string => keys.map((k) => str(item[k])).find((v) => v !== '' && v !== not) ?? '';

/** Every corpus file: the ones the index lists, plus any on disk it has not caught up with, so a new file is never invisible. */
function corpusFiles(corpusDir: string, idx: Json): string[] {
  const listed = objs(idx['entries']).map((e) => str(e['path'])).filter(Boolean);
  const nested = files(corpusDir).filter((f) => f.endsWith('.json')).map((f) => relative(corpusDir, f).split(sep).join('/')).filter((f) => f.includes('/'));
  return [...new Set([...listed, ...nested])];
}

/** Indexed entries from an external siso-corpus repo (corpus-index.json), loaded on demand. */
export function loadExternalCorpus(corpusDir: string): KbRecord[] {
  const idx = readJson(join(corpusDir, 'corpus-index.json'));
  if (!isObj(idx)) return [];
  const out: KbRecord[] = [];
  for (const rel of corpusFiles(corpusDir, idx)) {
    const doc = readJson(join(corpusDir, rel));
    if (!isObj(doc)) continue;
    for (const key of CORPUS_KEYS) {
      if (key === 'archivedDoNotBuildOn' && Array.isArray(doc[key])) {
        for (const raw of doc[key].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)) {
          const id = raw.trim().split(/\s+/)[0] || raw.trim();
          out.push(record({
            section: 'dead', tier: 'cold', ref: `corpus:${rel}#${id}`, title: raw.trim(), status: 'ARCHIVED',
            why: clip(raw.trim(), 200), reopen: 'evidence upstream is maintained and license-safe', handles: [id], raw,
          }));
        }
      }
      for (const item of objs(doc[key])) {
        const id = pick(item, ID_KEYS);
        if (!id) continue;
        const title = clip(pick(item, TITLE_KEYS), 160) || id, why = pick(item, WHY_KEYS, title) || pick(item, WHY_KEYS);
        const status = str(item['status']) || str(item['tier']) || key.toUpperCase();
        out.push(record({ section: 'corpus', tier: 'cold', ref: `corpus:${rel}#${id}`, title, status, why: clip(why, 200), raw: item }));
      }
    }
  }
  return out;
}
