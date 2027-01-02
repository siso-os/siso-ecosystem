#!/usr/bin/env node
// siso-identity: CLI door for packages/identity-os. Exit 0 clean, 1 findings, 2 bad usage or unreadable input.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, readJsonFile, shape } from '../../contract/contract.api.ts';
import type { Obj, Shape } from '../../contract/contract.api.ts';
import {
  HTTP_METHODS,
  PRINCIPAL_ROLES,
  checkClient,
  checkEnvelopes,
  checkKeyRing,
  checkOtpPolicy,
  checkPrincipalRouteMatrix,
  checkRelyingParty,
  extractRoutesFromOpenApi,
  scanKeyFallbacks,
  verifyOffboarding,
} from '../index.ts';
import type {
  Envelope,
  Finding,
  KeyRecord,
  KeyStatus,
  OffboardEvent,
  PrincipalRole,
  RouteExpectation,
  RouteSpec,
  SignatureBoundaryPolicy,
  SignatureSample,
  SignatureTimestampFormat,
} from '../index.ts';

const USAGE = [
  'usage: siso-identity <auth|offboard|keys|matrix> --config FILE [--now ISO-TIME] [--json]',
  '     | siso-identity scan --dir DIR [--json]',
  '     | siso-identity repo <checkout> [--json]',
  '  auth      redirect addresses, passkey origins and one-time-code limits',
  '  offboard  replays an event log: nobody who left holds a session or token',
  '  keys      one active key, one previous key, and no sealed record left behind',
  '  matrix    OpenAPI / route-table principal x route auth matrix and UTC signature boundaries',
  '  scan      keys written into code, and fallbacks for a missing key',
  '  repo      scan on a real checkout, its openapi.json, and the policies it keeps in .siso/identity/<check>.json',
].join('\n');
const CODE = /\.[cm]?[jt]sx?$/,
  TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  ANY = /^[^\0]{1,2000}$/;
const SKIP = new Set(['node_modules', '.git', '.out', 'dist', 'build', 'coverage', 'fixtures']);
const TOP = Number.MAX_SAFE_INTEGER;

/** Reads a list of objects, saying so when the list itself is missing. */
function rows<T>(s: Shape, o: Obj, key: string, allowed: readonly string[], read: (row: Obj, at: string) => T): T[] {
  const list = o[key];
  if (!Array.isArray(list)) {
    s.problems.push(`${key}: must be a list`);
    return [];
  }
  return list.map((item: unknown, i) => {
    const at = `${key}[${i}].`;
    return read(s.obj(item, at, allowed), at);
  });
}

function auth(s: Shape, raw: unknown): Finding[] {
  const o = s.obj(raw, '', ['clients', 'relyingParty', 'otp']),
    out: Finding[] = [];
  if (o['clients'] === undefined && o['relyingParty'] === undefined && o['otp'] === undefined)
    s.problems.push('config: name at least one of clients, relyingParty, otp');
  if (o['clients'] !== undefined) {
    for (const c of rows(s, o, 'clients', ['clientId', 'redirectUris'], (r, at) => ({
      clientId: s.str(r, 'clientId', at, ANY),
      redirectUris: s.strs(r, 'redirectUris', at, ANY, 100),
    })))
      out.push(...checkClient(c).map((f) => ({ ...f, at: `clients.${c.clientId}.${f.at}` })));
  }
  if (o['relyingParty'] !== undefined) {
    const r = s.obj(o['relyingParty'], 'relyingParty.', ['rpId', 'origins', 'requireUserVerification']);
    out.push(
      ...checkRelyingParty({
        rpId: s.str(r, 'rpId', 'relyingParty.', /^[a-z0-9.-]+$/),
        origins: s.strs(r, 'origins', 'relyingParty.', ANY, 100),
        requireUserVerification: s.bool(r, 'requireUserVerification', 'relyingParty.'),
      }),
    );
  }
  if (o['otp'] !== undefined) {
    const p = s.obj(o['otp'], 'otp.', ['maxFailures', 'windowMs', 'lockMs', 'stepSeconds', 'digits', 'driftSteps']),
      int = (k: string): number => s.int(p, k, 'otp.', 0, TOP);
    out.push(
      ...checkOtpPolicy({
        maxFailures: int('maxFailures'),
        windowMs: int('windowMs'),
        lockMs: int('lockMs'),
        stepSeconds: int('stepSeconds'),
        digits: int('digits'),
        driftSteps: int('driftSteps'),
      }),
    );
  }
  return out;
}

