// SPDX-License-Identifier: MIT
// A workspace adapter owns editorial choices. This boundary owns visibility, evidence and every derived view.
import { readFileSync } from 'node:fs';
import type { CompiledIndex } from './compiler.ts';
import { worldNorm as norm, sha256 } from './text.ts';
import { searcher } from './query.ts';
import {
  cleanTableColumns, cleanTableKpis, cleanTableRecord, cleanTimeline,
  projectCardVisuals, projectShowcase, safeMedia,
} from './world-visuals.ts';
import type {
  WorldBeats, WorldExtras, WorldMedia, WorldMetric, WorldNextStep,
  WorldProofLink, WorldQuote, WorldReplacedSoftware,
  WorldTableColumn, WorldTableKpi, WorldTableRecord, WorldTimelineEvent,
} from './world-visuals.ts';

const LEVELS = ['public', 'client-showcase', 'internal', 'local-sealed', 'excluded-machine'] as const;
type Audience = 'public' | 'client-showcase' | 'internal';
type Ring = (typeof LEVELS)[number];
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const DAY = 86_400_000;
const LIMIT = 250_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface WorldProfile {
  readonly tenant: string;
  readonly title: string;
  readonly locale: string;
  readonly audience: Audience;
  readonly asOf: string;
  readonly intro?: { readonly title: string; readonly description: string };
  readonly banned: readonly string[];
}
export interface WorldSource {
  readonly tenant: string;
  readonly ring: Ring;
  readonly ref: string;
  readonly text: string;
}
export interface WorldEvidence {
  readonly source: WorldSource;
  readonly conditions?: readonly string[];
  readonly start: number;
  readonly end: number;
}
export interface WorldInput {
  readonly id: string;
  readonly title: string;
  readonly area: string;
  readonly summary: string;
  readonly status: 'reported' | 'testing' | 'research' | 'planned' | 'decision' | 'disputed';
  readonly guards: readonly string[];
  readonly evidence: readonly WorldEvidence[];
  readonly questions?: readonly { readonly q: string; readonly a: string }[];
  readonly proof?: { readonly env: 'synthetic-dev'; readonly capturedAt: string; readonly sha256: string };
  readonly beats?: WorldBeats;
  readonly media?: readonly WorldMedia[];
  readonly replaces?: readonly string[];
  readonly quote?: WorldQuote;
  readonly number?: string;
  readonly department?: string;
  readonly metrics?: readonly WorldMetric[];
  readonly bullets?: readonly string[];
  readonly specs?: readonly string[];
  readonly replacesDetail?: readonly WorldReplacedSoftware[];
  readonly proofs?: readonly WorldProofLink[];
  readonly nextSteps?: readonly WorldNextStep[];
}
export interface WorldTable {
  readonly id: string;
  readonly name: string;
  readonly source: WorldSource;
  readonly rows: readonly (readonly [string, string, string])[];
  readonly group?: string;
  readonly description?: string;
  readonly kpis?: readonly WorldTableKpi[];
  readonly columns?: readonly WorldTableColumn[];
  readonly records?: readonly WorldTableRecord[];
  readonly defaultSort?: { readonly key: string; readonly dir?: 'asc' | 'desc' };
  readonly timeline?: readonly WorldTimelineEvent[];
}
export interface WorldScene {
  readonly id: string;
  readonly caption: string;
  readonly seconds: number;
  readonly media?: string;
  readonly title?: string;
}
export interface WorldTour { readonly tenant: string; readonly ring: Ring; readonly name: string; readonly scenes: readonly WorldScene[] }
function demand(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new Error('Knowledge projection refused: ' + reason);
}
function date(day: string): number {
  const n = Date.parse(day + 'T00:00:00Z');
  demand(DATE.test(day) && Number.isFinite(n) && new Date(n).toISOString().startsWith(day), 'invalid date');
  return n;
}
function visible(p: WorldProfile, s: Pick<WorldSource, 'tenant' | 'ring'>): boolean {
  const level = LEVELS.indexOf(s.ring);
  demand(level >= 0, 'unknown source audience');
  return s.tenant === p.tenant && level <= LEVELS.indexOf(p.audience);
}
function clean(p: WorldProfile, text: string): string {
  demand(typeof text === 'string' && text.trim().length > 0, 'missing text');
  demand(Buffer.byteLength(text) < LIMIT, 'text too large');
  demand(!/(?:cloudfront.{0,30}(?:error|403)|deformed hands|extra fingers|BEGIN [A-Z ]*PRIVATE KEY|@[\w.-]{1,253}\.[a-z]{2,})/iu.test(text), 'unsafe text');
  const folded = norm(text);
  demand(!p.banned.some((word) => folded.includes(norm(word))), 'denied content');
  return text;
}
function safeRef(p: WorldProfile, ref: string): string {
  demand(/^[\w.-]+(?:\/[\w.-]+)*$/.test(ref) && !ref.split('/').some((s) => s.startsWith('.')), 'invalid reference');
  return clean(p, ref);
}
function cite(p: WorldProfile, e: WorldEvidence) {
  const bytes = Buffer.from(e.source.text);
  demand(Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end) && e.start >= 0 && e.start < e.end && e.end <= bytes.length, 'invalid byte range');
  const part = bytes.subarray(e.start, e.end);
  const quote = new TextDecoder('utf-8', { fatal: true }).decode(part);
  demand(quote.trim().length > 0, 'empty evidence');
  return { ref: safeRef(p, e.source.ref), start: e.start, end: e.end, digest: sha256(part) };
}
function checks(p: WorldProfile) {
  return {
    asOf: p.asOf,
    clean: (text: string) => clean(p, text),
    demand,
    date,
    visible: (s: Pick<WorldSource, 'tenant' | 'ring'>) => visible(p, s),
  };
}
function card(p: WorldProfile, row: WorldInput) {
  demand(ID.test(row.id) && ['reported', 'testing', 'research', 'planned', 'decision', 'disputed'].includes(row.status), 'invalid record');
  demand(row.evidence.length > 0 && Array.isArray(row.guards), 'missing evidence or conditions');
  demand(row.summary.trim().split(/\s+/).length <= 150, 'summary too long');
  clean(p, row.id);
  const evidence = row.evidence.map((e) => cite(p, e));
  const guards = row.guards.map((g: string) => clean(p, g));
  for (const item of row.evidence) {
    demand((item.conditions ?? []).every((g) => guards.includes(g)), 'missing required condition');
  }
  const questions = (row.questions ?? []).map(({ q, a }) => ({ q: clean(p, q), a: clean(p, a) }));
  let proof = null;
  if (row.proof !== undefined) {
    const { env, capturedAt, sha256: digest } = row.proof;
    const age = date(p.asOf) - date(capturedAt);
    demand(env === 'synthetic-dev' && age >= 0 && age <= 30 * DAY && /^[a-f0-9]{64}$/.test(digest), 'ineligible capture');
    proof = { env, capturedAt, sha256: digest };
  }
  const vis = projectCardVisuals(row, checks(p));
  return { id: row.id, title: clean(p, row.title), area: clean(p, row.area), summary: clean(p, row.summary),
    status: row.status, guards, questions, proof, evidence, ...vis };
}
type Card = ReturnType<typeof card>;
function indexOfCards(p: WorldProfile, cards: readonly Card[]): CompiledIndex {
  return { schema: 'knowledge-compiler.index/1', compiledFor: p.asOf, sources: { corpusSha256: sha256(JSON.stringify(cards)), claimsSha256: sha256('') },
    areas: {}, claims: [], entries: cards.map((c) => ({
      id: c.id, topic: c.title,
      aliases: [
        c.id, c.area, ...(c.number ? ['#' + c.number] : []), ...(c.department ? [c.department] : []),
        ...(c.replaces ?? []), ...(c.replacesDetail ?? []).map((r) => r.software), ...c.questions.map((q) => q.q),
      ],
      area: c.area, status: 'current', verifiedDate: p.asOf, expires: null, settled: false,
      summary: [
        c.status, c.summary, ...(c.metrics ?? []).map((m) => m.label), ...(c.bullets ?? []), ...(c.specs ?? []),
        ...(c.beats ? [c.beats.pain, c.beats.outcome] : []), ...(c.replaces ?? []),
        ...(c.replacesDetail ?? []).flatMap((r) => [r.software, r.price ?? '']),
        ...(c.nextSteps ?? []).map((n) => n.step), ...(c.quote ? [c.quote.words] : []),
        ...c.guards, ...c.questions.flatMap((q) => [q.q, q.a]),
      ].filter(Boolean).join(' '),
      home: c.evidence.map((e) => e.ref + '@' + e.start + '-' + e.end).join(', '), also: [], supersededBy: null,
    })) };
}
function tableFiles(p: WorldProfile, t: WorldTable, files: Map<string, string>) {
  demand(ID.test(t.id), 'invalid table');
  clean(p, t.id);
  const ck = checks(p);
  const shards: string[] = [];
  let chunk: string[] = [];
  let size = 3;
  function flush(): void {
    if (!chunk.length) return;
    const name = 'api/tables/' + t.id + '-' + shards.length + '.json';
    demand(!files.has(name), 'duplicate table');
    files.set(name, '[' + chunk.join(',') + ']\n');
    shards.push(name);
    chunk = [];
    size = 3;
  }
  const isRich = t.records !== undefined || t.columns !== undefined;
  let count = t.rows.length;
  let digestInput = '';
  let metaPath: string | undefined;
  let offlinePayload: unknown = t.rows;
  if (isRich) {
    demand(t.columns !== undefined && t.records !== undefined, 'invalid rich table');
    const cols = cleanTableColumns(t.columns, ck);
    const cleanedRecords: Record<string, unknown>[] = [];
    for (const rec of t.records) {
      const cleaned = cleanTableRecord(rec, ck);
      const record = JSON.stringify(cleaned);
      const bytes = Buffer.byteLength(record) + 1;
      demand(bytes + 3 <= LIMIT, 'record too large');
      if (chunk.length === 500 || size + bytes > LIMIT) flush();
      chunk.push(record);
      size += bytes;
      cleanedRecords.push(cleaned);
    }
    flush();
    count = cleanedRecords.length;
    const defaultSort = t.defaultSort === undefined ? undefined : {
      key: t.defaultSort.key,
      dir: t.defaultSort.dir === 'asc' ? 'asc' : 'desc',
    };
    if (defaultSort !== undefined) demand(cols.some((c) => c.key === defaultSort.key), 'invalid table sort');
    const metaObj = {
      id: t.id,
      name: clean(p, t.name),
      group: t.group === undefined ? undefined : clean(p, t.group),
      description: t.description === undefined ? undefined : clean(p, t.description),
      kpis: cleanTableKpis(t.kpis, ck),
      columns: cols,
      defaultSort,
      timeline: cleanTimeline(t.timeline, ck),
    };
    metaPath = 'api/tables/' + t.id + '-meta.json';
    const metaJson = JSON.stringify(metaObj) + '\n';
    demand(Buffer.byteLength(metaJson) <= LIMIT, 'table metadata too large');
    files.set(metaPath, metaJson);
    digestInput = metaJson + JSON.stringify(cleanedRecords);
    offlinePayload = { meta: metaObj, records: cleanedRecords };
  } else {
    for (const row of t.rows) {
      demand(row.length === 3, 'invalid table width');
      const record = JSON.stringify(row.map((v) => clean(p, v)));
      const bytes = Buffer.byteLength(record) + 1;
      demand(bytes + 3 <= LIMIT, 'record too large');
      if (chunk.length === 500 || size + bytes > LIMIT) flush();
      chunk.push(record);
      size += bytes;
    }
    flush();
    digestInput = JSON.stringify(t.rows);
  }
  const group = t.group === undefined ? undefined : clean(p, t.group);
  return {
    catalog: {
      id: t.id,
      name: clean(p, t.name),
      ...(group === undefined ? {} : { group }),
      count,
      shards,
      ...(metaPath === undefined ? {} : { meta: metaPath }),
      ref: safeRef(p, t.source.ref),
      digest: sha256(digestInput),
    },
    offline: offlinePayload,
  };
}

