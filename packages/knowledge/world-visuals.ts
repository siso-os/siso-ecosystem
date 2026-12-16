// SPDX-License-Identifier: MIT
// Optional client-agnostic visual, structured spec and interactive-proof projections for Knowledge Worlds.
export type WorldAudience = 'public' | 'client-showcase' | 'internal';
export type WorldRing = WorldAudience | 'local-sealed' | 'excluded-machine';
export type WorldStatus = 'reported' | 'testing' | 'research' | 'planned' | 'decision' | 'disputed';

export interface WorldBeats {
  readonly pain: string;
  readonly built: string;
  readonly outcome: string;
}
export interface WorldMedia {
  readonly kind: 'plate' | 'capture' | 'diagram' | 'card' | 'video';
  readonly src: string;
  readonly alt: string;
  readonly title?: string;
  readonly caption?: string;
  readonly env?: 'synthetic-dev' | 'diagram' | 'illustration';
  readonly capturedAt?: string;
  readonly sha256?: string;
}
export interface WorldQuote {
  readonly words: string;
  readonly speaker: string;
}
export interface WorldMetric {
  readonly label: string;
  readonly tone?: 'live' | 'testing' | 'research' | 'warn' | 'neutral';
}
export interface WorldReplacedSoftware {
  readonly software: string;
  readonly price?: string;
  readonly caveat?: string;
  readonly verified?: boolean;
}
export interface WorldProofLink {
  readonly label: string;
  readonly ref: string;
}
export interface WorldNextStep {
  readonly step: string;
  readonly owner?: string;
  readonly blocker?: string;
}
export interface WorldSpatialLayer {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly area: string;
  readonly badge?: string;
  readonly tone?: string;
  readonly highlights: readonly string[];
  readonly diagram?: string;
  readonly plate?: string;
}
export interface WorldWalkthroughStep {
  readonly step: string;
  readonly shortLabel: string;
  readonly title: string;
  readonly badge?: string;
  readonly tone?: 'live' | 'testing' | 'research' | 'warn';
  readonly bullets: readonly string[];
  readonly limit?: string;
  readonly media: WorldMedia;
  readonly relatedMedia?: readonly WorldMedia[];
  readonly actionLabel?: string;
  readonly filterArea?: string;
  readonly filterStatus?: WorldStatus;
}
export interface WorldSiteRow {
  readonly name: string;
  readonly status: 'proven' | 'testing' | 'wired' | 'planned';
  readonly result: string;
  readonly note?: string;
}
export interface WorldTierConfig {
  readonly status: WorldStatus;
  readonly title: string;
  readonly subtitle?: string;
  readonly defaultCollapsed?: boolean;
}
export interface WorldReplayStep {
  readonly time: string;
  readonly lane: string;
  readonly title: string;
  readonly detail: string;
  readonly status: string;
  readonly metric?: string;
  readonly media?: string;
}
export interface WorldChaosTest {
  readonly id: string;
  readonly label: string;
  readonly attack: string;
  readonly wall: string;
  readonly result: string;
  readonly proofRef: string;
  readonly tone: 'blocked' | 'isolated' | 'caught';
}
export interface WorldMapMarker {
  readonly code: string;
  readonly name: string;
  readonly count: number;
  readonly x: number;
  readonly y: number;
  readonly availCount?: number;
}
export interface WorldTableKpi {
  readonly label: string;
  readonly value: string;
  readonly tone?: 'live' | 'testing' | 'research' | 'warn' | 'neutral';
}
export type WorldTableCell = string | number | boolean | readonly string[];
export interface WorldTableColumn {
  readonly key: string;
  readonly label: string;
  readonly kind?: 'text' | 'number' | 'badge' | 'tags' | 'link' | 'detail';
  readonly sortable?: boolean;
  readonly filterable?: boolean;
}
export type WorldTableRecord = Readonly<Record<string, WorldTableCell>>;
export interface WorldTimelineEvent {
  readonly year: string;
  readonly name: string;
  readonly event: string;
  readonly note?: string;
}
export interface WorldProofReceipt {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly metric: string;
  readonly status: 'verified' | 'passing' | 'live' | 'recorded';
  readonly verifiedAt?: string;
  readonly summary: string;
  readonly details?: readonly string[];
  readonly sourceRef: string;
  readonly note?: string;
}
export interface WorldThesisCard {
  readonly id: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly stat: string;
  readonly summary: string;
  readonly bullets: readonly string[];
  readonly sourceRef?: string;
}
export interface WorldProofLedger {
  readonly title: string;
  readonly subtitle: string;
  readonly kpis: readonly WorldTableKpi[];
  readonly thesis?: readonly WorldThesisCard[];
  readonly receipts: readonly WorldProofReceipt[];
}
export interface WorldMapData {
  readonly title: string;
  readonly subtitle: string;
  readonly viewBox: readonly [number, number, number, number];
  readonly rows: readonly (readonly [number, readonly (readonly [number, number])[]])[];
  readonly markers: readonly WorldMapMarker[];
  readonly tableId?: string;
  readonly focusLabel?: string;
  readonly focusTerms?: readonly string[];
}
export interface WorldDiagram {
  readonly id: string;
  readonly src: string;
  readonly title: string;
  readonly subtitle: string;
  readonly alt: string;
}
export interface WorldHighlight {
  readonly value: string;
  readonly label: string;
  readonly tone?: string;
  readonly filterStatus?: string;
}
export interface WorldFilm {
  readonly label: string;
  readonly duration: string;
  readonly src: string;
  readonly poster?: string;
}
export interface WorldExtras {
  readonly tenant: string;
  readonly ring: WorldRing;
  readonly spatialLayers?: readonly WorldSpatialLayer[];
  readonly walkthrough?: readonly WorldWalkthroughStep[];
  readonly siteMatrix?: readonly WorldSiteRow[];
  readonly tierConfig?: readonly WorldTierConfig[];
  readonly plates?: readonly WorldMedia[];
  readonly captures?: readonly WorldMedia[];
  readonly diagrams?: readonly WorldDiagram[];
  readonly replay?: {
    readonly title: string;
    readonly subtitle: string;
    readonly badge: string;
    readonly steps: readonly WorldReplayStep[];
  };
  readonly chaos?: {
    readonly title: string;
    readonly subtitle: string;
    readonly badge: string;
    readonly tests: readonly WorldChaosTest[];
  };
  readonly worldMap?: WorldMapData;
  readonly highlights?: readonly WorldHighlight[];
  readonly films?: readonly WorldFilm[];
  readonly proofLedger?: WorldProofLedger;
}

