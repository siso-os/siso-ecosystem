// The server names what went wrong; the screen says what happens next. checkBoundaryRemedies proves the two agree for every kind:
//   missing      the screen has nothing for this kind, or shows the text it shows for any kind it has never heard of
//   false-retry  a kind that waits for a person, the user, security or a one-shot write says that the server will try again
//   unsafe-copy  the text shows an address, a stack trace, an HTTP code or a word from our side of the wall
import { isRecord } from '../../contract/contract.api.ts';

export const OWNER_CLASSES = ['auto-retry', 'human', 'user', 'security', 'one-shot'] as const;
/** Who ends this alert. Only `auto-retry` ends by itself. */
export type OwnerClass = (typeof OWNER_CLASSES)[number];
export interface AlertKind {
  readonly kind: string;
  readonly ownerClass: OwnerClass;
  /** `operator`: read by the people who run the system, so internal words are allowed. */
  readonly audience?: 'user' | 'operator';
}
export interface UiRemedy { readonly copy: string; readonly action?: string }
export type RemedyResolver = (kind: string) => UiRemedy | null | undefined;
export type BoundaryRule = 'empty' | 'catalog' | 'missing' | 'false-retry' | 'unsafe-copy' | 'shadow-parser';
export interface BoundaryFinding { readonly rule: BoundaryRule; readonly where: string; readonly message: string }
export interface CopyOptions {
  /** More words that are ours only: service names, queue names. */
  readonly jargon?: readonly string[];
}