/** Filter before counting, ranking, generating search terms or serializing. Never serialize adapter objects. */
export function projectWorld(
  p: WorldProfile,
  rows: readonly WorldInput[],
  tables: readonly WorldTable[] = [],
  tours: readonly WorldTour[] = [],
  extras?: WorldExtras,
) {
  demand(ID.test(p.tenant) && ['public', 'client-showcase', 'internal'].includes(p.audience), 'invalid workspace');
  demand(p.banned.every((value) => norm(value).length > 0), 'empty exclusion');
  clean(p, p.tenant);
  date(p.asOf);
  const locale = Intl.getCanonicalLocales(p.locale)[0];
  demand(locale !== undefined, 'invalid locale');
  const ck = checks(p);
  const cards = rows.filter((r) => r.evidence.every((e) => visible(p, e.source))).map((r) => card(p, r));
  const ids = new Set(cards.map((c) => c.id));
  demand(ids.size === cards.length, 'duplicate record');
  const files = new Map<string, string>();
  const builtTables = tables.filter((t) => visible(p, t.source)).map((t) => tableFiles(p, t, files));
  const catalogs = builtTables.map((t) => t.catalog);
  demand(new Set(catalogs.map((t) => t.id)).size === catalogs.length, 'duplicate table');
  const stories = tours.filter((tour) => visible(p, tour) && tour.scenes.every((s) => ids.has(s.id))).map((tour) => {
    demand(tour.scenes.length > 0, 'empty tour');
    return { name: clean(p, tour.name), scenes: tour.scenes.map(({ id, caption, seconds, media, title }) => {
      demand(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 180, 'invalid timing');
      return {
        id, caption: clean(p, caption), seconds,
        ...(media === undefined ? {} : { media: safeMedia(media, ck) }),
        ...(title === undefined ? {} : { title: clean(p, title) }),
      };
    }) };
  });
  const showcase = projectShowcase(extras, ck);
  const index = indexOfCards(p, cards);
  const title = clean(p, p.title);
  const intro = p.intro === undefined ? undefined : { title: clean(p, p.intro.title), description: clean(p, p.intro.description) };
  const meta = { schema: 'knowledge.world/1', site: title, title, intro, locale, audience: p.audience, asOf: p.asOf,
    count: cards.length, tables: catalogs, records: 'api/records.json', search: 'api/search.json', tours: 'api/tours.json',
    ...(showcase ? { showcase: 'api/showcase.json' } : {}) };
  for (const [name, value] of [['world.json', meta], [meta.records, cards], [meta.search, index], [meta.tours, stories]] as const) {
    files.set(name, JSON.stringify(value) + '\n');
  }
  if (showcase) files.set('api/showcase.json', JSON.stringify(showcase) + '\n');
  demand(Buffer.byteLength(files.get('world.json') ?? '') <= 8192, 'directory too large');
  files.set('llms.txt', '# ' + title + '\nSee world.json for data and tables. '
    + 'Read api/records.json for conditions and UTF-8 byte citations. Status is reported by the source.\n');
  const offline = Object.fromEntries(builtTables.map((t) => [t.catalog.id, t.offline]));
  const embed = showcase ? { ...showcase, worldMap: showcase.worldMap ? { ...showcase.worldMap, rows: [] } : null } : null;
  const payload = { ...meta, cards, stories, showcase: embed, ...(meta.showcase ? { showcaseUrl: meta.showcase } : {}) };
  const input = JSON.stringify(payload).replaceAll('<', '\\u003c');
  const html = readFileSync(new URL('./reader.html', import.meta.url), 'utf8')
    .replace('<!--DATA-->', () => input).replace('<!--FOLD-->', () => norm.toString());
  files.set('index.html', html);
  const revision = {
    tenant: p.tenant, audience: p.audience,
    records: Object.fromEntries(cards.map(c => [c.id, sha256(JSON.stringify(c))])),
    tables: Object.fromEntries(catalogs.map(t => [t.id, sha256(JSON.stringify(t))])),
    tours: Object.fromEntries(stories.map(t => [sha256(t.name), sha256(JSON.stringify(t))])),
  };
  demand(Object.keys(revision.tours).length === stories.length, 'duplicate tour');
  files.set('api/revision.json', JSON.stringify(revision) + '\n');
  const epoch = sealWorld(files);
  const standalone = html.replace(input, () => JSON.stringify({ ...meta, cards, stories, showcase, offline }).replaceAll('<', '\\u003c'));
  return { files, cards, index, epoch, standalone, revision, stories, showcase };
}