const EVENTS: Readonly<Record<OffboardEvent['type'], readonly string[]>> = {
  'session-issued': ['person', 'service', 'session'],
  'session-revoked': ['session'],
  'token-accepted': ['service', 'session'],
  'offboard-started': ['person'],
  'service-revoked': ['person', 'service'],
  'offboard-completed': ['person'],
};
const isEventType = (v: unknown): v is OffboardEvent['type'] => typeof v === 'string' && Object.hasOwn(EVENTS, v);

function offboard(s: Shape, raw: unknown, nowMs: number): Finding[] {
  const o = s.obj(raw, '', ['services', 'deadlineMs', 'events']);
  const events = rows(s, o, 'events', ['type', 'atMs', 'person', 'service', 'session'], (r, at): OffboardEvent[] => {
    const type = r['type'];
    if (!isEventType(type)) {
      s.problems.push(`${at}type: must be one of ${Object.keys(EVENTS).join(', ')}`);
      return [];
    }
    const word = (k: string): string => (EVENTS[type].includes(k) ? s.str(r, k, at, ANY) : ''),
      atMs = s.int(r, 'atMs', at, 0, TOP);
    const person = word('person'),
      service = word('service'),
      session = word('session');
    switch (type) {
      case 'session-issued':
        return [{ type, atMs, person, service, session }];
      case 'session-revoked':
        return [{ type, atMs, session }];
      case 'token-accepted':
        return [{ type, atMs, service, session }];
      case 'service-revoked':
        return [{ type, atMs, person, service }];
      default:
        return [{ type, atMs, person }];
    }
  });
  return verifyOffboarding(
    { services: s.strs(o, 'services', '', ANY, 1_000), deadlineMs: s.int(o, 'deadlineMs', '', 1, TOP) },
    events.flat(),
    nowMs,
  );
}

function keys(s: Shape, raw: unknown, nowMs: number): Finding[] {
  const o = s.obj(raw, '', ['overlapMs', 'keys', 'envelopes']),
    statuses: readonly KeyStatus[] = ['active', 'previous', 'retired'];
  const records = rows(
    s,
    o,
    'keys',
    ['version', 'status', 'source', 'fingerprint', 'signUntilMs', 'decryptUntilMs'],
    (r, at): KeyRecord => {
      const status = statuses.find((x) => x === r['status']);
      if (status === undefined) s.problems.push(`${at}status: must be one of ${statuses.join(', ')}`);
      return {
        version: s.int(r, 'version', at, 0, TOP),
        status: status ?? 'retired',
        source: s.str(r, 'source', at, ANY),
        fingerprint: s.str(r, 'fingerprint', at, ANY),
        signUntilMs: s.int(r, 'signUntilMs', at, 0, TOP),
        decryptUntilMs: s.int(r, 'decryptUntilMs', at, 0, TOP),
      };
    },
  );
  const ring = { keys: records, overlapMs: s.int(o, 'overlapMs', '', 0, TOP) };
  const sealed =
    o['envelopes'] === undefined
      ? []
      : rows(s, o, 'envelopes', ['id', 'keyVersion', 'expiresAtMs'], (r, at): Envelope => ({
          id: s.str(r, 'id', at, ANY),
          keyVersion: s.int(r, 'keyVersion', at, 0, TOP),
          expiresAtMs: s.int(r, 'expiresAtMs', at, 0, TOP),
        }));
  return [...checkKeyRing(ring, nowMs), ...checkEnvelopes(ring, sealed, nowMs)];
}

const SIG_FORMATS: readonly SignatureTimestampFormat[] = ['iso-utc', 'unix-seconds', 'unix-ms', 'local', 'iso-offset', 'rfc2822'];
const PRINCIPAL_MAP: ReadonlyMap<string, PrincipalRole> = new Map(PRINCIPAL_ROLES.map((p) => [p, p]));

