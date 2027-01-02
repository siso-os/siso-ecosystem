// The hot tier: the registries a repo carries (STACK-DECISIONS.json, packages/radar/candidates.json, ASSUMPTIONS.json,
// corpus/*.json with RETIRED-CLAIMS.json, GOD-QUESTIONS/registry/*.json), read as records. A missing file is skipped.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isObj, objs, readJson, str, type Json } from './parse.ts';
import { head, record, type KbRecord, type Review } from './record.ts';

export const RADAR = 'packages/radar/candidates.json';
const DEAD_KEY = /failed|trap|retired|reject/i;
const first = (o: Json, keys: readonly string[]): string => keys.map((k) => str(o[k])).find(Boolean) ?? '';
const WHY = [
  'reason', 'why', 'lesson', 'failurePhysics', 'truth', 'evidence', 'claim',
  'what', 'mechanism', 'bugClassPrevented', 'failure', 'note', 'question',
];

function stack(repo: string, out: KbRecord[], reviews: Review[]): void {
  const s = readJson(join(repo, 'STACK-DECISIONS.json'));
  if (!isObj(s)) return;
  if (str(s['reviewBy'])) reviews.push({ ref: 'STACK-DECISIONS.json', reviewBy: str(s['reviewBy']) });
  for (const d of objs(s['dimensions'])) {
    for (const c of objs(d['choices'])) {
      const ref = `STACK-DECISIONS.json#${str(d['id'])}`, title = str(c['pick']), status = str(c['status']);
      out.push(status === 'REJECT'
        ? record({ section: 'dead', tier: 'hot', ref, title, status, why: str(c['evidence']), reopen: str(c['falsifier']), handles: [head(title)], raw: c })
        : record({ section: 'adopted', tier: 'hot', ref, title, status, why: str(c['useWhen']), raw: c }));
    }
  }
}

function radar(repo: string, out: KbRecord[]): void {
  for (const c of objs((readJson(join(repo, RADAR)) as Json | null)?.['candidates'])) {
    const ref = `${RADAR}#${str(c['id'])}`, title = str(c['name']), status = str(c['status']);
    const section = status === 'REJECT' ? 'dead' : status === 'ADOPT' ? 'adopted' : 'radar';
    out.push(record({
      section, tier: 'hot', ref, title, status, why: str(c['note']),
      reopen: section === 'dead' ? str(c['falsifier']) : '', handles: [str(c['id']), head(title)], raw: c,
    }));
  }
}

function assumptions(repo: string, out: KbRecord[], reviews: Review[]): void {
  for (const a of objs((readJson(join(repo, 'ASSUMPTIONS.json')) as Json | null)?.['assumptions'])) {
    const ref = `ASSUMPTIONS.json#${str(a['id'])}`, status = str(a['status']);
    if (str(a['reviewBy'])) reviews.push({ ref, reviewBy: str(a['reviewBy']) });
    out.push(status === 'FALSIFIED'
      ? record({
        section: 'dead', tier: 'hot', ref, title: str(a['claim']), status,
        why: str(a['currentMeasured']) || str(a['next']), reopen: 'its falsifierCmd re-run exits 0', raw: a,
      })
      : record({ section: 'assumption', tier: 'hot', ref, title: str(a['claim']), status, why: str(a['currentMeasured']), raw: a }));
  }
}

function retired(repo: string, out: KbRecord[]): void {
  for (const c of objs((readJson(join(repo, 'corpus', 'RETIRED-CLAIMS.json')) as Json | null)?.['claims'])) {
    const receipt = str(c['receipt']);
    out.push(record({
      section: 'dead', tier: 'hot', ref: `corpus/RETIRED-CLAIMS.json#${str(c['id'])}`,
      title: str(c['id']), status: 'RETIRED', why: str(c['reason']),
      reopen: `a new MEASURED receipt that overturns ${receipt || 'its evidence'}, then the claim removed from corpus/RETIRED-CLAIMS.json`,
      handles: Array.isArray(c['candidateIds']) ? c['candidateIds'].map(str) : [], pattern: str(c['pattern']) || null, raw: c }));
  }
}

// Corpus files read by hot tier (RETIRED-CLAIMS.json is read separately).
const CORPUS_FILES = [
  'AGENT-KIT-SPEC.json', 'BIG-PICTURE-BACKLOG.json', 'CANON-PILLARS.json', 'CANONICAL-IDEAS-LEDGER.json',
  'ELITE-ORG-RULES.json', 'IMMORTAL-IDEAS.json', 'LAB-PAPERS-INDEX.json', 'LEVERAGE-LADDER.json', 'PEOPLE-GRAPH.json',
  'PHYSICS-BREAKERS.json', 'SISO-OPERATIONAL-SAVES.json', 'SOURCES.json', 'drives/drives.json',
] as const;
/** Every array of records in a corpus file, and every { rule, items } section: a dead section's rule is its reopen bar. */
function corpus(repo: string, out: KbRecord[], reviews: Review[]): void {
  const dir = join(repo, 'corpus');
  if (!existsSync(dir)) return;
  for (const f of CORPUS_FILES) {
    const j = existsSync(join(dir, f)) ? readJson(join(dir, f)) : null;
    if (!isObj(j)) continue;
    if (str(j['reviewBy'])) reviews.push({ ref: `corpus/${f}`, reviewBy: str(j['reviewBy']) });
    for (const [key, v] of Object.entries(j)) {
      const items = Array.isArray(v) ? objs(v) : isObj(v) ? objs(v['items']) : [];
      const rule = isObj(v) ? str(v['rule']) : '';
      for (const o of items) {
        const id = str(o['id']) || str(o['name']);
        if (!id) continue;
        const status = str(o['status']) || str(o['verdict']) || str(o['scoutVerdict']);
        const dead = DEAD_KEY.test(key) || status === 'REJECT';
        const pattern = key === 'retiredClaims' ? str(o['wrong']) || null : null;
        out.push(record({ section: dead ? 'dead' : 'corpus', tier: 'hot', ref: `corpus/${f}#${id}`, title: str(o['title']) || str(o['name']) || id,
          status: dead ? (status || key) : status || key, why: first(o, WHY), reopen: dead ? rule || 'a falsifier that says what is different this time' : '',
          handles: dead ? [id, head(str(o['name']) || str(o['title']))] : [], pattern, raw: o }));
      }
    }
  }
}

function godQuestions(repo: string, out: KbRecord[], reviews: Review[]): void {
  const dir = join(repo, 'GOD-QUESTIONS', 'registry');
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).toSorted()) {
    const q = readJson(join(dir, f));
    if (!isObj(q)) continue;
    const ref = `GOD-QUESTIONS/registry/${f}`;
    if (str(q['review_due_at'])) reviews.push({ ref, reviewBy: str(q['review_due_at']) });
    out.push(record({
      section: 'gq', tier: 'hot', ref, title: `${str(q['id'])} ${str(q['title'])}`,
      status: `${str(q['state'])} ${str(q['verdict'])}`.trim(), why: str(q['question']), raw: q,
    }));
  }
}

export function loadHot(repo: string): { records: KbRecord[]; reviews: Review[] } {
  const records: KbRecord[] = [];
  const reviews: Review[] = [];
  stack(repo, records, reviews);
  radar(repo, records);
  assumptions(repo, records, reviews);
  retired(repo, records);
  corpus(repo, records, reviews);
  godQuestions(repo, records, reviews);
  return { records, reviews };
}