/** Release metadata added by a host adapter must be sealed alongside the views. */
export function sealWorld(files: Map<string, string> | Map<string, string | Buffer>): string {
  files.delete('epoch.json');
  files.delete('knowledge.lock.json');
  const hashes = Object.fromEntries([...files].map(([path, body]) => [path, sha256(body)]));
  const epoch = sha256(JSON.stringify(hashes));
  files.set('epoch.json', JSON.stringify({ epoch }) + '\n');
  files.set('knowledge.lock.json', JSON.stringify({ schema: 'knowledge.lock/1', epoch, hashes }) + '\n');
  return epoch;
}

/** Never truncate a condition to meet a budget. Omit the entire hit instead. */
export function worldBrief(index: CompiledIndex, question: string, bytes = 3600): string {
  let answer = '';
  for (const { entry } of searcher(index, norm).search(question, 6)) {
    const line = entry.id + ' · ' + entry.topic + ' — ' + entry.summary + ' [' + entry.home + ']\n';
    if (Buffer.byteLength(answer + line) <= bytes) answer += line;
  }
  return answer;
}

type Revision = ReturnType<typeof projectWorld>['revision'];

/** Identify stale tours without ever carrying a previous edition's text into the new one. */
export function worldChanges(before: Revision, current: ReturnType<typeof projectWorld>) {
  const { revision, stories } = current;
  demand(before.tenant === revision.tenant && before.audience === revision.audience, 'incompatible revisions');
  const changed = Object.keys(revision.records).filter((id) => before.records[id] !== revision.records[id]);
  const removed = Object.keys(before.records).filter((id) => !Object.hasOwn(revision.records, id));
  const tables = Object.keys(revision.tables).filter((id) => before.tables?.[id] !== revision.tables[id]);
  const removedTables = Object.keys(before.tables ?? {}).filter((id) => !Object.hasOwn(revision.tables, id));
  const retiredTours = Object.keys(before.tours ?? {}).filter((id) => !Object.hasOwn(revision.tours, id));
  const review = stories.filter((tour) => {
    const key = sha256(tour.name);
    return before.tours?.[key] !== revision.tours[key] || tour.scenes.some((scene) => changed.includes(scene.id));
  }).map((tour) => tour.name);
  return { changed, removed, tables, removedTables, retiredTours, review };
}
