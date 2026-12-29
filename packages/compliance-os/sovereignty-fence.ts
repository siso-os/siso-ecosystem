// The sovereignty fence: data marked sovereign, pii, payroll or staff stays where its residency profile allows.
// It reads two things, declared data flows and source text, and refuses whatever it cannot place.
import { finder, oneOf, optionalStrings, readConfig, rows } from './finding.ts';
import type { Finding, SourceFile } from './finding.ts';
import { callsOf, mentions, readSource } from './source.ts';
import type { Source } from './source.ts';

export type DataTag = 'sovereign' | 'pii' | 'payroll' | 'staff';
export type ProfileId = 'gdpr' | 'pdpl' | 'national';

export interface ResidencyProfile {
  /** Data with one of these tags goes to local hosts only. */
  readonly localOnly: readonly DataTag[];
  /** Grounds on which other personal data may reach a declared processor outside the home regions. */
  readonly transferBases: readonly string[];
}

/** Starting points, not legal advice. `national` is strict localisation: nothing tagged leaves a local host. */
export const PROFILES: Readonly<Record<ProfileId, ResidencyProfile>> = {
  gdpr: { localOnly: ['sovereign', 'payroll', 'staff'], transferBases: ['adequacy', 'standard-clauses', 'binding-rules'] },
  pdpl: { localOnly: ['sovereign', 'payroll', 'staff'], transferBases: ['transfer-assessment', 'regulator-approval'] },
  national: { localOnly: ['sovereign', 'pii', 'payroll', 'staff'], transferBases: [] },
};

export interface Resource {
  readonly name: string;
  readonly kind: 'table' | 'endpoint';
  readonly tags: readonly DataTag[];
}
export interface Destination {
  readonly host: string;
  readonly kind: 'processor' | 'analytics';
  readonly region: string;
  readonly transferBasis: string;
}
export interface Flow {
  readonly from: string;
  readonly to: string;
}
export interface SovereigntyPolicy {
  readonly profile: ProfileId;
  readonly homeRegions: readonly string[];
  /** Hosts in your own walls: exact names, or `*.suffix`. Loopback is always local; a private address is not, until listed. */
  readonly localHosts: readonly string[];
  readonly resources: readonly Resource[];
  readonly destinations: readonly Destination[];
  readonly flows: readonly Flow[];
}

const HOST = /^(?:\*\.)?[a-z0-9[\]:._-]+$/,
  NAME = /^\S.{0,199}$/,
  REGION = /^[a-z0-9-]{2,40}$/;
const TAG = /^(?:sovereign|pii|payroll|staff)$/;
/** Vendor calls that send their arguments to a third party with no URL in sight. */
const VENDOR_CALLS = [
  'gtag',
  'fbq',
  'posthog.capture',
  'mixpanel.track',
  'analytics.track',
  'analytics.identify',
  'amplitude.track',
  'Sentry.captureException',
  'Sentry.captureMessage',
];
const SENDS = new RegExp(
  [
    String.raw`(?<![\w$])(?:fetch|sendBeacon`,
    String.raw`|(?:axios|got|ky)(?:\s*\.\s*(?:get|post|put|patch|delete|request))?`,
    String.raw`|https?\s*\.\s*(?:get|request)|new\s+(?:WebSocket|EventSource))\s*\(\s*`,
  ].join(''),
  'g',
);
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>\\)]*/gi;

const isTag = (v: string): v is DataTag => TAG.test(v);

