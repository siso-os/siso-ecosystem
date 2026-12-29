#!/usr/bin/env node
// siso-identity: CLI door for packages/identity-os. Exit 0 clean, 1 findings, 2 bad usage or unreadable input.
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readJsonFile, shape } from '../../contract/contract.api.ts';
import type { Obj, Shape } from '../../contract/contract.api.ts';
import {
  checkClient,
  checkEnvelopes,
  checkKeyRing,
  checkOtpPolicy,
  checkRelyingParty,
  scanKeyFallbacks,
  verifyOffboarding,
} from '../index.ts';
import type { Envelope, Finding, KeyRecord, KeyStatus, OffboardEvent } from '../index.ts';

const USAGE = [
  'usage: siso-identity <auth|offboard|keys> --config FILE [--now ISO-TIME] [--json]',
  '     | siso-identity scan --dir DIR [--json]',
  '  auth      redirect addresses, passkey origins and one-time-code limits',
  '  offboard  replays an event log: nobody who left holds a session or token',
  '  keys      one active key, one previous key, and no sealed record left behind',
  '  scan      keys written into code, and fallbacks for a missing key',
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
    let findings: Finding[];
    if (verb === 'scan' && extra.length === 0 && values.dir !== undefined) findings = scan(resolve(values.dir));
    else if ((verb === 'auth' || verb === 'offboard' || verb === 'keys') && extra.length === 0 && values.config !== undefined) {
      const raw = readJsonFile(values.config);
      findings = verb === 'auth' ? auth(read, raw) : verb === 'offboard' ? offboard(read, raw, nowMs) : keys(read, raw, nowMs);
    } else {
      write(`${USAGE}\n`);
      return 2;
    }
    // A config with a problem is refused whole: findings from half-read input would mislead.
    if (read.problems.length > 0)
      findings = read.problems.map((p) => ({ rule: 'identity/config', at: 'config', message: p, fix: 'Correct the config.' }));
    if (values.json === true)
      write(`${JSON.stringify({ schema: 'siso.identity/1', check: verb, ok: findings.length === 0, findings }, null, 2)}\n`);
    else
      write(
        findings.length === 0 ? `${verb}: clean\n` : findings.map((f) => `${f.at}  ${f.rule}\n  ${f.message}\n  fix: ${f.fix}\n`).join(''),
      );
    return findings.length === 0 ? 0 : 1;
  } catch (e) {
    write(`siso-identity: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