function pickPrincipals(s: Shape, raw: unknown, at: string): PrincipalRole[] {
  if (!Array.isArray(raw)) {
    s.problems.push(`${at}: must be a list of principals`);
    return [];
  }
  const out: PrincipalRole[] = [];
  for (const item of raw) {
    const hit = typeof item === 'string' ? PRINCIPAL_MAP.get(item) : undefined;
    if (hit === undefined) s.problems.push(`${at}: invalid principal ${JSON.stringify(item)}`);
    else out.push(hit);
  }
  return out;
}

function parseSigPolicy(s: Shape, raw: unknown, at: string): SignatureBoundaryPolicy {
  const po = s.obj(raw, at, ['timestampFormat', 'maxReplayWindowSeconds', 'clockSkewSeconds', 'timestampIncludedInMac']);
  const fmt = SIG_FORMATS.find((f) => f === po['timestampFormat']);
  if (fmt === undefined) s.problems.push(`${at}timestampFormat: must be one of ${SIG_FORMATS.join(', ')}`);
  const skew = po['clockSkewSeconds'] === undefined ? undefined : s.int(po, 'clockSkewSeconds', at, 0, TOP);
  const inMac = po['timestampIncludedInMac'] === undefined ? undefined : s.bool(po, 'timestampIncludedInMac', at);
  return {
    timestampFormat: fmt ?? 'local',
    maxReplayWindowSeconds: s.int(po, 'maxReplayWindowSeconds', at, 0, TOP),
    ...(skew !== undefined ? { clockSkewSeconds: skew } : {}),
    ...(inMac !== undefined ? { timestampIncludedInMac: inMac } : {}),
  };
}

function matrix(s: Shape, raw: unknown, nowMs: number): Finding[] {
  const o = s.obj(raw, '', ['routes', 'openapi', 'expectations', 'signatureSamples']);
  if (o['routes'] === undefined && o['openapi'] === undefined) {
    s.problems.push('config: name at least one of routes, openapi');
    return [];
  }
  const preFindings: Finding[] = [];
  const routes: RouteSpec[] = [];
  if (o['openapi'] !== undefined) {
    const extracted = extractRoutesFromOpenApi(o['openapi']);
    routes.push(...extracted.routes);
    preFindings.push(...extracted.findings);
  }
  if (o['routes'] !== undefined) {
    routes.push(
      ...rows(
        s,
        o,
        'routes',
        ['method', 'path', 'allowedRoles', 'publicReason', 'tenantScoped', 'tenantParam', 'ownershipCheck', 'minRole', 'privileged', 'signature'],
        (r, at): RouteSpec => {
          const method = HTTP_METHODS.find((m) => m === r['method']);
          if (method === undefined) s.problems.push(`${at}method: must be one of ${HTTP_METHODS.join(', ')}`);
          const floorRaw = r['minRole'];
          const floor = typeof floorRaw === 'string' ? PRINCIPAL_MAP.get(floorRaw) : undefined;
          if (floorRaw !== undefined && floor === undefined) s.problems.push(`${at}minRole: invalid principal`);
          const publicReason = r['publicReason'] === undefined ? undefined : s.str(r, 'publicReason', at, ANY);
          const tenantScoped = r['tenantScoped'] === undefined ? undefined : s.bool(r, 'tenantScoped', at);
          const tenantParam = r['tenantParam'] === undefined ? undefined : s.str(r, 'tenantParam', at, ANY);
          const ownershipCheck = r['ownershipCheck'] === undefined ? undefined : s.str(r, 'ownershipCheck', at, ANY);
          const privileged = r['privileged'] === undefined ? undefined : s.bool(r, 'privileged', at);
          const signature = r['signature'] === undefined ? undefined : parseSigPolicy(s, r['signature'], `${at}signature.`);
          return {
            method: method ?? 'GET',
            path: s.str(r, 'path', at, ANY),
            allowedRoles: pickPrincipals(s, r['allowedRoles'], `${at}allowedRoles`),
            ...(publicReason !== undefined ? { publicReason } : {}),
            ...(tenantScoped !== undefined ? { tenantScoped } : {}),
            ...(tenantParam !== undefined ? { tenantParam } : {}),
            ...(ownershipCheck !== undefined ? { ownershipCheck } : {}),
            ...(floor !== undefined ? { minRole: floor } : {}),
            ...(privileged !== undefined ? { privileged } : {}),
            ...(signature !== undefined ? { signature } : {}),
          };
        },
      ),
    );
  }
  const expectations: RouteExpectation[] = o['expectations'] === undefined ? [] : rows(
    s,
    o,
    'expectations',
    ['method', 'path', 'allow', 'deny'],
    (r, at): RouteExpectation => {
      const method = HTTP_METHODS.find((m) => m === r['method']);
      if (method === undefined) s.problems.push(`${at}method: must be one of ${HTTP_METHODS.join(', ')}`);
      const allow = r['allow'] === undefined ? undefined : pickPrincipals(s, r['allow'], `${at}allow`);
      const deny = r['deny'] === undefined ? undefined : pickPrincipals(s, r['deny'], `${at}deny`);
      return {
        method: method ?? 'GET',
        path: s.str(r, 'path', at, ANY),
        ...(allow !== undefined ? { allow } : {}),
        ...(deny !== undefined ? { deny } : {}),
      };
    },
  );
  const signatureSamples: SignatureSample[] = o['signatureSamples'] === undefined ? [] : rows(
    s,
    o,
    'signatureSamples',
    ['route', 'timestamp', 'policy'],
    (r, at): SignatureSample => {
      const ts = r['timestamp'];
      if (typeof ts !== 'string' && typeof ts !== 'number') s.problems.push(`${at}timestamp: must be string or number`);
      return {
        route: s.str(r, 'route', at, ANY),
        timestamp: typeof ts === 'string' || typeof ts === 'number' ? ts : '',
        policy: isRecord(r['policy']) ? parseSigPolicy(s, r['policy'], `${at}policy.`) : parseSigPolicy(s, {}, `${at}policy.`),
      };
    },
  );
  return [...preFindings, ...checkPrincipalRouteMatrix({ routes, expectations, signatureSamples, nowMs })];
}

