// SPDX-License-Identifier: MIT
// Low-level security, injection, privacy, enterprise-ee, and SPDX license scanners for unified bench.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Facts } from '../../code-grader/index.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { lineAtOffset, MAX_LOCK_BYTES, safeParseJson, safeReadUtf8 } from './types.ts';
import type { BenchHit } from './types.ts';

const SKIP_SCAN_DIRS = new Set([
  '.git', 'node_modules', '.out', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache',
  '.vite', 'scratch', 'tmp', '.siso', '.bedrock', '.venv', '__pycache__', 'target', 'vendor',
]);
const PLACEHOLDER_USERS = new Set([
  'runner', 'user', 'username', 'you', 'yourname', 'your-name', 'your_name',
  'me', 'node', 'app', 'nobody', 'someone', 'example',
]);
const DENIED_NPM_TRAPS = new Set(['unleash-server', '@aikidosec/safe-chain', 'sfw', 'react-doctor']);
const DENIED_SPDX_RE = new RegExp(
  String.raw`\b(?:AGPL|GPL|BUSL|BSL|FSL|FCL|SSPL|ELv2|Elastic-2\.0|SUL|MSCL|PolyForm|CC-BY-NC|CC-BY-ND|Commons-Clause)`
    + String.raw`(?:-[A-Za-z0-9.+-]+|\b)`,
  'i',
);
const DENIED_LICENSE_PROSE_RE = new RegExp(
  [
    'GNU AFFERO GENERAL PUBLIC LICENSE',
    'GNU GENERAL PUBLIC LICENSE',
    'BUSINESS SOURCE LICENSE',
    'FUNCTIONAL SOURCE LICENSE',
    'SERVER SIDE PUBLIC LICENSE',
    'ELASTIC LICENSE 2\\.0',
  ].join('|'),
  'i',
);