export interface VisualChecks {
  readonly asOf: string;
  readonly clean: (text: string) => string;
  readonly demand: (cond: boolean, reason: string) => asserts cond;
  readonly date: (day: string) => number;
  readonly visible: (src: { readonly tenant: string; readonly ring: WorldRing }) => boolean;
}

const DAY = 86_400_000;
const MEDIA_SRC = /^(?:(?:media|img)\/[\w.-]+(?:\/[\w.-]+)*|World-\d+s)\.(?:webp|svg|png|jpg|jpeg|mp4|webm)$/;
const HASH64 = /^[a-f0-9]{64}$/;
const KINDS = new Set(['plate', 'capture', 'diagram', 'card', 'video']);
const TONES = new Set(['blocked', 'isolated', 'caught']);
const METRIC_TONES = new Set(['live', 'testing', 'research', 'warn', 'neutral']);
const SITE_STATUSES = new Set(['proven', 'testing', 'wired', 'planned']);
const STATUSES = new Set(['reported', 'testing', 'research', 'planned', 'decision', 'disputed']);
const COL_KINDS = new Set(['text', 'number', 'badge', 'tags', 'link', 'detail']);
const PROOF_STATUSES = new Set(['verified', 'passing', 'live', 'recorded']);
const COL_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function cleanTableKpis(kpis: readonly WorldTableKpi[] | undefined, ck: VisualChecks) {
  return (kpis ?? []).slice(0, 8).map((k) => {
    if (k.tone !== undefined) ck.demand(METRIC_TONES.has(k.tone), 'invalid kpi tone');
    return { label: ck.clean(k.label), value: ck.clean(k.value), tone: k.tone };
  });
}

export function cleanTableColumns(columns: readonly WorldTableColumn[], ck: VisualChecks) {
  ck.demand(columns.length > 0 && columns.length <= 40, 'invalid table columns');
  const seen = new Set<string>();
  return columns.map((col) => {
    ck.demand(COL_KEY.test(col.key) && !seen.has(col.key), 'invalid table column');
    seen.add(col.key);
    if (col.kind !== undefined) ck.demand(COL_KINDS.has(col.kind), 'invalid column kind');
    return {
      key: col.key,
      label: ck.clean(col.label),
      kind: col.kind,
      sortable: col.sortable,
      filterable: col.filterable,
    };
  });
}

