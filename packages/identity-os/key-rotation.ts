// Key rotation with no downtime: one active key seals, the one before it still opens for a while, everything older is gone.
// Works on key records, not key material: a record names where a key is kept and a SHA-256 of it, never the key itself.
import { blank, lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';
import { finding, tryProbes } from './finding.ts';
import type { Finding, Probe } from './finding.ts';

export type KeyStatus = 'active' | 'previous' | 'retired';
export interface KeyRecord {
  readonly version: number;
  readonly status: KeyStatus;
  /** Where the key is kept: `env:NAME`, `kms:id`, `vault:path` or `file:path`. Never the key. */
  readonly source: string;
  /** SHA-256 of the key, in hex, so a rotation that changed nothing is seen. */
  readonly fingerprint: string;
  readonly signUntilMs: number;
  readonly decryptUntilMs: number;
}
export interface KeyRing {
  readonly keys: readonly KeyRecord[];
  /** How long an old key must still open things after it stops sealing: at least the life of what it sealed. */
  readonly overlapMs: number;
}
/** A sealed record, by the version of the key that wrapped its data key. */
export interface Envelope {
  readonly id: string;
  readonly keyVersion: number;
  readonly expiresAtMs: number;
}

const SOURCE = /^(?:env|kms|vault|file):[\w./:@-]+$/,
  FINGERPRINT = /^[0-9a-f]{64}$/;

export function checkKeyRing(ring: KeyRing, nowMs: number): Finding[] {
  const out: Finding[] = [],
    add = (rule: string, at: string, message: string, fix: string): void => {
      out.push(finding(rule, at, message, fix));
    };
  const active = ring.keys.filter((k) => k.status === 'active'),
    previous = ring.keys.filter((k) => k.status === 'previous');
  if (active.length !== 1) add('keys/one-active', 'keys', `${active.length} keys are active`, 'Keep exactly one active key.');
  if (previous.length > 1)
    add(
      'keys/one-previous',
      'keys',
      `${previous.length} keys are previous`,
      'Seal old records again and retire the older key before you rotate again.',
    );
  if (!(ring.overlapMs > 0))
    add('keys/no-overlap', 'overlapMs', 'the old key would stop opening at once', 'Set it to at least the life of what the key seals.');
  for (const [i, k] of ring.keys.entries()) {
    const at = `keys[${i}]`,
      earlier = ring.keys.slice(0, i);
    if (!Number.isSafeInteger(k.version) || k.version < 1)
      add('keys/bad-version', at, 'its version is not a whole number from 1', 'Count versions 1, 2, 3.');
    if (earlier.some((x) => x.version === k.version))
      add('keys/version-reused', at, `version ${k.version} is used twice`, 'Give every key a new, higher version.');
    if (earlier.some((x) => x.fingerprint === k.fingerprint))
      add('keys/same-material', at, 'it is the same key under a new version', 'Make new key material.');
    if (!SOURCE.test(k.source))
      add('keys/inline-key', at, 'its source is not a place a key is kept', 'Name an env:, kms:, vault: or file: source.');
    if (!FINGERPRINT.test(k.fingerprint))
      add('keys/bad-fingerprint', at, 'its fingerprint is not a SHA-256 in hex', 'Store the SHA-256 of the key.');
    if (!Number.isFinite(k.signUntilMs) || !Number.isFinite(k.decryptUntilMs))
      add('keys/no-expiry', at, 'it never expires', 'Set both times.');
    else if (k.decryptUntilMs - k.signUntilMs < ring.overlapMs)
      add(
        'keys/short-window',
        at,
        'it stops opening before the last thing it sealed has expired',
        'Set decryptUntil to signUntil plus the overlap.',
      );
  }
  for (const a of active) {
    if (!(nowMs < a.signUntilMs))
      add(
        'keys/signs-expired',
        `version ${a.version}`,
        'the active key is past its sealing time',
        'Rotate now, and refuse to seal until then.',
      );
    if (ring.keys.some((k) => k !== a && k.version >= a.version))
      add(
        'keys/version-order',
        `version ${a.version}`,
        'the active key is not the highest version',
        'A new key always takes the next version.',
      );
  }
  for (const p of previous) {
    if (!(nowMs < p.decryptUntilMs))
      add(
        'keys/previous-expired',
        `version ${p.version}`,
        'the previous key can no longer open anything',
        'Retire it once nothing it sealed is left.',
      );
    if (ring.keys.some((k) => k.status === 'retired' && k.version >= p.version))
      add('keys/version-order', `version ${p.version}`, 'a retired key is newer than it', 'Retire keys oldest first.');
  }
  return out;
}

/** Judges one rotation: the old active key becomes previous, and nothing is renumbered, swapped or lost. */
export function checkRotation(before: KeyRing, after: KeyRing): Finding[] {
  const out: Finding[] = [],
    was = before.keys.find((k) => k.status === 'active'),
    is = after.keys.find((k) => k.status === 'active');
  const add = (rule: string, message: string, fix: string): void => {
    out.push(finding(rule, 'rotation', message, fix));
  };
  if (is === undefined || (was !== undefined && is.version <= was.version))
    add('keys/version-order', 'the new active key does not have a higher version', 'Add a key with the next version and make it active.');
  if (was !== undefined && after.keys.find((k) => k.version === was.version)?.status !== 'previous')
    add(
      'keys/dropped-key',
      `version ${was.version} was active and is not kept as previous, so what it sealed is lost`,
      'Keep it as previous for the overlap.',
    );
  for (const k of before.keys) {
    const now = after.keys.find((x) => x.version === k.version);
    if (now !== undefined && now.fingerprint !== k.fingerprint)
      add('keys/swapped-material', `version ${k.version} now names another key`, 'Never change a key under its version.');
    if (k.status === 'retired' && now !== undefined && now.status !== 'retired')
      add('keys/unretired', `version ${k.version} came back from retirement`, 'Make a new key instead.');
  }
  return out;
}

/** Finds records nobody can open any more, and records that will be lost when their key's window closes. */
export function checkEnvelopes(ring: KeyRing, envelopes: readonly Envelope[], nowMs: number): Finding[] {
  const out: Finding[] = [];
  for (const e of envelopes) {
    if (e.expiresAtMs <= nowMs) continue;
    const key = ring.keys.find((k) => k.version === e.keyVersion),
      at = `envelopes.${e.id}`;
    if (key === undefined || key.status === 'retired' || !(nowMs < key.decryptUntilMs))
      out.push(
        finding(
          'keys/orphan-envelope',
          at,
          `no key opens it: version ${e.keyVersion} is gone`,
          'Bring the key back, then seal the record again before you retire it.',
        ),
      );
    else if (key.decryptUntilMs < e.expiresAtMs)
      out.push(finding('keys/outlives-key', at, `it outlives version ${e.keyVersion}`, 'Wrap its data key again with the active key.'));
  }
  return out;
}

// --- Source: keys written into code, and fallbacks that quietly replace a missing one ------------------------------
const SECRET_NAME =
  /secret|passphrase|password|private_?key|signing_?key|encrypt(?:ion)?_?key|master_?key|session_?key|api_?key|jwt_?key|hmac_?key|(?:^|_)(?:key|token)$/i;
/** `const KEY = 'ws-drafts'` names a place in a store. A name that says no more than key or token needs a value that looks made by a machine. */
const ONLY_KEY = /^(?!.*(?:secret|pass|private|sign|encrypt|master|session|api|jwt|hmac)).*(?:^|_)(?:key|token)$/i;
const RANDOM = /^(?=[^\d]*\d)(?=.*[a-z])[\w+/=.-]{16,}$/i;
const WEAK_VALUE = /^(?:['"`]|(?:Buffer|new\s+Uint8Array)\b|(?:[\w$]+\.)*\w*(?:default|fallback|dev|test|demo|dummy|insecure)\w*)/i;
/** A call whose second argument is a key, up to that argument. */
const KEYED_CALL =
  /(?<![\w$])(?:(?:createHmac|createCipheriv|createDecipheriv)\s*\(\s*['"`][\w-]+['"`]|jwt\s*\.\s*(?:sign|verify)\s*\(\s*[\w$.]+)\s*,\s*/g;
const LITERAL_KEY = /^(?:['"`]|Buffer\s*\.\s*(?:alloc\s*\(|from\s*\(\s*['"`]))/;
const FIX_KEY = 'Read it from the environment or a key store, and stop at start-up when it is missing.';

/** Finds fallback keys and keys spelled in source. Give it product code: tests may hold made-up keys. */
export function scanKeyFallbacks(path: string, raw: string): Finding[] {
  const { code, comments } = lexJs(raw, /\.[jt]sx$/.test(path)),
    starts = lineStarts(raw),
    out: Finding[] = [];
  let text = raw;
  for (let i = 0; i + 1 < comments.length; i += 2)
    text = text.slice(0, comments[i]) + blank(text.slice(comments[i], comments[i + 1])) + text.slice(comments[i + 1]);
  const add = (rule: string, offset: number, message: string): void => {
    out.push(finding(rule, `${path}:${lineAt(starts, offset)}`, message, FIX_KEY));
  };
  const real = (offset: number): boolean => code[offset] === raw[offset];
  for (const m of text.matchAll(/\benv\s*(?:\?\.|\.|(?:\?\.)?\[\s*['"])([\w$]+)(?:['"]\s*\])?\s*(?:\?\?|\|\|)=?\s*/g)) {
    if (real(m.index) && SECRET_NAME.test(m[1] ?? '') && WEAK_VALUE.test(text.slice(m.index + m[0].length, m.index + m[0].length + 120)))
      add('keys/insecure-fallback', m.index, `${m[1]} falls back to a value anyone can read here`);
  }
  for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*(?:process|import\.meta)\.env\b/g)) {
    for (const d of (m[1] ?? '').matchAll(/([\w$]+)\s*(?::\s*[\w$]+\s*)?=\s*([^,]*)/g))
      if (real(m.index) && SECRET_NAME.test(d[1] ?? '') && WEAK_VALUE.test(d[2] ?? ''))
        add('keys/insecure-fallback', m.index + 1 + d.index, `${d[1]} falls back to a value anyone can read here`);
  }
  for (const m of text.matchAll(/(?<![\w$.])(?:const|let|var)\s+([\w$]+)\s*(?::\s*\w+\s*)?=\s*(['"`])(?!\2)(?!\$\{)/g)) {
    const value = text.slice(m.index + m[0].length, text.indexOf(m[2] ?? '', m.index + m[0].length));
    // `const TOKEN_KEY = 'session.token'` names a key; one word with no separators, or a long one, is a key.
    if (
      real(m.index) &&
      SECRET_NAME.test(m[1] ?? '') &&
      !(m[2] === '`' && value.includes('${')) &&
      (!ONLY_KEY.test(m[1] ?? '') || RANDOM.test(value)) &&
      !/^[A-Z][A-Z0-9_]*$/.test(value) &&
      (/^[^\s./:]+$/.test(value) || /^\S{32,}$/.test(value))
    )
      add('keys/hardcoded-key', m.index, `${m[1]} is written into the code`);
  }
  for (const m of text.matchAll(KEYED_CALL)) {
    const key = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
    if (real(m.index) && LITERAL_KEY.test(key))
      add('keys/hardcoded-key', m.index, 'a cipher or signature is given a key written into the code');
  }
  for (const m of text.matchAll(/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g))
    add('keys/hardcoded-key', m.index, 'a private key is written into the code');
  return out;
}

// --- Your own seal and open ----------------------------------------------------------------------------------------
/** A key as your code would load it. The material is made up by the probe. */
export interface LoadedKey {
  readonly version: number;
  readonly status: KeyStatus;
  readonly material: Uint8Array;
  readonly signUntilMs: number;
  readonly decryptUntilMs: number;
}
export interface Sealed {
  readonly keyVersion: number;
  readonly bytes: Uint8Array;
}
export interface KeyTarget {
  seal(keys: readonly LoadedKey[], plain: Uint8Array, nowMs: number): Sealed;
  open(keys: readonly LoadedKey[], sealed: Sealed, nowMs: number): Uint8Array;
}

/** Rotates a made-up ring under your own seal and open, and tries each way a rotation goes wrong. */
export function probeKeyRotation(t: KeyTarget): Finding[] {
  const plain = new TextEncoder().encode('probe'),
    key = (version: number, status: KeyStatus): LoadedKey => ({
      version,
      status,
      material: new Uint8Array(32).fill(version),
      signUntilMs: 1_000,
      decryptUntilMs: 2_000,
    });
  const first = [key(1, 'active')],
    rotated = [key(2, 'active'), key(1, 'previous')],
    retired = [key(3, 'active'), key(2, 'previous'), key(1, 'retired')];
  const opens = (keys: readonly LoadedKey[], sealed: Sealed, nowMs: number): boolean =>
    Buffer.from(t.open(keys, sealed, nowMs)).equals(plain);
  const seals = (keys: readonly LoadedKey[], nowMs: number): boolean => t.seal(keys, plain, nowMs).bytes.length > 0;
  const flip = (s: Sealed): Sealed => {
    const bytes = Uint8Array.from(s.bytes);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    return { ...s, bytes };
  };
  const honest = (rule: string, what: string, input: () => boolean): Probe<() => boolean> => ({ rule, what, honest: true, input });
  const attack = (rule: string, what: string, input: () => boolean): Probe<() => boolean> => ({ rule, what, honest: false, input });
  return tryProbes(
    [
      honest('keys/refuses-honest', 'seal and open with the active key', () => opens(first, t.seal(first, plain, 1), 1)),
      honest('keys/lost-previous', 'open with the previous key inside its window', () => opens(rotated, t.seal(first, plain, 1), 1_500)),
      honest('keys/wrong-version', 'seal with the active key and say its version', () => t.seal(rotated, plain, 1).keyVersion === 2),
      attack('keys/window-ignored', 'open with the previous key after its window', () => opens(rotated, t.seal(first, plain, 1), 2_000)),
      attack('keys/opens-retired', 'open with a retired key', () => opens(retired, t.seal(first, plain, 1), 1)),
      attack('keys/signs-expired', 'seal with an active key past its time', () => seals(first, 1_000)),
      attack('keys/insecure-fallback', 'seal with no key at all', () => seals([], 1)),
      attack('keys/insecure-fallback', 'seal when only a previous key is left', () => seals([key(1, 'previous')], 1)),
      attack('keys/insecure-fallback', 'open a record whose key version nobody has', () =>
        opens(rotated, { ...t.seal(first, plain, 1), keyVersion: 9 }, 1),
      ),
      attack('keys/one-active', 'seal while two keys are active', () => seals([key(1, 'active'), key(2, 'active')], 1)),
      attack('keys/tampered', 'open changed bytes', () => opens(first, flip(t.seal(first, plain, 1)), 1)),
    ],
    (run) => run(),
  );
}
