// The OSS fence: what a client's scar must not carry into an open repo. Everything scaffolded passes it before it is returned.
// It is a second wall, before bin/siso-oss-check.ts reads the whole tree: strict, because refusing a harmless text costs a rewording.
import { extractBareDomains, findSecrets, isRecord } from '../contract/contract.api.ts';

export type FenceRule =
  | 'private-term'
  | 'address'
  | 'host'
  | 'email'
  | 'personal-path'
  | 'private-path'
  | 'non-generic-id'
  | 'phone'
  | 'secret';
export interface FenceFinding {
  readonly rule: FenceRule;
  readonly where: string;
  /** Never the text itself: a report must not leak it. */
  readonly hint: string;
}
export interface FenceText { readonly path: string; readonly text: string }
export interface CleanRoomOptions {
  /** Private names of clients, brands, people, or internal projects that must never enter public Bedrock. */
  readonly denyTerms?: readonly string[];
  /** Extra documentation/generic domains allowed in addition to RFC 2606 example domains. */
  readonly allowedDomains?: readonly string[];
}
export interface CleanRoomResult {
  readonly ok: boolean;
  readonly clean: boolean;
  readonly findings: readonly FenceFinding[];
  /** Normalized public-safe scar projection when clean, or null (fail-closed) when refused. */
  readonly scrubbed: Readonly<Record<string, unknown>> | null;
}

const OCTETS = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g;
/** Loopback, unspecified and the three documentation ranges say nothing about anybody's network. */
const PUBLIC_EXAMPLE = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
const URL_HOST = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@"'`]*@)?([^\s/:"'`?#]+)/gi;
const PRIVATE_HOST = /\b(?:[a-z0-9-]+\.)+(?:ts\.net|local|internal|lan|corp|intranet)\b/gi;
const EXAMPLE_HOST = /(?:^|\.)(?:example(?:\.(?:com|net|org))?|test|invalid|localhost)$/i;
const EMAIL = /[\w.%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;
const PERSONAL = /(?:\/home\/|\/Users\/|[A-Z]:\\+Users\\+)[\w.-]+/;
const PRIVATE_PATH = new RegExp(
  String.raw`(?:^|[\s"'` + '`' + String.raw`(=:])(?:`
  + String.raw`\/root\/|\/Volumes\/|\/mnt\/|\/srv\/|~\/[A-Za-z0-9._-]|`
  + String.raw`[A-Za-z]:\\+(?!Windows\\)[A-Za-z0-9._-]+|\\{2}[A-Za-z0-9._-]+\\`
  + ')',
);
const CLIENT_DIR = /(?:^|[\s/"'`(])(?:clients|customers|tenants|accounts)\/(?!example(?:\/|$)|sample(?:\/|$)|test(?:\/|$))[a-z0-9][a-z0-9._-]*/i;
const WORKSPACE_PRIV = /\b(?:SISO_Workspace|_data\/[a-z0-9._-]+)\b/i;
const ACCOUNT_HEX32 = /\b([0-9a-f]{32})\b/gi;
const AWS_ARN_ACCT = /\barn:aws:[a-z0-9-]+:[a-z0-9-]*:(\d{12}):/i;
const SLACK_ID = /\b[CUW][0-9A-Z]{8,12}\b/;
const PHONE = /(?<![\w+.:/-])(\+\d{1,3}(?:[\s.-]?\(\d{1,4}\))?(?:[\s.-]?\d{2,5}){2,5})(?![\w.:/-]*\d)|(?<![\w(])(\(\d{3}\)\s?\d{3}[\s.-]\d{4})(?!\w)/g;
const DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'ai', 'co', 'dev', 'app', 'space', 'cloud', 'sh', 'uk', 'de', 'fr', 'vn', 'au', 'ca', 'sg',
  'biz', 'info', 'me', 'tv', 'xyz', 'gg', 'pro', 'agency', 'studio', 'tech', 'online', 'site', 'store', 'shop',
  'finance', 'bank', 'health', 'gov', 'edu', 'mil', 'local', 'internal', 'lan', 'corp', 'intranet',
]);
const CODE_FILE_EXTS = new Set([
  'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'json', 'yml', 'yaml', 'sql', 'css', 'scss', 'md', 'txt', 'py', 'rs',
  'htm', 'html', 'xml', 'toml', 'lock', 'map', 'env', 'log', 'test', 'spec', 'api', 'core', 'png', 'svg',
  'service', 'socket', 'slice', 'timer',
]);
const lastLabel = (domain: string): string => (domain.split('.').at(-1) ?? '').toLowerCase();
const SAFE_SCAR_FIELDS: readonly string[] = [
  'id',
  'title',
  'universalClass',
  'machineGuard',
  'safeToDeleteWhen',
  'severity',
  'priority',
  'astGrepRule',
  'plant',
];

const squash = (s: string): string => s.normalize('NFKC').toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
const words = (s: string): string => ` ${s.normalize('NFKC').replaceAll(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).join(' ')} `;
const isPlaceholderHex = (hex: string): boolean => /^(.)\1*$/.test(hex);
const isSyntheticPhone = (raw: string): boolean => {
  const digits = raw.replace(/\D/g, '');
  return digits.length < 8 || digits.length > 15 || /555/.test(digits) || /7700900/.test(digits) || /^(\d)\1+$/.test(digits.slice(1));
};

/** The names in a deny file: one on a line, `#` starts a comment line. */
export const readDenyList = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));