export function cleanTableRecord(record: WorldTableRecord, ck: VisualChecks): Record<string, WorldTableCell> {
  const out: Record<string, WorldTableCell> = {};
  for (const [key, val] of Object.entries(record)) {
    ck.demand(COL_KEY.test(key), 'invalid table column');
    if (typeof val === 'string') {
      out[key] = val.trim().length === 0 ? '' : ck.clean(val);
    } else if (typeof val === 'number') {
      ck.demand(Number.isFinite(val), 'invalid table value');
      out[key] = val;
    } else if (typeof val === 'boolean') {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) => ck.clean(item));
    } else {
      ck.demand(false, 'invalid table value');
    }
  }
  return out;
}

export function cleanTimeline(events: readonly WorldTimelineEvent[] | undefined, ck: VisualChecks) {
  return (events ?? []).map((ev) => ({
    year: ck.clean(ev.year),
    name: ck.clean(ev.name),
    event: ck.clean(ev.event),
    note: ev.note === undefined ? undefined : ck.clean(ev.note),
  }));
}

export function projectProofLedger(ledger: WorldProofLedger | undefined, ck: VisualChecks) {
  if (ledger === undefined) return null;
  const kpis = cleanTableKpis(ledger.kpis, ck);
  const thesis = (ledger.thesis ?? []).slice(0, 12).map((card) => ({
    id: ck.clean(card.id),
    eyebrow: ck.clean(card.eyebrow),
    title: ck.clean(card.title),
    stat: ck.clean(card.stat),
    summary: ck.clean(card.summary),
    bullets: card.bullets.slice(0, 8).map((b) => ck.clean(b)),
    sourceRef: card.sourceRef === undefined ? undefined : ck.clean(card.sourceRef),
  }));
  const receipts = ledger.receipts.slice(0, 40).map((r) => {
    ck.demand(PROOF_STATUSES.has(r.status), 'invalid proof status');
    return {
      id: ck.clean(r.id),
      title: ck.clean(r.title),
      category: ck.clean(r.category),
      metric: ck.clean(r.metric),
      status: r.status,
      verifiedAt: r.verifiedAt === undefined ? undefined : ck.clean(r.verifiedAt),
      summary: ck.clean(r.summary),
      details: (r.details ?? []).slice(0, 10).map((d) => ck.clean(d)),
      sourceRef: ck.clean(r.sourceRef),
      note: r.note === undefined ? undefined : ck.clean(r.note),
    };
  });
  return {
    title: ck.clean(ledger.title),
    subtitle: ck.clean(ledger.subtitle),
    kpis,
    thesis,
    receipts,
  };
}

export function safeMedia(src: string, ck: VisualChecks): string {
  ck.demand(MEDIA_SRC.test(src) && !src.split('/').some((s) => s.startsWith('.')), 'invalid media path');
  return ck.clean(src);
}

export function checkMedia(item: WorldMedia, ck: VisualChecks) {
  ck.demand(KINDS.has(item.kind), 'invalid media kind');
  const src = safeMedia(item.src, ck);
  const alt = ck.clean(item.alt);
  const title = item.title === undefined ? undefined : ck.clean(item.title);
  const caption = item.caption === undefined ? undefined : ck.clean(item.caption);
  if (item.kind === 'capture') {
    ck.demand(item.env === 'synthetic-dev' && item.capturedAt !== undefined, 'ineligible capture');
    const age = ck.date(ck.asOf) - ck.date(item.capturedAt);
    ck.demand(age >= 0 && age <= 30 * DAY, 'ineligible capture');
    if (item.sha256 !== undefined) ck.demand(HASH64.test(item.sha256), 'ineligible capture');
  }
  return { kind: item.kind, src, alt, title, caption, env: item.env, capturedAt: item.capturedAt, sha256: item.sha256 };
}