function scan(root: string, dir = root): Finding[] {
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return SKIP.has(e.name) ? [] : scan(root, path);
      return e.isFile() && CODE.test(e.name) && !TEST.test(e.name)
        ? scanKeyFallbacks(relative(root, path).replaceAll('\\', '/'), readFileSync(path, 'utf8'))
        : [];
    });
}

// --- A whole checkout -----------------------------------------------------------------------------------------------
/** Where a repo keeps its own policies: auth.json, keys.json, matrix.json and offboard.json. */
const POLICIES = '.siso/identity';
const ASIDE = /(?:^|\/)(?:node_modules|dist|build|coverage|fixtures|tests?|__tests__|e2e)\//, OPENAPI = /(?:^|\/)openapi(?:[.-][\w-]+)?\.json$/i;
const POLICY_CHECKS = ['auth', 'keys', 'offboard', 'matrix'] as const;
type RepoCheck = 'scan' | (typeof POLICY_CHECKS)[number];

export interface RepoReport {
  readonly schema: 'siso.identity-repo/1';
  readonly ok: boolean;
  readonly files: number;
  readonly checks: readonly { readonly check: RepoCheck; readonly state: 'clean' | 'findings' | 'not-checked'; readonly from: string }[];
  readonly findings: readonly Finding[];
}
/** Every file git knows in the checkout, so build output and anything ignored stay out. */
function repoFiles(root: string): string[] {
  const ran = spawnSync('git', ['-C', root, 'ls-files', '-z', '-co', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (ran.status !== 0) throw new Error(`${root} is not a git checkout`);
  return [...new Set(ran.stdout.split('\0'))].filter((path) => path !== '' && !ASIDE.test(path) && !TEST.test(path) && existsSync(join(root, path))).toSorted();
}
function judge(check: Exclude<RepoCheck, 'scan'>, raw: unknown, nowMs: number): Finding[] {
  const read = shape(), found = { auth, keys, offboard, matrix }[check](read, raw, nowMs);
  return read.problems.length > 0 ? configProblems(read) : found;
}
export function scanRepo(root: string, nowMs: number): RepoReport {
  const paths = repoFiles(root), code = paths.filter((path) => CODE.test(path)), findings: Finding[] = [], checks: RepoReport['checks'][number][] = [];
  const add = (check: RepoCheck, from: string, found: readonly Finding[]): void => {
    checks.push({ check, state: found.length > 0 ? 'findings' : 'clean', from });
    findings.push(...found);
  };
  if (code.length > 0) add('scan', `${code.length} files`, code.flatMap((path) => scanKeyFallbacks(path, readFileSync(join(root, path), 'utf8'))));
  for (const path of paths.filter((one) => OPENAPI.test(one))) {
    add('matrix', path, judge('matrix', { openapi: readJsonFile(join(root, path)) }, nowMs).map((one) => ({ ...one, at: `${path} ${one.at}` })));
  }
  for (const check of POLICY_CHECKS) {
    const policy = `${POLICIES}/${check}.json`;
    if (existsSync(join(root, policy))) {
      add(check, policy, judge(check, readJsonFile(join(root, policy)), nowMs).map((one) => ({ ...one, at: `${policy} ${one.at}` })));
    } else if (!checks.some((one) => one.check === check)) {
      checks.push({ check, state: 'not-checked', from: `it needs ${policy}${check === 'matrix' ? ' or an openapi.json' : ''}` });
    }
  }
  if (checks.every((one) => one.state === 'not-checked')) throw new Error(`${root} has no file that any check reads`);
  return { schema: 'siso.identity-repo/1', ok: findings.length === 0, files: code.length, checks, findings };
}
const lineOf = (f: Finding): string => `${f.at}  ${f.rule}\n  ${f.message}\n  fix: ${f.fix}\n`;
const formatRepo = (report: RepoReport): string =>
  [...report.checks.map((one) => `${one.check}: ${one.state === 'not-checked' ? 'NOT CHECKED' : one.state} (${one.from})\n`),
    ...report.findings.map(lineOf)].join('');
/** A config with a problem is refused whole: findings from half-read input would mislead. */
const configProblems = (read: Shape): Finding[] =>
  read.problems.map((p) => ({ rule: 'identity/config', at: 'config', message: p, fix: 'Correct the config.' }));

export function main(
  argv: readonly string[],
  write: (text: string) => void = (t) => {
    process.stdout.write(t);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        dir: { type: 'string' },
        now: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help === true) {
      write(`${USAGE}\n`);
      return 0;
    }
    const [verb, ...extra] = positionals,
      nowMs = values.now === undefined ? Date.now() : Date.parse(values.now),
      read = shape();
    if (Number.isNaN(nowMs)) throw new Error('--now is not a time');
    if (verb === 'repo' && extra.length <= 1 && values.config === undefined && values.dir === undefined) {
      const report = scanRepo(resolve(extra[0] ?? '.'), nowMs);
      write(values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatRepo(report));
      return report.ok ? 0 : 1;
    }
    let findings: Finding[];
    if (verb === 'scan' && extra.length === 0 && values.dir !== undefined) findings = scan(resolve(values.dir));
    else if (
      (verb === 'auth' || verb === 'offboard' || verb === 'keys' || verb === 'matrix')
      && extra.length === 0
      && values.config !== undefined
    ) {
      const raw = readJsonFile(values.config);
      findings = verb === 'auth'
        ? auth(read, raw)
        : verb === 'offboard'
          ? offboard(read, raw, nowMs)
          : verb === 'keys'
            ? keys(read, raw, nowMs)
            : matrix(read, raw, nowMs);
    } else {
      write(`${USAGE}\n`);
      return 2;
    }
    if (read.problems.length > 0) findings = configProblems(read);
    if (values.json === true)
      write(`${JSON.stringify({ schema: 'siso.identity/1', check: verb, ok: findings.length === 0, findings }, null, 2)}\n`);
    else
      write(
        findings.length === 0 ? `${verb}: clean\n` : findings.map(lineOf).join(''),
      );
    return findings.length === 0 ? 0 : 1;
  } catch (e) {
    write(`siso-identity: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
