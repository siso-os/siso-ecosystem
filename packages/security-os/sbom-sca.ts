// SPDX-License-Identifier: MIT
// What we install, from the lockfile alone: a CycloneDX 1.5 list of it, a gate on its licences, and a match against known holes.
// Nothing goes online. The list of holes is a file (OSV records, and CISA's KEV list), and one that cannot be read refuses.
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import type { CheckResult, Finding, Repo } from './source.ts';

export interface Component {
  readonly name: string;
  readonly version: string;
  /** SPDX, as the lockfile or the installed package says it. Null when neither does. */
  readonly license: string | null;
  readonly integrity: string | null;
  /** It reaches whoever uses the product, and not only whoever builds it. */
  readonly ships: boolean;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
/** `"MIT"`, `{ type: "MIT" }` and the old `[{ type: "MIT" }, …]`. */
function licenseOf(v: unknown): string | null {
  if (Array.isArray(v))
    return (
      v
        .map(licenseOf)
        .filter((one) => one !== null)
        .join(' OR ') || null
    );
  return isRecord(v) ? text(v['type']) : text(v);
}

function fromNpm(raw: string): Component[] {
  const lock = parseJson(raw),
    out: Component[] = [];
  if (!isRecord(lock)) throw new Error('it is no lockfile');
  if (isRecord(lock['packages'])) {
    for (const [key, v] of Object.entries(lock['packages'])) {
      const at = key.lastIndexOf('node_modules/');
      if (at < 0 || !isRecord(v) || v['link'] === true) continue; // the project itself, and its own workspaces
      const name = text(v['name']) ?? key.slice(at + 'node_modules/'.length),
        version = text(v['version']);
      if (version === null) throw new Error(`${name} has no version`);
      out.push({ name, version, license: licenseOf(v['license']), integrity: text(v['integrity']), ships: v['dev'] !== true });
    }
    return out;
  }
  const visit = (deps: unknown): void => {
    // lockfileVersion 1
    if (!isRecord(deps)) return;
    for (const [name, v] of Object.entries(deps)) {
      if (!isRecord(v)) continue;
      out.push({ name, version: text(v['version']) ?? '', license: null, integrity: text(v['integrity']), ships: v['dev'] !== true });
      visit(v['dependencies']);
    }
  };
  if (!isRecord(lock['dependencies'])) throw new Error('it names no packages');
  visit(lock['dependencies']);
  return out;
}

const unquoted = (s: string): string => s.trim().replace(/^(['"])(.*)\1$/, '$2');
/** `/name@1.0.0(peer@2)`, `@scope/name@1.0.0`, and the older `/name/1.0.0_peer`. */
function pnpmId(key: string): { readonly name: string; readonly version: string } | null {
  const id = unquoted(key).replace(/^\//, '').replace(/\(.*$/, ''),
    m = /^((?:@[^/@]+\/)?[^/@]+)[@/](\d[^_/]*)/.exec(id);
  return m ? { name: m[1] ?? '', version: m[2] ?? '' } : null;
}

/** Only the parts of pnpm's YAML that say what is installed: two spaces a level, one key a line. */
function fromPnpm(raw: string): Component[] {
  if (!/^lockfileVersion:/m.test(raw)) throw new Error('it is no pnpm lockfile');
  const packages = new Map<string, { integrity: string | null; dev: boolean | null }>(),
    needs = new Map<string, string[]>(),
    roots: string[] = [];
  let top = '',
    second = '',
    third = '',
    dep = '';
  const add = (from: string | null, name: string, version: string): void => {
    const to = version.startsWith('link:') ? null : pnpmId(/^\d/.test(version) ? `${name}@${version}` : version),
      id = to ? `${to.name}@${to.version}` : null;
    if (id === null) return;
    if (from === null) roots.push(id);
    else needs.set(from, [...(needs.get(from) ?? []), id]);
  };
  for (const line of raw.split('\n')) {
    const m = /^( *)((?:'[^']*'|"[^"]*"|[^\s:'"][^:]*?)):(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const depth = (m[1] ?? '').length / 2,
      key = unquoted(m[2] ?? ''),
      value = unquoted(m[3] ?? '');
    if (depth === 0) {
      top = key;
      second = '';
      third = '';
      continue;
    }
    if (depth === 1) {
      second = key;
      third = '';
    }
    if (depth === 2) third = key;
    if (top === 'packages' || top === 'snapshots') {
      const id = pnpmId(second),
        at = id ? `${id.name}@${id.version}` : '';
      if (at === '') continue;
      const one = packages.get(at) ?? { integrity: null, dev: null };
      packages.set(at, one);
      if (depth === 2 && key === 'resolution') one.integrity = /integrity:\s*([^,}\s]+)/.exec(value)?.[1] ?? null;
      if (depth === 2 && key === 'dev') one.dev = one.dev === false ? false : value === 'true';
      if (depth === 3 && /^(?:dependencies|optionalDependencies)$/.test(third)) add(at, key, value);
    } else if (top === 'importers') {
      if (depth === 3) dep = key;
      if (/^(?:dependencies|optionalDependencies)$/.test(third) && ((depth === 3 && value !== '') || (depth === 4 && key === 'version')))
        add(null, dep, value);
    } else if (/^(?:dependencies|optionalDependencies)$/.test(top)) {
      // one project, before version 9
      if (depth === 1 && value !== '') add(null, key, value);
      if (depth === 2 && key === 'version') add(null, second, value);
    }
  }
  const ships = new Set<string>(),
    todo = [...roots];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    if (!ships.has(id)) {
      ships.add(id);
      todo.push(...(needs.get(id) ?? []));
    }
  }
  return [...packages].map(([id, { integrity, dev }]) => {
    const at = id.lastIndexOf('@');
    return { name: id.slice(0, at), version: id.slice(at + 1), license: null, integrity, ships: dev === null ? ships.has(id) : !dev };
  });
}

/** Every package once, sorted. Throws on a lockfile that it cannot read: an empty list would look like a clean one. */
export function readLock(path: string, raw: string): readonly Component[] {
  const all = path.endsWith('pnpm-lock.yaml') ? fromPnpm(raw) : fromNpm(raw),
    once = new Map<string, Component>();
  for (const one of all) {
    const id = `${one.name}@${one.version}`,
      have = once.get(id);
    once.set(id, have ? { ...have, ships: have.ships || one.ships, license: have.license ?? one.license } : one);
  }
  return [...once.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([, one]) => one);
}

/** Do as you like, name the author. Everything else waits for a person. */
const PERMISSIVE: ReadonlySet<string> = new Set([
  '0BSD',
  'Apache-2.0',
  'Artistic-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD-3-Clause-Clear',
  'BSL-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'NCSA',
  'OFL-1.1',
  'PostgreSQL',
  'Python-2.0',
  'Unicode-3.0',
  'Unicode-DFS-2016',
  'Unlicense',
  'W3C',
  'WTFPL',
  'X11',
  'Zlib',
]);
const COPYLEFT = /^(?:AGPL|GPL|LGPL|MPL|EPL|EUPL|CDDL|OSL|CC-BY(?:-NC)?-SA)\b/i,
  SOURCE_ONLY = /^(?:SSPL|BUSL|FSL|Elastic|ELv2|PolyForm|CC-BY-NC|Commons-Clause|RSAL)/i;

const PERMISSIVE_WITH: ReadonlySet<string> = new Set([
  'LLVM-exception',
  'Bison-exception-2.2',
  'Classpath-exception-2.0',
  'GCC-exception-3.1',
  'Font-exception-2.0',
  'Autoconf-exception-3.0',
  'Libtool-exception',
]);

/** May this SPDX expression be used? With OR one good side is enough; with AND both have to be. Unreadable is no. */
export function permissive(expression: string): boolean {
  const words = expression
    .replaceAll(/([()])/g, ' $1 ')
    .trim()
    .split(/\s+/);
  let i = 0;
  const one = (): boolean => {
    if (words[i] === '(') {
      i++;
      const inside = either();
      if (words[i++] !== ')') throw new Error('a bracket is open');
      return inside;
    }
    const id = words[i++] ?? '';
    if (words[i]?.toUpperCase() === 'WITH') {
      const exc = words[i + 1] ?? '';
      i += 2;
      if (!PERMISSIVE_WITH.has(exc)) return false; // reject restrictive clauses like Commons-Clause
    }
    return PERMISSIVE.has(id.replace(/\+$/, ''));
  };
  const both = (): boolean => {
    let ok = one();
    while (words[i]?.toUpperCase() === 'AND') {
      i++;
      ok = one() && ok;
    }
    return ok;
  };
  function either(): boolean {
    let ok = both();
    while (words[i]?.toUpperCase() === 'OR') {
      i++;
      ok = both() || ok;
    }
    return ok;
  }
  try {
    return either() && i === words.length;
  } catch {
    return false;
  }
}

const purl = (c: Component): string => `pkg:npm/${c.name.replace(/^@/, '%40')}@${encodeURIComponent(c.version)}`;

/** CycloneDX 1.5. The same lockfile gives the same bytes: the serial number comes from the content, and no clock is read. */
export function toCycloneDx(
  components: readonly Component[],
  product: { readonly name: string; readonly version: string },
): Readonly<Record<string, unknown>> {
  const listed = components.map((c) => {
    const [scope, short] = c.name.startsWith('@') ? c.name.split('/') : [undefined, c.name],
      sri = /^sha(1|256|384|512)-([A-Za-z0-9+/=]+)/.exec(c.integrity ?? '');
    return {
      type: 'library',
      'bom-ref': purl(c),
      ...(scope === undefined ? {} : { group: scope }),
      name: short ?? c.name,
      version: c.version,
      scope: c.ships ? 'required' : 'excluded',
      ...(sri ? { hashes: [{ alg: `SHA-${sri[1] ?? ''}`, content: Buffer.from(sri[2] ?? '', 'base64').toString('hex') }] } : {}),
      ...(c.license === null
        ? {}
        : {
            licenses: [
              /\s/.test(c.license) ? { expression: c.license } : { license: PERMISSIVE.has(c.license) ? { id: c.license } : { name: c.license } },
            ],
          }),
      purl: purl(c),
    };
  });
  const h = sha256(JSON.stringify([product, listed]));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    serialNumber: `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`,
    metadata: {
      tools: { components: [{ type: 'application', name: 'siso-security-os' }] },
      component: { type: 'application', 'bom-ref': 'root', ...product },
    },
    components: listed,
  };
}

/** Below 0, 0 or above it, by semver's own order: 1.0.0-rc.1 comes before 1.0.0. */
export function compareVersions(a: string, b: string): number {
  const cut = (v: string): readonly [readonly string[], readonly string[]] => {
    const [main = '', pre] = v
      .replace(/^[v=]+/, '')
      .replace(/\+.*$/, '')
      .split(/-(.*)/);
    return [main.split('.'), pre === undefined ? [] : pre.split('.')];
  };
  const [am, ap] = cut(a),
    [bm, bp] = cut(b);
  for (let i = 0; i < Math.max(am.length, bm.length); i++) {
    const d = Number(am[i] ?? 0) - Number(bm[i] ?? 0);
    if (Number.isNaN(d)) return Number.NaN;
    if (d !== 0) return d;
  }
  if (ap.length === 0 || bp.length === 0) return bp.length - ap.length;
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i],
      y = bp[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x),
      ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    return nx !== ny ? (nx ? -1 : 1) : x < y ? -1 : 1;
  }
  return 0;
}

const LEVELS = ['low', 'moderate', 'high', 'critical'] as const;
export type Severity = (typeof LEVELS)[number];

/** CVSS 3.x base score, from its published formula (https://www.first.org/cvss/v3-1/specification-document, section 7.1). */
export function cvss3(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const v = new Map(
      vector
        .split('/')
        .slice(1)
        .map((one) => [one.split(':')[0] ?? '', one.split(':')[1] ?? '']),
    ),
    wide = v.get('S') === 'C';
  const pick = (key: string, of: Readonly<Record<string, number>>): number => of[v.get(key) ?? ''] ?? Number.NaN;
  const harm = { H: 0.56, L: 0.22, N: 0 },
    lost = 1 - (1 - pick('C', harm)) * (1 - pick('I', harm)) * (1 - pick('A', harm));
  const impact = wide ? 7.52 * (lost - 0.029) - 3.25 * (lost - 0.02) ** 15 : 6.42 * lost;
  const ease =
    8.22 *
    pick('AV', { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }) *
    pick('AC', { L: 0.77, H: 0.44 }) *
    pick('PR', wide ? { N: 0.85, L: 0.68, H: 0.5 } : { N: 0.85, L: 0.62, H: 0.27 }) *
    pick('UI', { N: 0.85, R: 0.62 });
  if (Number.isNaN(impact + ease)) return null;
  if (impact <= 0) return 0;
  const scaled = Math.round(Math.min((wide ? 1.08 : 1) * (impact + ease), 10) * 100_000); // their own rounding up, without floating dust
  return (scaled % 10_000 === 0 ? scaled : (Math.floor(scaled / 10_000) + 1) * 10_000) / 100_000;
}

export interface Advisory {
  readonly id: string;
  readonly aliases: readonly string[];
  /** Null when the record does not say, or in a way we cannot read. That counts as the worst. */
  readonly severity: Severity | null;
  readonly affected: readonly {
    readonly name: string;
    readonly versions: readonly string[];
    readonly ranges: readonly (readonly Readonly<Record<string, unknown>>[])[];
  }[];
}
export interface Feed {
  readonly advisories: readonly Advisory[];
  readonly exploited: ReadonlySet<string>;
}

const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const textsOf = (v: unknown): readonly string[] => listOf(v).filter((one) => typeof one === 'string');

function severityOf(record: Readonly<Record<string, unknown>>, id: string): Severity | null {
  if (id.startsWith('MAL-')) return 'critical'; // the package itself is the attack
  const own = isRecord(record['database_specific'])
    ? text(record['database_specific']['severity'])?.toLowerCase().replace('medium', 'moderate')
    : undefined;
  const named = LEVELS.find((one) => one === own);
  if (named) return named;
  const scores = listOf(record['severity'])
    .filter(isRecord)
    .map((s) => cvss3(text(s['score']) ?? ''))
    .filter((s) => s !== null);
  if (scores.length === 0) return null;
  const top = Math.max(...scores);
  return top >= 9 ? 'critical' : top >= 7 ? 'high' : top >= 4 ? 'moderate' : 'low';
}

/** OSV records: a list, `{ vulns: […] }`, or one a line. A CISA KEV file may stand beside them, or its list under `kev`. */
export function readFeed(...raws: readonly string[]): Feed {
  const advisories: Advisory[] = [],
    exploited = new Set<string>();
  let known = 0;
  for (const raw of raws) {
    let doc: unknown;
    try {
      doc = parseJson(raw);
    } catch {
      doc = raw
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => parseJson(l));
    }
    const kev = isRecord(doc)
      ? [...listOf(doc['vulnerabilities']), ...listOf(isRecord(doc['kev']) ? doc['kev']['vulnerabilities'] : doc['kev'])]
      : [];
    for (const one of kev) {
      const id = isRecord(one) ? text(one['cveID']) : text(one);
      if (id !== null) exploited.add(id);
    }
    const records = isRecord(doc) ? (Array.isArray(doc['vulns']) ? doc['vulns'] : text(doc['id']) === null ? null : [doc]) : listOf(doc);
    if (records === null && kev.length === 0) throw new Error('it holds neither OSV records nor a KEV list');
    known += kev.length + (records?.length ?? 0);
    for (const record of records ?? []) {
      const id = isRecord(record) ? text(record['id']) : null;
      if (!isRecord(record) || id === null) throw new Error('a record has no id');
      if (text(record['withdrawn']) !== null) continue;
      const affected = listOf(record['affected'])
        .filter(isRecord)
        .flatMap((a) => {
          const p = a['package'],
            name = isRecord(p) && p['ecosystem'] === 'npm' ? text(p['name']) : null;
          return name === null
            ? []
            : [
                {
                  name,
                  versions: textsOf(a['versions']),
                  ranges: listOf(a['ranges'])
                    .filter(isRecord)
                    .filter((r) => r['type'] !== 'GIT')
                    .map((r) => listOf(r['events']).filter(isRecord)),
                },
              ];
        });
      if (affected.length) advisories.push({ id, aliases: textsOf(record['aliases']), severity: severityOf(record, id), affected });
    }
  }
  if (known === 0) throw new Error('it is empty');
  return { advisories, exploited };
}