export function projectCardVisuals(
  row: {
    readonly number?: string;
    readonly department?: string;
    readonly beats?: WorldBeats;
    readonly media?: readonly WorldMedia[];
    readonly replaces?: readonly string[];
    readonly quote?: WorldQuote;
    readonly metrics?: readonly WorldMetric[];
    readonly bullets?: readonly string[];
    readonly specs?: readonly string[];
    readonly replacesDetail?: readonly WorldReplacedSoftware[];
    readonly proofs?: readonly WorldProofLink[];
    readonly nextSteps?: readonly WorldNextStep[];
  },
  ck: VisualChecks,
) {
  const number = row.number === undefined ? undefined : ck.clean(row.number);
  const department = row.department === undefined ? undefined : ck.clean(row.department);
  const beats = row.beats === undefined
    ? undefined
    : { pain: ck.clean(row.beats.pain), built: ck.clean(row.beats.built), outcome: ck.clean(row.beats.outcome) };
  const media = (row.media ?? []).map((m) => checkMedia(m, ck));
  const replaces = (row.replaces ?? []).map((r) => ck.clean(r));
  const quote = row.quote === undefined ? undefined : { words: ck.clean(row.quote.words), speaker: ck.clean(row.quote.speaker) };
  const metrics = (row.metrics ?? []).slice(0, 4).map((m) => {
    if (m.tone !== undefined) ck.demand(METRIC_TONES.has(m.tone), 'invalid metric tone');
    return { label: ck.clean(m.label), tone: m.tone };
  });
  const bullets = (row.bullets ?? []).slice(0, 8).map((b) => ck.clean(b));
  const specs = (row.specs ?? []).slice(0, 10).map((s) => ck.clean(s));
  const replacesDetail = (row.replacesDetail ?? []).slice(0, 10).map((r) => ({
    software: ck.clean(r.software),
    price: r.price === undefined ? undefined : ck.clean(r.price),
    caveat: r.caveat === undefined ? undefined : ck.clean(r.caveat),
    verified: r.verified,
  }));
  const proofs = (row.proofs ?? []).slice(0, 10).map((p) => ({ label: ck.clean(p.label), ref: ck.clean(p.ref) }));
  const nextSteps = (row.nextSteps ?? []).slice(0, 6).map((n) => ({
    step: ck.clean(n.step),
    owner: n.owner === undefined ? undefined : ck.clean(n.owner),
    blocker: n.blocker === undefined ? undefined : ck.clean(n.blocker),
  }));
  return {
    ...(number === undefined ? {} : { number }),
    ...(department === undefined ? {} : { department }),
    ...(beats === undefined ? {} : { beats }),
    ...(media.length === 0 ? {} : { media }),
    ...(replaces.length === 0 ? {} : { replaces }),
    ...(quote === undefined ? {} : { quote }),
    ...(metrics.length === 0 ? {} : { metrics }),
    ...(bullets.length === 0 ? {} : { bullets }),
    ...(specs.length === 0 ? {} : { specs }),
    ...(replacesDetail.length === 0 ? {} : { replacesDetail }),
    ...(proofs.length === 0 ? {} : { proofs }),
    ...(nextSteps.length === 0 ? {} : { nextSteps }),
  };
}