export function parseSovereigntyPolicy(raw: unknown): { readonly value: SovereigntyPolicy; readonly findings: readonly Finding[] } {
  const read = readConfig(
    raw,
    'sovereignty/config',
    ['profile', 'homeRegions', 'localHosts', 'resources', 'destinations', 'flows'],
    (s, o): SovereigntyPolicy => ({
      profile: oneOf(s, o, 'profile', '', ['gdpr', 'pdpl', 'national']),
      homeRegions: s.strs(o, 'homeRegions', '', REGION, 100),
      localHosts: optionalStrings(s, o, 'localHosts', '', HOST),
      resources: rows(s, o, 'resources', ['name', 'kind', 'tags'], (r, at) => ({
        name: s.str(r, 'name', at, NAME),
        kind: oneOf(s, r, 'kind', at, ['table', 'endpoint']),
        tags: s.strs(r, 'tags', at, TAG, 4).filter(isTag),
      })),
      destinations: rows(s, o, 'destinations', ['host', 'kind', 'region', 'transferBasis'], (r, at) => ({
        host: s.str(r, 'host', at, HOST),
        kind: oneOf(s, r, 'kind', at, ['processor', 'analytics']),
        region: s.str(r, 'region', at, REGION),
        transferBasis: s.str(r, 'transferBasis', at, NAME, 'none'),
      })),
      flows: rows(s, o, 'flows', ['from', 'to'], (r, at) => ({ from: s.str(r, 'from', at, NAME), to: s.str(r, 'to', at, NAME) })),
    }),
  );
  if (read.value.resources.length > 0 || read.findings.length > 0) return read;
  return {
    value: read.value,
    findings: [
      {
        rule: 'sovereignty/config',
        at: 'config.resources',
        message: 'no resource is marked, so nothing would be checked',
        fix: 'List every table and endpoint that holds sovereign, pii, payroll or staff data.',
      },
    ],
  };
}

