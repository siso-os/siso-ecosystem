// auth-headers: strict header & 0600 cookie-file parser shared by siso-ui and ui-gate.
// Never echoes header values or cookie contents into error messages or logs.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface ParsedHeader {
  readonly name: string;
  readonly value: string;
}

/** Parse `Name: Value` or `Name=Value`; rejects CR/LF injection and non-token header names. */
export function parseHeaderSpec(raw: string): ParsedHeader {
  if (/[\r\n]/.test(raw)) throw new Error('invalid --header: CR/LF characters are not allowed');
  const colon = raw.indexOf(':');
  const eq = raw.indexOf('=');
  const sep = colon !== -1 && (eq === -1 || colon < eq) ? colon : eq;
  if (sep < 0) throw new Error('invalid --header: expected Name:Value or Name=Value');
  const name = raw.slice(0, sep).trim();
  const value = raw.slice(sep + 1).trim();
  if (!HEADER_NAME_RE.test(name)) throw new Error(`invalid --header name "${name}"`);
  return { name, value };
}

/** Read a mode-0600 cookie file (one `name=value` per line, `#` comments and blanks skipped). */
export function readCookieFileLines(cookieFile: string): readonly string[] {
  const full = resolve(cookieFile);
  if (!existsSync(full)) throw new Error(`--cookie-file not found: ${cookieFile}`);
  const mode = statSync(full).mode & 0o777;
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
    throw new Error(`--cookie-file ${cookieFile} must be mode 0600 (got ${mode.toString(8)})`);
  }
  const cookies = readFileSync(full, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (cookies.length === 0) throw new Error(`--cookie-file ${cookieFile} contains no cookies`);
  for (const c of cookies) {
    if (/[\r\n]/.test(c) || !c.includes('=')) throw new Error(`--cookie-file ${cookieFile} contains malformed cookie line`);
  }
  return cookies;
}

/** Build an origin-scoped header record from repeatable `--header` specs and an optional 0600 `--cookie-file`. */
export function loadAuthHeaders(opts: {
  readonly headers?: readonly string[] | undefined;
  readonly cookieFile?: string | undefined;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const byLower = new Map<string, string>();
  for (const raw of opts.headers ?? []) {
    const { name, value } = parseHeaderSpec(raw);
    const prevKey = byLower.get(name.toLowerCase());
    if (prevKey !== undefined && prevKey !== name) delete out[prevKey];
    byLower.set(name.toLowerCase(), name);
    out[name] = value;
  }
  if (opts.cookieFile !== undefined) {
    const joined = readCookieFileLines(opts.cookieFile).join('; ');
    const cookieKey = byLower.get('cookie') ?? 'Cookie';
    out[cookieKey] = out[cookieKey] ? `${out[cookieKey]}; ${joined}` : joined;
  }
  return out;
}
