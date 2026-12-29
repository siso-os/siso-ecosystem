// LeakScanner: plant a canary where a real secret would be, run the thing, then look for the canary in all it said: responses, stdout,
// stderr, logs. Each is found as written, URL-encoded (any mix), JSON-escaped, or inside a longer base64 or base64url string.
// A finding names the canary's label and where it was, never the value.

/** A value shorter than this turns up by chance, and its base64 more so. */
const MIN_CANARY = 12;
const MIN_REASON = 12;
const LABEL = /^[a-z][a-z0-9-]{0,63}$/;

export interface Canary { readonly label: string; readonly value: string }
export type LeakSurface = 'body' | 'header' | 'stdout' | 'stderr' | 'log';
export type LeakForm = 'raw' | 'url' | 'json' | 'base64';
/** A leak that is meant: this canary, on this surface, from this source only. */
export interface LeakAllowance {
  readonly label: string;
  readonly surface: LeakSurface;
  readonly source: string;
  readonly reason: string;
}
export interface LeakHit {
  readonly label: string;
  readonly surface: LeakSurface;
  /** What the caller scanned: a route, a command, a log's name. */
  readonly source: string;
  readonly form: LeakForm;
  /** 1-based. For a header, its place in the list. */
  readonly line: number;
}
export interface ScannedResponse {
  readonly body: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
}
export interface LeakScannerOptions {
  readonly canaries: readonly Canary[];
  readonly allow?: readonly LeakAllowance[];
}

const escapeRe = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
const anyCase = (hex: string): string => hex.replace(/[A-F]/g, (c) => `[${c}${c.toLowerCase()}]`);

/** Each character as itself or percent-encoded, so a half-encoded value is found too. */
function urlPattern(value: string): RegExp {
  const parts = Array.from(value, (c) => {
    const bytes = Array.from(Buffer.from(c), (b) => `%${anyCase(b.toString(16).toUpperCase().padStart(2, '0'))}`).join('');
    return `(?:${escapeRe(c)}|${bytes}${c === ' ' ? '|\\+' : ''})`;
  });
  return new RegExp(parts.join(''), 'u');
}

/** base64 packs three bytes into four characters, so a value has three spellings by where it starts. Only characters it alone decides count. */
function base64Pattern(value: string): RegExp {
  const bytes = Buffer.from(value);
  const spellings = [0, 1, 2].map((shift) => {
    const text = Buffer.concat([Buffer.alloc(shift), bytes]).toString('base64');
    const from = Math.ceil((shift * 8) / 6), to = Math.floor(((shift + bytes.length) * 8) / 6);
    return Array.from(text.slice(from, to), (c) => (c === '+' ? '[+-]' : c === '/' ? '[/_]' : c)).join('');
  });
  return new RegExp(spellings.join('|'));
}

interface Hunt { readonly label: string; readonly value: string; readonly forms: readonly (readonly [LeakForm, RegExp])[] }
function hunt({ label, value }: Canary): Hunt {
  if (!LABEL.test(label)) throw new RangeError('a canary label is lower-case words joined by dashes');
  if (value.length < MIN_CANARY) throw new RangeError(`canary ${label} is shorter than ${MIN_CANARY} characters: it would match by chance`);
  const json = JSON.stringify(value).slice(1, -1);
  return {
    label, value,
    forms: [
      ['raw', new RegExp(escapeRe(value))],
      ['url', urlPattern(value)],
      ...(json === value ? [] : [['json', new RegExp(escapeRe(json))] as const]),
      ['base64', base64Pattern(value)],
    ],
  };
}

export class LeakScanner {
  readonly #hunts: readonly Hunt[];
  readonly #allowed: ReadonlySet<string>;

  constructor(options: LeakScannerOptions) {
    // A scanner with nothing to look for would pass everything.
    if (options.canaries.length === 0) throw new RangeError('LeakScanner needs at least one canary');
    this.#hunts = options.canaries.map(hunt);
    const labels = new Set(this.#hunts.map((h) => h.label));
    if (labels.size !== this.#hunts.length) throw new RangeError('two canaries share a label');
    this.#allowed = new Set((options.allow ?? []).map((a) => {
      if (!labels.has(a.label)) throw new RangeError(`allowance for ${JSON.stringify(a.label)}: no such canary`);
      if (a.reason.trim().length < MIN_REASON) throw new RangeError(`allowance for ${a.label}: say why in ${MIN_REASON} characters or more`);
      return JSON.stringify([a.label, a.surface, a.source]);
    }));
  }

  /** One hit per canary and form in `text`, at its first line. */
  scanText(text: string, surface: LeakSurface, source: string): LeakHit[] {
    const hits: LeakHit[] = [];
    for (const { label, value, forms } of this.#hunts) {
      if (this.#allowed.has(JSON.stringify([label, surface, source]))) continue;
      for (const [form, pattern] of forms) {
        // The url pattern also matches the value as written: look past those, or an encoded copy hides behind a raw one.
        const seen = form === 'url' ? text.replaceAll(value, (v) => ' '.repeat(v.length)) : text;
        const at = seen.search(pattern);
        if (at >= 0) hits.push({ label, surface, source, form, line: text.slice(0, at).split('\n').length });
      }
    }
    return hits;
  }

  scanResponse(response: ScannedResponse, source: string): LeakHit[] {
    const body = typeof response.body === 'string' ? response.body : Buffer.from(response.body).toString('utf8');
    const headers = Object.entries(response.headers ?? {}).flatMap(([name, value]) => [value ?? []].flat().map((v) => `${name}: ${v}`));
    return [...this.scanText(body, 'body', source), ...this.scanText(headers.join('\n'), 'header', source)];
  }

  /** Pass everything the process wrote, joined: a secret split over two chunks is in neither. */
  scanOutput(output: { readonly stdout: string; readonly stderr: string }, source: string): LeakHit[] {
    return [...this.scanText(output.stdout, 'stdout', source), ...this.scanText(output.stderr, 'stderr', source)];
  }

  scanLog(lines: readonly string[], source: string): LeakHit[] {
    return this.scanText(lines.join('\n'), 'log', source);
  }
}

/** One line per hit for a failure message. */
export const describeLeaks = (hits: readonly LeakHit[]): string =>
  hits.map((h) => `${h.source} ${h.surface}:${h.line} leaks canary ${h.label} (${h.form})`).join('\n');