/** The host a target names, `same-origin` for a relative path, or null when no host can be read from it. */
export function hostOf(target: string): string | null {
  // Browsers read `//host`, `/\host` and `\\host` as another origin.
  const other = /^[\\/]{2}/.test(target);
  if (!other && /^[/?#.]/.test(target)) return 'same-origin';
  const absolute = other ? `https://${target.slice(2)}` : /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`;
  if (!URL.canParse(absolute)) return null;
  const host = new URL(absolute).hostname.toLowerCase().replace(/\.$/, '');
  return host === '' ? null : host;
}

const matchesHost = (pattern: string, host: string): boolean =>
  pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : pattern === host;

function isLocal(policy: SovereigntyPolicy, host: string): boolean {
  return (
    host === 'same-origin' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    policy.localHosts.some((p) => matchesHost(p, host))
  );
}

/** Why `resource` may not reach `host`, or null when it may. */
function refusal(
  policy: SovereigntyPolicy,
  resource: Resource,
  host: string | null,
): { readonly rule: string; readonly why: string } | null {
  if (host === null) return { rule: 'sovereignty/unresolved-egress', why: 'its destination cannot be read' };
  if (isLocal(policy, host)) return null;
  const profile = PROFILES[policy.profile];
  const kept = resource.tags.filter((t) => profile.localOnly.includes(t));
  if (kept.length > 0)
    return { rule: 'sovereignty/egress', why: `${kept.join(' and ')} data stays on local hosts under ${policy.profile}` };
  // The most exact pattern wins, so one listed subdomain can be stricter than its parent.
  const to = policy.destinations.filter((d) => matchesHost(d.host, host)).toSorted((a, b) => b.host.length - a.host.length)[0];
  if (to === undefined) return { rule: 'sovereignty/undeclared-destination', why: 'that host is not declared' };
  if (to.kind === 'analytics') return { rule: 'sovereignty/third-party-analytics', why: 'it is a third-party analytics host' };
  if (policy.homeRegions.includes(to.region)) return null;
  if (profile.transferBases.includes(to.transferBasis)) return null;
  return {
    rule: 'sovereignty/no-transfer-basis',
    why: `it sits in ${to.region} with no accepted transfer basis (${profile.transferBases.join(', ')})`,
  };
}

const FIX = 'Send it to a local host, or drop the marked data from what is sent. Declare a processor only when the profile allows one.';
const find = finder(FIX);

/** Checks every declared flow. */
export function checkFlows(policy: SovereigntyPolicy): Finding[] {
  const out: Finding[] = [];
  for (const [i, flow] of policy.flows.entries()) {
    const at = `flows[${i}]`,
      resource = policy.resources.find((r) => r.name === flow.from);
    if (resource === undefined) {
      out.push(find('sovereignty/unknown-resource', at, `${flow.from} is not a declared resource`, 'Declare it with its tags.'));
      continue;
    }
    const no = refusal(policy, resource, hostOf(flow.to));
    if (no !== null) out.push(find(no.rule, at, `${flow.from} may not go to ${flow.to}: ${no.why}`));
  }
  return out;
}

/** True when more text is joined on right after `end`, so the host before it may not be whole. */
const joined = (source: Source, end: number): boolean =>
  source.text.startsWith('${', end) || /^['"`]\s*\+/.test(source.text.slice(end, end + 40));

/** Every absolute URL the file spells, with a null host where the host is put together at run time. */
function urlsIn(source: Source): { readonly at: number; readonly host: string | null; readonly shown: string }[] {
  const out = [];
  for (const literal of source.literals) {
    const text = source.text.slice(literal.start, literal.end);
    for (const m of text.matchAll(URL_IN_TEXT)) {
      const rest = m[0].slice(m[0].indexOf('://') + 3),
        open = m.index + m[0].length === text.length && joined(source, literal.end);
      out.push({ at: literal.start + m.index, host: open && !/[/?#:]/.test(rest) ? null : hostOf(m[0]), shown: m[0] });
    }
    if (/^[\\/]{2}[a-z0-9]/i.test(text)) out.push({ at: literal.start, host: hostOf(text), shown: text });
  }
  return out;
}

/** True when a send's first argument is a literal, or a const in this file that is one. `urlsIn` judges the literal itself. */
function targetIsSpelled(source: Source, at: number): boolean {
  const { text } = source,
    quote = text[at];
  if (quote === "'" || quote === '"' || quote === '`') {
    const literal = source.literals.find((l) => l.start === at + 1);
    if (literal !== undefined)
      return !joined(source, literal.end) || /^(?:\/[^\\/]|[a-z][a-z0-9+.-]*:\/\/)/i.test(text.slice(literal.start, literal.end));
    return targetIsConst(source, /^`\$\{\s*([\w$]+)\s*\}/.exec(text.slice(at, at + 120))?.[1]);
  }
  return targetIsConst(source, /^([\w$]+)\s*[,)+]/.exec(text.slice(at, at + 120))?.[1]);
}

function targetIsConst(source: Source, name: string | undefined): boolean {
  if (name === undefined) return false;
  for (const m of source.text.matchAll(/(?<![\w$])const\s+([\w$]+)\s*(?::\s*string\s*)?=\s*(['"`])/g)) {
    const from = m.index + m[0].length;
    if (m[1] === name) return source.literals.some((l) => l.start === from && !joined(source, l.end) && l.end > l.start);
  }
  return false;
}

/** Checks one source file: once it names marked data, every host it can reach must be allowed that data. */
export function checkSource(policy: SovereigntyPolicy, file: SourceFile): Finding[] {
  const source = readSource(file.path, file.text),
    named = policy.resources.filter((r) => mentions(source.text, r.name));
  if (named.length === 0) return [];
  const out: Finding[] = [],
    where = (offset: number): string => `${file.path}:${source.line(offset)}`;
  for (const url of urlsIn(source)) {
    for (const resource of named) {
      const no = refusal(policy, resource, url.host);
      if (no !== null) out.push(find(no.rule, where(url.at), `this file reads ${resource.name} and reaches ${url.shown}: ${no.why}`));
    }
  }
  const names = named.map((r) => r.name).join(', ');
  for (const m of source.code.matchAll(SENDS)) {
    if (!targetIsSpelled(source, m.index + m[0].length)) {
      out.push(
        find(
          'sovereignty/unresolved-egress',
          where(m.index),
          `this file reads ${names} and sends to an address that cannot be read here`,
          'Pass a literal URL, or a const that is one, so the host can be checked.',
        ),
      );
    }
  }
  for (const name of VENDOR_CALLS) {
    for (const call of callsOf(source, name))
      out.push(find('sovereignty/third-party-analytics', where(call.start), `this file reads ${names} and calls ${name}`));
  }
  return out;
}

export const auditSovereignty = (policy: SovereigntyPolicy, files: readonly SourceFile[]): Finding[] => [
  ...checkFlows(policy),
  ...files.flatMap((f) => checkSource(policy, f)),
];