/** Is this version inside? OSV's own rule: the last event at or below it decides. A version that cannot be read is inside. */
function hit(version: string, a: Advisory['affected'][number]): boolean {
  if (a.versions.includes(version)) return true;
  return a.ranges.some((events) => {
    const at = events
      .flatMap((e) =>
        (['introduced', 'fixed', 'last_affected'] as const).flatMap((kind) => {
          const v = text(e[kind]);
          return v === null ? [] : [{ kind, v }];
        }),
      )
      .toSorted((x, y) => compareVersions(x.v, y.v) || (x.kind === 'introduced' ? -1 : 1));
    let inside = false;
    for (const { kind, v } of at) {
      const d = v === '0' ? 1 : compareVersions(version, v);
      if (Number.isNaN(d)) return true;
      if (kind === 'introduced' && d >= 0) inside = true;
      if ((kind === 'fixed' && d >= 0) || (kind === 'last_affected' && d > 0)) inside = false;
    }
    return inside;
  });
}

export interface Hole {
  readonly component: Component;
  readonly id: string;
  readonly severity: Severity | null;
  readonly exploited: boolean;
  readonly fixed: string | null;
}

export function matchFeed(components: readonly Component[], feed: Feed): readonly Hole[] {
  const byName = new Map<string, Component[]>();
  for (const c of components) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  return feed.advisories.flatMap((adv) =>
    adv.affected.flatMap((a) =>
      (byName.get(a.name) ?? [])
        .filter((c) => hit(c.version, a))
        .map((component) => ({
          component,
          id: adv.id,
          severity: adv.severity,
          exploited: [adv.id, ...adv.aliases].some((id) => feed.exploited.has(id)),
          fixed:
            a.ranges
              .flat()
              .flatMap((e) => text(e['fixed']) ?? [])
              .filter((v) => compareVersions(v, component.version) > 0)
              .toSorted(compareVersions)[0] ?? null,
        })),
    ),
  );
}

