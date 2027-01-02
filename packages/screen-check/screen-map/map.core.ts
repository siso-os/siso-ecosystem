// The map: one row for every screen a person can meet, and what the code says must be on one. A pop-up nobody put on the map
// is a pop-up nobody has ever looked at, so code and map are compared both ways, and a gap either way is an error.
import type { Parsed } from '../../contract/index.ts';
import { err, ok } from '../../contract/index.ts';
import { field, isRecord } from '../../contract/contract.api.ts';

/** Something the code can put in front of a person. `key` names it by file, kind and component, so a moved line changes nothing. */
export interface Surface { readonly key: string; readonly file: string; readonly line: number }
export interface Screen {
  readonly id: string;
  /** The address that shows it, after the origin: "/basket?state=empty". Every state needs an address of its own. */
  readonly path: string;
  /** Words a person reads there and nowhere before it: the screen has arrived when they are visible. */
  readonly expect: string;
  /** The surfaces met here, each on one screen only. */
  readonly shows: readonly string[];
}
export interface ScreenMap {
  readonly screens: readonly Screen[];
  /** Surfaces left off on purpose, each with its reason. */
  readonly leftOut: Readonly<Record<string, string>>;
}

const words = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** A reason is a sentence, not "n/a". */
const REASON = 12;

export function parseScreenMap(raw: unknown): Parsed<ScreenMap> {
  const rows = field(raw, 'screens'), out = field(raw, 'leftOut') ?? {};
  if (!Array.isArray(rows) || rows.length === 0) return err('a screen map needs "screens", and at least one');
  if (!isRecord(out)) return err('"leftOut" is an object of surface to reason');
  const screens: Screen[] = [], ids = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const id = words(field(row, 'id')), path = words(field(row, 'path')), expect = words(field(row, 'expect')), shows: unknown = field(row, 'shows') ?? [];
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return err(`screen ${i + 1}: "id" is lower-case words joined by dashes`);
    if (ids.has(id)) return err(`screen "${id}" is there twice`);
    if (!/^\/(?![/\\])/.test(path)) return err(`screen "${id}": "path" starts with one "/"`);
    if (expect === '') return err(`screen "${id}": "expect" is missing, so an empty page would pass`);
    if (!Array.isArray(shows) || !shows.every((s) => typeof s === 'string')) return err(`screen "${id}": "shows" is a list of surface keys`);
    ids.add(id);
    screens.push({ id, path, expect, shows });
  }
  const leftOut: Record<string, string> = {};
  for (const [key, why] of Object.entries(out)) {
    if (words(why).length < REASON) return err(`"${key}" is left out without a reason`);
    leftOut[key] = words(why);
  }
  return ok({ screens, leftOut });
}

/** Comments become spaces, so a pop-up named in one is not on a screen, and every line keeps its number. */
const code = (text: string): string =>
  text.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^\s*\/\/.*$|(?<=[\s;,)}{])\/\/ .*$/gm, (c) => c.replace(/[^\n]/g, ' '));

// `[role="dialog"]` with its bracket is a selector: it looks for a pop-up and shows none.
const KINDS: readonly (readonly [string, RegExp])[] = [
  ['popup', /<dialog\b|(?<!\[)\brole\s*[=:]\s*[{]?\s*["'`](?:alert)?dialog["'`]/g],
  ['notice', /(?<!\[)\brole\s*[=:]\s*[{]?\s*["'`](?:status|alert)["'`]/g],
  // The browser's own box, drawn by nobody and translated by nobody.
  ['native', /(?<![\w.$])(?:window\.)?(?:confirm|alert|prompt)\(/g],
];
/** The component a line stands in: the last one that opened at the left edge above it. HTML has none; the file is the name. */
const OWNER = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+([A-Za-z_$][\w$]*)/gm;

/**
 * Every pop-up, notice and browser box in the source, from text alone. It reads what is written in the markup: a role that is
 * worked out at run time is not seen, so pass those in as surfaces of your own.
 */
export function surfacesIn(files: ReadonlyMap<string, string>): Surface[] {
  const found: Surface[] = [], times = new Map<string, number>();
  for (const [file, raw] of files) {
    const text = code(raw), owners = [...text.matchAll(OWNER)].map((m) => ({ at: m.index, name: m[1] ?? '' }));
    const hits = KINDS.flatMap(([kind, rx]) => [...text.matchAll(rx)].map((m) => ({ kind, at: m.index }))).toSorted((a, b) => a.at - b.at);
    for (const { kind, at } of hits) {
      const owner = owners.findLast((o) => o.at <= at)?.name ?? '', base = `${kind}:${file}${owner === '' ? '' : `#${owner}`}`;
      const n = (times.get(base) ?? 0) + 1;
      times.set(base, n);
      found.push({ key: n === 1 ? base : `${base}~${n}`, file, line: text.slice(0, at).split('\n').length });
    }
  }
  return found;
}

export interface MapGap { readonly kind: 'not-on-the-map' | 'gone' | 'claimed-twice'; readonly key: string; readonly line: string }

/** Both ways: what the code shows and no screen claims, and what a screen claims and the code no longer shows. */
export function mapGaps(map: ScreenMap, surfaces: readonly Surface[]): MapGap[] {
  const there = new Set(surfaces.map((s) => s.key)), claimed = new Map<string, string[]>();
  const claim = (key: string, by: string): void => { claimed.set(key, [...(claimed.get(key) ?? []), by]); };
  for (const screen of map.screens) for (const key of screen.shows) claim(key, screen.id);
  for (const key of Object.keys(map.leftOut)) claim(key, 'leftOut');
  return [
    ...surfaces.filter((s) => !claimed.has(s.key)).map((s): MapGap =>
      ({ kind: 'not-on-the-map', key: s.key, line: `${s.file}:${s.line} is on no screen of the map` })),
    ...[...claimed].flatMap(([key, by]): MapGap[] => [
      ...(there.has(key) ? [] : [{ kind: 'gone' as const, key, line: `${by.join(', ')} claims it, and the code has it no more` }]),
      ...(by.length > 1 ? [{ kind: 'claimed-twice' as const, key, line: `claimed by ${by.join(' and ')}` }] : []),
    ]),
  ];
}