export function projectShowcase(extras: WorldExtras | undefined, ck: VisualChecks) {
  if (extras === undefined || !ck.visible(extras)) return null;
  const spatialLayers = (extras.spatialLayers ?? []).map((l) => ({
    id: ck.clean(l.id),
    label: ck.clean(l.label),
    subtitle: ck.clean(l.subtitle),
    area: ck.clean(l.area),
    badge: l.badge === undefined ? undefined : ck.clean(l.badge),
    tone: l.tone === undefined ? undefined : ck.clean(l.tone),
    highlights: l.highlights.map((h) => ck.clean(h)),
    diagram: l.diagram === undefined ? undefined : safeMedia(l.diagram, ck),
    plate: l.plate === undefined ? undefined : safeMedia(l.plate, ck),
  }));
  const walkthrough = (extras.walkthrough ?? []).map((w) => {
    if (w.tone !== undefined) ck.demand(METRIC_TONES.has(w.tone), 'invalid walkthrough tone');
    if (w.filterStatus !== undefined) ck.demand(STATUSES.has(w.filterStatus), 'invalid walkthrough status');
    return {
      step: ck.clean(w.step),
      shortLabel: ck.clean(w.shortLabel),
      title: ck.clean(w.title),
      badge: w.badge === undefined ? undefined : ck.clean(w.badge),
      tone: w.tone,
      bullets: w.bullets.map((b) => ck.clean(b)),
      limit: w.limit === undefined ? undefined : ck.clean(w.limit),
      media: checkMedia(w.media, ck),
      relatedMedia: (w.relatedMedia ?? []).map((m) => checkMedia(m, ck)),
      actionLabel: w.actionLabel === undefined ? undefined : ck.clean(w.actionLabel),
      filterArea: w.filterArea === undefined ? undefined : ck.clean(w.filterArea),
      filterStatus: w.filterStatus,
    };
  });
  const siteMatrix = (extras.siteMatrix ?? []).map((s) => {
    ck.demand(SITE_STATUSES.has(s.status), 'invalid site status');
    return {
      name: ck.clean(s.name),
      status: s.status,
      result: ck.clean(s.result),
      note: s.note === undefined ? undefined : ck.clean(s.note),
    };
  });
  const tierConfig = (extras.tierConfig ?? []).map((t) => {
    ck.demand(STATUSES.has(t.status), 'invalid tier status');
    return {
      status: t.status,
      title: ck.clean(t.title),
      subtitle: t.subtitle === undefined ? undefined : ck.clean(t.subtitle),
      defaultCollapsed: Boolean(t.defaultCollapsed),
    };
  });
  const plates = (extras.plates ?? []).map((m) => checkMedia(m, ck));
  const captures = (extras.captures ?? []).map((m) => checkMedia(m, ck));
  const diagrams = (extras.diagrams ?? []).map((d) => ({
    id: ck.clean(d.id), src: safeMedia(d.src, ck), title: ck.clean(d.title),
    subtitle: ck.clean(d.subtitle), alt: ck.clean(d.alt),
  }));
  const replay = extras.replay === undefined ? null : {
    title: ck.clean(extras.replay.title),
    subtitle: ck.clean(extras.replay.subtitle),
    badge: ck.clean(extras.replay.badge),
    steps: extras.replay.steps.map((s) => ({
      time: ck.clean(s.time), lane: ck.clean(s.lane), title: ck.clean(s.title),
      detail: ck.clean(s.detail), status: ck.clean(s.status),
      metric: s.metric === undefined ? undefined : ck.clean(s.metric),
      media: s.media === undefined ? undefined : safeMedia(s.media, ck),
    })),
  };
  const chaos = extras.chaos === undefined ? null : {
    title: ck.clean(extras.chaos.title),
    subtitle: ck.clean(extras.chaos.subtitle),
    badge: ck.clean(extras.chaos.badge),
    tests: extras.chaos.tests.map((t) => {
      ck.demand(TONES.has(t.tone), 'invalid chaos tone');
      return {
        id: ck.clean(t.id), label: ck.clean(t.label), attack: ck.clean(t.attack),
        wall: ck.clean(t.wall), result: ck.clean(t.result),
        proofRef: ck.clean(t.proofRef), tone: t.tone,
      };
    }),
  };
  const worldMap = extras.worldMap === undefined ? null : {
    title: ck.clean(extras.worldMap.title),
    subtitle: ck.clean(extras.worldMap.subtitle),
    viewBox: extras.worldMap.viewBox,
    rows: extras.worldMap.rows,
    tableId: extras.worldMap.tableId === undefined ? undefined : ck.clean(extras.worldMap.tableId),
    focusLabel: extras.worldMap.focusLabel === undefined ? undefined : ck.clean(extras.worldMap.focusLabel),
    focusTerms: (extras.worldMap.focusTerms ?? []).map((t) => ck.clean(t)),
    markers: extras.worldMap.markers.map((m) => ({
      code: ck.clean(m.code), name: ck.clean(m.name), count: m.count, x: m.x, y: m.y,
      availCount: m.availCount === undefined ? undefined : m.availCount,
    })),
  };
  const highlights = (extras.highlights ?? []).map((h) => ({
    value: ck.clean(h.value), label: ck.clean(h.label),
    tone: h.tone === undefined ? undefined : ck.clean(h.tone),
    filterStatus: h.filterStatus === undefined ? undefined : ck.clean(h.filterStatus),
  }));
  const films = (extras.films ?? []).map((f) => ({
    label: ck.clean(f.label), duration: ck.clean(f.duration),
    src: safeMedia(f.src, ck),
    poster: f.poster === undefined ? undefined : safeMedia(f.poster, ck),
  }));
  const proofLedger = projectProofLedger(extras.proofLedger, ck);
  return {
    spatialLayers, walkthrough, siteMatrix, tierConfig,
    plates, captures, diagrams, replay, chaos, worldMap, highlights, films, proofLedger,
  };
}