export const TEST_OR_FIXTURE_SEG = /(?:^|\/)(?:fixtures?|rule-tests|__fixtures__|testdata|__mocks__|__snapshots__)\//;
export const DOC_AWS_KEY_RE = /^AKIA[0-9A-Z]{9}EXAMPLE$/;
const SQL_SHAPE_RE = /\b(?:SELECT\b[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM)\b/;
const SAFE_SQL_TAG_RE = /(?:^|\.)(?:sql|SQL|Sql|raw?Sql|query|Query)$/;
const SAFE_SQL_INTERP_RE = /sql|ident|placeholder|param|cols?\b|columns|clause|fragment|where|order|limit|offset|table|schema|join\(|\.length|\bi\b|\bn\b|idx/i;
const SQL_PLUS_RE = /['"]\s*(?:SELECT\b[^'"]*\bFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^'"]*['"]\s*\+\s*(?!['"`])[\w$]/g;
const SHELL_EXEC_RE = /(?:(?<![\w$.])|\b(?:cp|child_process|childProcess)\.)(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|['"][^'"]*['"]\s*\+)/g;
const SHELL_SPAWN_RE = /\bspawn(?:Sync)?\s*\(\s*`[^`]*\$\{[^`]*`[^)]*shell\s*:\s*true/g;
const PERSONAL_PATH_RE = /\/(?:home|Users)\/([A-Za-z0-9._-]+)|[A-Za-z]:\\{1,2}Users\\{1,2}([A-Za-z0-9._-]+)/g;
const TAILNET_HOST_RE = /(?:^|[^\w.-])([a-z0-9][a-z0-9-]{0,62}\.(?:tail[0-9a-f]{4,}\.)?ts\.net)\b|\b(tail[0-9a-f]{6})\b/gi;
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4_RE = new RegExp(String.raw`(?<![\d.])(${OCTET}(?:\.${OCTET}){3})(?![\d.]*\d)`, 'g');

export function scanSqlConcatInSource(rel: string, source: string): BenchHit[] {
  const hits: BenchHit[] = [];
  for (const m of source.matchAll(/(?<tag>[\w$.]*)`([^`]*)`/g)) {
    const body = m[2] ?? '';
    if (SAFE_SQL_TAG_RE.test(m.groups?.['tag'] ?? '') || !body.includes('${') || !SQL_SHAPE_RE.test(body)) continue;
    for (const s of body.matchAll(/(?<!\$)\$\{([^}]*)\}/g)) {
      const expr = (s[1] ?? '').trim();
      if (/^[\w$.]+$/.test(expr) && !/^[A-Z][A-Z0-9_]*$/.test(expr) && !SAFE_SQL_INTERP_RE.test(expr)) {
        hits.push({ file: rel, line: lineAtOffset(source, m.index + (s.index ?? 0)), detail: 'SQL template interpolation' });
        break;
      }
    }
  }
  SQL_PLUS_RE.lastIndex = 0;
  for (const m of source.matchAll(SQL_PLUS_RE)) {
    hits.push({ file: rel, line: lineAtOffset(source, m.index), detail: 'SQL string concatenation' });
  }
  return hits;
}

export function scanShellInjectInSource(rel: string, source: string): BenchHit[] {
  const hits: BenchHit[] = [];
  for (const re of [SHELL_EXEC_RE, SHELL_SPAWN_RE]) {
    re.lastIndex = 0;
    for (const m of source.matchAll(re)) {
      hits.push({ file: rel, line: lineAtOffset(source, m.index), detail: 'Dynamic shell command string' });
    }
  }
  return hits;
}

export function findEnterpriseEeDirs(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string, prefix: string, depth: number): void => {
    if (depth > 5 || found.length >= 20) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err: unknown) {
      if (err instanceof Error) return;
      throw err;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP_SCAN_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.name.toLowerCase() === 'ee') found.push(rel);
      else visit(join(dir, e.name), rel, depth + 1);
    }
  };
  visit(root, '', 0);
  return found.toSorted();
}

function isTailscaleCgnatIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  const c = parts[2] ?? 0;
  const d = parts[3] ?? 0;
  return a === 100 && b >= 64 && b <= 127 && !(b === 64 && c === 0 && d === 0);
}

function scanPackageJsonLicense(
  rel: string,
  text: string,
  addHit: (file: string, line: number, detail: string) => void,
): void {
  const parsed = safeParseJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return;
  const lic = parsed.value['license'];
  if (typeof lic === 'string' && DENIED_SPDX_RE.test(lic)) {
    addHit(rel, lineAtOffset(text, Math.max(0, text.indexOf(lic))), `denied SPDX license "${lic}"`);
  }
  const lics = parsed.value['licenses'];
  if (Array.isArray(lics)) {
    for (const item of lics) {
      const t = isRecord(item) && typeof item['type'] === 'string' ? item['type'] : typeof item === 'string' ? item : '';
      if (t !== '' && DENIED_SPDX_RE.test(t)) addHit(rel, 1, `denied SPDX license "${t}"`);
    }
  }
  for (const depKey of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const depObj = parsed.value[depKey];
    if (!isRecord(depObj)) continue;
    for (const depName of Object.keys(depObj)) {
      if (DENIED_NPM_TRAPS.has(depName)) addHit(rel, 1, `denied license-trap dependency npm:${depName}`);
    }
  }
}

function scanLockfileLicenses(root: string, addHit: (file: string, line: number, detail: string) => void): void {
  const lockText = safeReadUtf8(join(root, 'package-lock.json'), MAX_LOCK_BYTES);
  if (lockText === null) return;
  const parsed = safeParseJson(lockText);
  if (!parsed.ok || !isRecord(parsed.value) || !isRecord(parsed.value['packages'])) return;
  for (const [pkgPath, meta] of Object.entries(parsed.value['packages'])) {
    if (pkgPath === '' || !isRecord(meta)) continue;
    const name = pkgPath.split('node_modules/').at(-1) ?? '';
    const lic = typeof meta['license'] === 'string' ? meta['license'] : '';
    if (DENIED_NPM_TRAPS.has(name)) {
      addHit('package-lock.json', 1, `denied license-trap dependency npm:${name}`);
    } else if (lic !== '' && DENIED_SPDX_RE.test(lic)) {
      addHit('package-lock.json', 1, `npm:${name} declares denied SPDX "${lic}"`);
    }
  }
}

export function scanPrivacyLeaks(
  rel: string,
  text: string,
  privatePathHits: BenchHit[],
  seenPrivate: Set<string>,
  tailnetHits: BenchHit[],
  seenTailnet: Set<string>,
  pushUnique: (list: BenchHit[], seen: Set<string>, h: BenchHit) => void,
): void {
  PERSONAL_PATH_RE.lastIndex = 0;
  for (const m of text.matchAll(PERSONAL_PATH_RE)) {
    const who = (m[1] ?? m[2] ?? '').toLowerCase();
    if (who !== '' && !PLACEHOLDER_USERS.has(who)) {
      pushUnique(privatePathHits, seenPrivate, { file: rel, line: lineAtOffset(text, m.index), detail: 'personal home directory path' });
    }
  }
  TAILNET_HOST_RE.lastIndex = 0;
  for (const m of text.matchAll(TAILNET_HOST_RE)) {
    const token = m[1] ?? m[2] ?? '';
    if (!/example|sample|placeholder|fake|dummy|test/i.test(token)) {
      pushUnique(tailnetHits, seenTailnet, { file: rel, line: lineAtOffset(text, m.index), detail: 'tailnet hostname pattern' });
    }
  }
  IPV4_RE.lastIndex = 0;
  for (const m of text.matchAll(IPV4_RE)) {
    if (isTailscaleCgnatIp(m[1] ?? '')) {
      pushUnique(tailnetHits, seenTailnet, { file: rel, line: lineAtOffset(text, m.index), detail: 'RFC 6598 CGNAT tailnet IP' });
    }
  }
}

export function checkLicenseManifests(root: string, facts: Facts): BenchHit[] {
  const hits: BenchHit[] = [];
  const seen = new Set<string>();
  const addHit = (file: string, line: number, detail: string): void => {
    const k = `${file}:${line}:${detail}`;
    if (!seen.has(k)) {
      seen.add(k);
      hits.push({ file, line, detail });
    }
  };
  for (const f of facts.files) {
    if (f.kind === 'fixture') continue;
    if (f.base === 'package.json') {
      scanPackageJsonLicense(f.rel, f.text, addHit);
    } else if (/^LICENSE(?:\.(?:md|txt))?$/i.test(f.base) && !f.rel.includes('/')) {
      const m = DENIED_LICENSE_PROSE_RE.exec(f.text.split('\n').slice(0, 20).join('\n'));
      if (m !== null) addHit(f.rel, 1, `denied license text "${m[0]}"`);
    }
  }
  scanLockfileLicenses(root, addHit);
  return hits;
}