/** `denyTerms` are the names of clients, brands and people. A long one is also found inside a word and across separators. */
export function checkOssFence(texts: readonly FenceText[], denyTerms: readonly string[]): FenceFinding[] {
  const out: FenceFinding[] = [];
  const terms = denyTerms.map((term, i) => ({ whole: words(term), joined: squash(term), n: i + 1 })).filter((t) => t.joined !== '');
  for (const { path, text } of texts) {
    // The path is shipped as well, and is the likeliest place for a name.
    const all = `${path}\n${text}`, asWords = words(all), asOne = squash(all);
    const add = (rule: FenceRule, hint: string): void => { out.push({ rule, where: path, hint }); };
    for (const t of terms) {
      if (asWords.includes(t.whole) || (t.joined.length >= 5 && asOne.includes(t.joined))) add('private-term', `term ${t.n} of the deny list`);
    }
    if ([...all.matchAll(OCTETS)].some((m) => !PUBLIC_EXAMPLE.test(m[0]))) add('address', 'an IP address: use 192.0.2.1');
    if ([...all.matchAll(URL_HOST)].some((m) => !EXAMPLE_HOST.test(m[1] ?? '') && !PUBLIC_EXAMPLE.test(m[1] ?? ''))) add('host', 'a URL: use example.com');
    if (PRIVATE_HOST.test(all)) add('host', 'a private host name');
    PRIVATE_HOST.lastIndex = 0;
    if ([...all.matchAll(EMAIL)].some((m) => !EXAMPLE_HOST.test(m[1] ?? ''))) add('email', 'an email address: use one at example.com');
    if (PERSONAL.test(all)) add('personal-path', 'a home folder');
    for (const s of findSecrets(all)) add('secret', s.what);
  }
  return out;
}

function collectStrings(value: unknown, prefix: string, out: FenceText[]): void {
  if (typeof value === 'string') {
    out.push({ path: prefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectStrings(value[i], `${prefix}[${i}]`, out);
    return;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value).toSorted()) {
      const next = prefix === '' ? key : `${prefix}.${key}`;
      collectStrings(value[key], next, out);
    }
  }
}

function sanitizePlant(raw: unknown): Record<string, string> | string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const key of ['file', 'search', 'replace', 'cmd'] as const) {
    const val = raw[key];
    if (typeof val === 'string') out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function projectCleanScar(scar: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of SAFE_SCAR_FIELDS) {
    if (!Object.hasOwn(scar, key)) continue;
    const val = scar[key];
    if (key === 'plant') {
      const cleanPlant = sanitizePlant(val);
      if (cleanPlant !== undefined) out['plant'] = cleanPlant;
    } else if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '') out[key] = trimmed;
    }
  }
  return out;
}

/**
 * Pure fail-closed clean-room scrubber for candidate scars before promotion into public Bedrock.
 * Refuses any candidate containing private/home paths, client/domain names, emails, phones, secrets,
 * or non-generic identifiers; never echoes the refused value in its report.
 */
export function cleanRoomScrub(scar: unknown, options: CleanRoomOptions = {}): CleanRoomResult {
  if (!isRecord(scar)) {
    return {
      ok: false,
      clean: false,
      findings: [{ rule: 'non-generic-id', where: 'scar', hint: 'candidate scar must be an object' }],
      scrubbed: null,
    };
  }
  const entries: FenceText[] = [];
  collectStrings(scar, '', entries);
  const denyTerms = options.denyTerms ?? [];
  const allowedDomains = new Set((options.allowedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean));
  const findings: FenceFinding[] = [...checkOssFence(entries, denyTerms)];
  const seen = new Set(findings.map((f) => `${f.rule}\0${f.where}\0${f.hint}`));
  const add = (rule: FenceRule, where: string, hint: string): void => {
    const key = `${rule}\0${where}\0${hint}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ rule, where, hint });
  };

  for (const { path, text } of entries) {
    if (PRIVATE_PATH.test(text)) add('private-path', path, 'a machine-local or private filesystem path');
    if (CLIENT_DIR.test(text)) add('non-generic-id', path, 'a client- or tenant-scoped path');
    if (WORKSPACE_PRIV.test(text)) add('non-generic-id', path, 'a private workspace path');
    if (AWS_ARN_ACCT.test(text)) add('non-generic-id', path, 'a cloud account ARN');
    if (SLACK_ID.test(text)) add('non-generic-id', path, 'an internal chat workspace/channel identifier');
    for (const m of text.matchAll(ACCOUNT_HEX32)) {
      const hex = m[1] ?? '';
      if (!isPlaceholderHex(hex)) add('non-generic-id', path, 'a 32-hex account or bucket identifier');
    }
    for (const m of text.matchAll(PHONE)) {
      const raw = m[1] ?? m[2] ?? '';
      if (!isSyntheticPhone(raw)) add('phone', path, 'a phone number: use 555 synthetic examples');
    }
    for (const domain of extractBareDomains(text)) {
      const ext = lastLabel(domain);
      if (CODE_FILE_EXTS.has(ext) || EXAMPLE_HOST.test(domain) || allowedDomains.has(domain)) continue;
      if (DOMAIN_TLDS.has(ext)) add('host', path, 'a non-example domain name: use example.com');
    }
  }

  if (findings.length > 0) return { ok: false, clean: false, findings, scrubbed: null };
  return { ok: true, clean: true, findings: [], scrubbed: projectCleanScar(scar) };
}