/** One spelling for what reads the same: compatibility forms, curly apostrophes, zero-width characters, runs of space. */
const plain = (s: string): string => s.normalize('NFKC').replaceAll(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').replaceAll(/[\u2018\u2019]/g, "'")
  .replaceAll(/\s+/g, ' ').trim();

const RETRY_CLAIMS: readonly RegExp[] = [
  /\b(?:server|system|we|we'll|it|app)(?: will| is| are|'ll|'s|'re)? (?:\w+ )?(?:retry|retries|retrying|try(?:ing)? again|keep trying)\b/gi,
  /\b(?:retries|retry|retrying|reconnects?|reconnecting|resumes?|trying again) (?:automatically|by itself|on its own|for you|in the background)\b/gi,
  /\bautomatic(?:ally)? (?:retry|retries|retrying|try(?:ing)? again|reconnect(?:s|ing)?)\b/gi,
  /\b(?:wait|give it) (?:a|one|another|a few|a couple of) (?:minutes?|moments?|seconds?)\b/gi,
  /\b(?:nothing to do|no action (?:is )?(?:needed|required)|fix(?:es)? itself|clears? (?:by itself|on its own))\b/gi,
];
const NOT_BEFORE = /(?:\bnot|\bnever|\bcannot|n't)(?: \w+)?\s*$/i;

/** The words that promise a retry, or null. "We will not retry this" promises none. */
export function retryClaim(copy: string): string | null {
  const text = plain(copy);
  for (const re of RETRY_CLAIMS) {
    for (const m of text.matchAll(re)) {
      const denied = NOT_BEFORE.test(text.slice(0, m.index)) || /\b(?:not|never|cannot)\b|n't/i.test(m[0]);
      if (!denied) return m[0];
    }
  }
  return null;
}

const UNSAFE: readonly (readonly [string, RegExp])[] = [
  ['an address', /\b(?:https?|wss?|rtmps?|file):\/\/|\bwww\.|\blocalhost\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/i],
  ['an address', /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/\S/i],
  ['a stack trace', /\bat \S+ \(?\S+:\d+:\d+\)?|\bTraceback \(most recent|\bnode:internal\b|\b[\w./-]+\.(?:[cm]?[jt]sx?|py|go|rb):\d+/],
  ['a file path', /(?:^|[\s"'(])(?:\/(?:home|Users|var|etc|opt|srv|tmp|usr|app)\/|[A-Z]:\\)\S/],
  ['an HTTP code', /\b(?:HTTP|status|error|response)(?: code)?\s*[:#=(]?\s*[1-5]\d\d\b/i],
  ['an HTTP code', /\b[45]\d\d (?:Not Found|Forbidden|Unauthorized|Bad|Internal|Service|Gateway|Too Many)|\bBad Gateway\b|\bInternal Server Error\b/i],
  ['an error name', /\b[A-Za-z]*(?:Error|Exception):|\bE(?:CONN\w+|TIMEDOUT|PIPE|NOTFOUND|ACCES|NOENT|HOSTUNREACH)\b|\[object \w+\]|\bundefined\b|\bNaN\b/],
  ['an internal word', /\b(?:upstream|backend|web ?socket|webhook|payload|stack ?trace|stderr|stdout|daemon|cron|mutex)\b/i],
  ['an internal word', /\b(?:idempoten\w+|JSON|SQL|TCP|null|regex)\b/i],
];
const escaped = (s: string): string => s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** What a user must not read in this text; nothing when it is fine. */
export function checkUserSafeCopy(copy: string, options: CopyOptions = {}): readonly string[] {
  const text = plain(copy);
  const out = UNSAFE.flatMap(([what, re]) => { const m = re.exec(text); return m ? [`${what}: "${m[0].trim()}"`] : []; });
  for (const word of options.jargon ?? []) {
    if (word.trim() === '') continue;
    const whole = new RegExp(String.raw`(?<![\p{L}\p{N}])${escaped(plain(word))}(?![\p{L}\p{N}])`, 'iu');
    if (whole.test(text)) out.push(`an internal word: "${word}"`);
  }
  return out;
}

/** Raw errors as they reach a sanitizer. The hosts, paths and names are made up. */
export const RAW_ERRORS: readonly string[] = [
  'Error: connect ECONNREFUSED 127.0.0.1:5432',
  'TypeError: Cannot read properties of undefined\n    at send (/app/src/send.ts:12:7)',
  'HTTP 502 Bad Gateway from https://api.example.com/v1/items?id=7',
  'upstream websocket closed: status 403',
  '{"error":"payload too large","code":413}',
  'Traceback (most recent call last): File "/srv/worker.py", line 3',
];
/** Runs a sanitizer over raw errors and reports each one that comes out unsafe or empty. */
export function checkSanitizer(sanitize: (raw: string) => string, samples: readonly string[] = RAW_ERRORS, options: CopyOptions = {}): BoundaryFinding[] {
  if (samples.length === 0) return [{ rule: 'empty', where: 'sanitizer', message: 'no samples: nothing was checked' }];
  return samples.flatMap((raw, i): BoundaryFinding[] => {
    const where = `sanitizer sample ${i + 1}`, safe = sanitize(raw);
    if (plain(safe) === '') return [{ rule: 'missing', where, message: 'the user reads nothing at all' }];
    return checkUserSafeCopy(safe, options).map((leak) => ({ rule: 'unsafe-copy', where, message: `the user reads ${leak}` }));
  });
}

const PROBE = 'kind-nobody-ever-declared';
/** Text and action with the kind's own name taken out, so a default that repeats the name is still seen as the default. */
const faceOf = (r: UiRemedy, kind: string): string => JSON.stringify([r.copy, r.action ?? ''].map((s) => plain(s.replaceAll(kind, '<kind>'))));

function ask(resolve: RemedyResolver, kind: string): UiRemedy | string {
  let r: unknown;
  try { r = resolve(kind); } catch (e) { return `the resolver threw: ${e instanceof Error ? e.message : String(e)}`; }
  if (!isRecord(r) || typeof r['copy'] !== 'string' || plain(r['copy']) === '') return 'the resolver has no text for it';
  const action = r['action'];
  return typeof action === 'string' ? { copy: r['copy'], action } : { copy: r['copy'] };
}

/** Every kind of the catalog against the screen's resolver. Empty means they agree; an empty catalog is a finding, never a pass. */
export function checkBoundaryRemedies(catalog: readonly AlertKind[], resolve: RemedyResolver, options: CopyOptions = {}): BoundaryFinding[] {
  if (catalog.length === 0) return [{ rule: 'empty', where: 'catalog', message: 'no alert kinds: nothing was checked' }];
  const out: BoundaryFinding[] = [], seen = new Set<string>();
  const unknown = ask(resolve, PROBE), fallback = typeof unknown === 'string' ? null : faceOf(unknown, PROBE);
  for (const { kind, ownerClass, audience } of catalog) {
    if (kind.trim() === '' || seen.has(kind)) out.push({ rule: 'catalog', where: kind, message: 'the kind has no name, or is declared twice' });
    seen.add(kind);
    // The catalog often comes from JSON, where the type says nothing.
    if (!OWNER_CLASSES.includes(ownerClass)) out.push({ rule: 'catalog', where: kind, message: `"${ownerClass}" is not an owner class` });
    const remedy = ask(resolve, kind);
    if (typeof remedy === 'string') { out.push({ rule: 'missing', where: kind, message: remedy }); continue; }
    if (faceOf(remedy, kind) === fallback) {
      out.push({ rule: 'missing', where: kind, message: 'it shows the text for an unknown kind: give it a remedy of its own' });
    }
    const said = `${remedy.copy}. ${remedy.action ?? ''}`;
    const claim = ownerClass === 'auto-retry' ? null : retryClaim(said);
    if (claim !== null) out.push({ rule: 'false-retry', where: kind, message: `"${claim}" is shown, and nothing retries a ${ownerClass} alert` });
    if (audience !== 'operator') {
      for (const leak of checkUserSafeCopy(said, options)) out.push({ rule: 'unsafe-copy', where: kind, message: `the user reads ${leak}` });
    }
  }
  return out;
}