export interface SupplyOptions {
  /** The text of each advisory file, or the reason why it cannot be read. Left out, known holes are not looked for, and the scorecard says so. */
  readonly feeds?: readonly { readonly path: string; readonly raw: string | null }[];
  /** The least that stops the build. What is being exploited, and what has no known severity, always does. */
  readonly failAt?: Severity;
  /** The licence that an installed package gives itself, for lockfiles that do not say. */
  readonly licenseAt?: (lock: string, name: string, version: string) => string | null;
}

export const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/;

export function checkSupplyChain(all: Repo, options: SupplyOptions = {}): CheckResult {
  const findings: Finding[] = [],
    locks = all.files.filter((f) => LOCKFILE.test(f) && !/(?:^|\/)(?:fixtures?|node_modules)\//.test(f));
  let seen = 0,
    feed: Feed | null = null;
  const add = (rule: string, file: string, at: string | null, message: string, fix: string): void => {
    const raw = at === null ? '' : all.text(file),
      exact = at === null ? -1 : raw.indexOf(`node_modules/${at}"`),
      from = exact < 0 && at !== null ? raw.indexOf(at) : exact;
    findings.push({ rule, file, line: from < 0 ? 1 : raw.slice(0, from).split('\n').length, message, fix });
  };
  if (options.feeds && locks.length > 0) {
    try {
      feed = readFeed(
        ...options.feeds.map((f) => {
          if (f.raw === null) throw new Error(`${f.path} cannot be opened`);
          return f.raw;
        }),
      );
    } catch (error) {
      add(
        'advisory-feed-unreadable',
        options.feeds[0]?.path ?? 'advisories',
        null,
        `the list of known holes is of no use: ${error instanceof Error ? error.message : 'it cannot be read'}`,
        'Fetch it again. Without it nothing is known about what you install.',
      );
    }
  }
  for (const lock of locks) {
    let components: readonly Component[];
    try {
      components = readLock(lock, all.text(lock));
    } catch (error) {
      add(
        'lockfile-unreadable',
        lock,
        null,
        `it cannot be read: ${error instanceof Error ? error.message : 'unknown'}`,
        'Write it again with your package manager.',
      );
      seen++;
      continue;
    }
    seen += components.length;
    const known = components.map((c) => ({ ...c, license: c.license ?? options.licenseAt?.(lock, c.name, c.version) ?? null })),
      unsaid: string[] = [];
    for (const c of known.filter((one) => one.ships)) {
      if (c.license === null) {
        unsaid.push(`${c.name}@${c.version}`);
        continue;
      }
      if (permissive(c.license)) continue;
      const kind = COPYLEFT.test(c.license)
        ? 'asks for source code to be given out'
        : SOURCE_ONLY.test(c.license)
          ? 'forbids some uses'
          : 'is not on the list of licences we accept';
      add(
        'license-refused',
        lock,
        c.name,
        `${c.name}@${c.version} ships to clients under ${c.license}, which ${kind}`,
        'Take a package with a permissive licence, or keep this one out of what ships.',
      );
    }
    if (unsaid.length) {
      add(
        'license-unknown',
        lock,
        null,
        `${unsaid.length} shipped package(s) have no known licence` +
          ` (${unsaid.slice(0, 3).join(', ')}${unsaid.length > 3 ? ', …' : ''}), and no licence means no permission`,
        'Install first (`npm ci`, `pnpm install`), so that each package can say it.',
      );
    }
    const least = LEVELS.indexOf(options.failAt ?? 'high');
    for (const h of feed ? matchFeed(known, feed) : []) {
      if (!h.exploited && h.severity !== null && LEVELS.indexOf(h.severity) < least) continue;
      add(
        h.exploited ? 'known-exploited' : 'known-vulnerable',
        lock,
        h.component.name,
        `${h.component.name}@${h.component.version} has ${h.id}` +
          ` (${h.exploited ? 'attackers use it now' : (h.severity ?? 'severity unknown, so the worst is assumed')})`,
        h.fixed === null ? 'No version mends it yet: take it out, or replace it.' : `Go to ${h.fixed} or later.`,
      );
    }
  }
  return { check: 'sbom-sca', seen, findings };
}
