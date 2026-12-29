// SPDX-License-Identifier: MIT
// What a server tells the browser: who may read its answers, what a session cookie may do, which code runs, who may frame it.
import type { CheckResult, Finding, Range, Repo, Source } from './source.ts';
import { closing, literal, local, parts, property } from './source.ts';

const ABOUT = /cookie|cors|access-control-allow|content-security-policy|script-?src|default-?src|text\/html|\.html\s*\(/i;
const SESSION = /^(?!.*(?:csrf|xsrf))(?:.*[_.-])?(?:sess(?:ion)?(?:_?id)?|sid|auth\w*|\w*token|jwt|remember(?:_?me)?|login|access|refresh)$|session/i;
type Add = (rule: string, at: number, message: string, fix: string) => void;

/** Where the string or template that opens at `at` closes. */
function quoteEnd(code: string, at: number): number {
  const quote = code[at] ?? '';
  for (let i = at + 1; i < code.length; i++) {
    if (code[i] === quote) return i;
    if (quote === '`' && code[i] === '{') {
      for (let depth = 1; depth > 0 && ++i < code.length;) {
        const c = code[i] ?? '';
        if ('\'"`'.includes(c)) i = quoteEnd(code, i);
        else if (c === '{') depth++;
        else if (c === '}') depth--;
      }
    }
  }
  return code.length;
}

/** Every string and template of a file. What stands in `${…}` is kept as ` ${} `: it is not this text that says it. */
function strings(src: Source): readonly { readonly at: number; readonly whole: string; readonly plain: string }[] {
  const out: { at: number; whole: string; plain: string }[] = [];
  for (let i = 0; i < src.code.length; i++) {
    if (!'\'"`'.includes(src.code[i] ?? '')) continue;
    const end = quoteEnd(src.code, i),
      whole = src.said.slice(i + 1, end);
    out.push({ at: i, whole, plain: src.code[i] === '`' ? whole.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, ' ${} ') : whole });
    i = end;
  }
  return out;
}

const valueOf = (src: Source, open: number, key: RegExp): string | null => {
  const range = property(src, open, key);
  return range ? src.said.slice(range.from, range.to).trim() : null;
};

function cors(src: Source, add: Add): number {
  let seen = 0;
  const tell = (at: number, any: string): void =>
    add(
      'cors-any-origin-with-credentials',
      at,
      `${any} may call this with the visitor's own cookies and read the answer`,
      'Name the origins that may, and keep `credentials: true` for those.',
    );
  for (const m of src.code.matchAll(/(?<![\w$.])(?:[\w$]*cors\w*)\s*\(\s*(?:[^(){}]*,\s*)?\{/gi)) {
    seen++;
    const open = m.index + m[0].length - 1,
      origin = valueOf(src, open, /^origin$/) ?? '';
    if (valueOf(src, open, /^credentials$/) !== 'true') continue;
    if (/^\[?\s*(['"`])\*\1\s*\]?$/.test(origin)) tell(m.index, 'every site');
    else if (origin === 'true' || /^\(?\s*(\w+)\s*(?:,\s*\w+\s*)?\)?\s*=>\s*\1$/.test(origin))
      tell(m.index, 'every site (its own name is sent back to it)');
  }
  // The same, header by header: `*` or reflecting `req.headers.origin` / `c.req.header('origin')` with credentials
  const CORS_ORIGIN_HDR = new RegExp(
    String.raw`(['"\`])access-control-allow-origin\1\s*[,:]\s*(?:(['"\`])\*\2` +
      String.raw`|(?:req|request|c\.req)\.(?:headers(?:\[['"\`]origin['"\`]\]|\.origin)|header\(\s*['"\`]origin['"\`]\s*\)))`,
    'gi',
  );
  for (const m of src.said.matchAll(CORS_ORIGIN_HDR)) {
    if (src.code[m.index] !== m[1]) continue;
    seen++;
    let depth = 0,
      from = 0,
      to = src.code.length;
    for (let i = m.index; i >= 0; i--) {
      const c = src.code[i] ?? '';
      if (c === '}') depth++;
      else if (c === '{' && --depth < 0) {
        from = i;
        to = closing(src.code, i);
        break;
      }
    }
    if (/(['"`])access-control-allow-credentials\1\s*[,:]\s*(?:(['"`])true\2|true\b)/i.test(src.said.slice(from, to)))
      tell(m.index, m[2] ? 'every site' : 'every site (its own Origin header is reflected back)');
  }
  return seen;
}

/** Null when some of the settings come from a place that cannot be read here. */
function missingFlags(src: Source, range: Range | undefined, hops = 2): readonly string[] | null {
  if (!range) return ['HttpOnly', 'Secure', 'SameSite'];
  if (src.code[range.from] !== '{') {
    const named = hops > 0 ? local(src, src.code.slice(range.from, range.to)) : null;
    return named ? missingFlags(src, named, hops - 1) : null;
  }
  const from = parts(src.code, range.from).list.filter((one) => src.code.startsWith('...', one.from));
  const spread = from.map((one) => missingFlags(src, { from: one.from + 3, to: one.to }, hops - 1));
  if (/^0$/.test(valueOf(src, range.from, /^(?:maxAge|max-age)$/i) ?? '') || spread.includes(null)) return null; // it takes the cookie away
  const good = (key: RegExp, flag: string): readonly string[] => {
    const value = valueOf(src, range.from, key),
      bad = flag === 'SameSite' ? value === 'false' : /^(?:false|undefined|null)$/.test(value ?? '');
    return bad || (value === null && spread.every((s) => s?.includes(flag))) ? [flag] : [];
  };
  return [...good(/^httpOnly$/i, 'HttpOnly'), ...good(/^secure$/i, 'Secure'), ...good(/^sameSite$/i, 'SameSite')];
}

const WHY: Readonly<Record<string, string>> = {
  HttpOnly: 'any script on the page can read it',
  Secure: 'it travels over plain http',
  SameSite: 'other sites can make the browser send it',
};

function cookies(src: Source, add: Add): number {
  let seen = 0;
  const tell = (at: number, name: string, missing: readonly string[]): void => {
    if (missing.length) {
      add(
        'session-cookie-flags',
        at,
        `the cookie \`${name}\` lacks ${missing.join(', ')}: ${missing.map((f) => WHY[f]).join('; ')}`,
        "Set it with `httpOnly: true, secure: true, sameSite: 'lax'` (or `strict`).",
      );
    }
  };
  for (const m of src.code.matchAll(
    new RegExp(
      String.raw`(?<![\w$])(?:[\w$]+(?:\([^()]*\))?\s*\.\s*)*(?:(?:res|reply|response|ctx|c)\s*\.\s*(?:cookie|setCookie)` +
        String.raw`|setCookie|setSignedCookie|cookies(?:\(\))?\s*\)?\s*\.\s*set|cookieStore\s*\.\s*set` +
        String.raw`|(?:cookie\s*\.\s*)?serialize(?:Cookie)?)\s*\(`,
      'g',
    ),
  )) {
    const open = m.index + m[0].length - 1,
      { list } = parts(src.code, open);
    const first = list[0],
      whole = first && src.code[first.from] === '{' && !/setCookie/.test(m[0]) ? first : null; // cookies().set({ name, value, … })
    const at = whole
      ? 0
      : list.findIndex(
          (one) => literal(src, one) !== null || /^[\w$.]*(?:COOKIE|cookieName|sessionName)[\w$]*$/.test(src.code.slice(one.from, one.to)),
        );
    const key = whole ? property(src, whole.from, /^name$/) : list[at];
    if (!key || at > 1) continue;
    const name = literal(src, key) ?? src.code.slice(key.from, key.to),
      value = whole ? null : list[at + 1];
    if (!SESSION.test(name) || (value && literal(src, value) === '') || (!whole && !value)) continue; // reading it, or taking it away
    seen++;
    const signed = /setSignedCookie/.test(m[0]) ? 1 : 0,
      missing = missingFlags(src, whole ?? list[at + 2 + signed]);
    if (missing) tell(m.index, name, missing);
  }
  for (const m of src.code.matchAll(/(?<![\w$.])(?:session|cookieSession|expressSession)\s*\(\s*\{/g)) {
    // express-session: HttpOnly unless told otherwise
    const open = m.index + m[0].length - 1;
    if (!property(src, open, /^(?:secret|keys)$/)) continue;
    seen++;
    const cookie = property(src, open, /^cookie$/),
      missing = cookie ? missingFlags(src, cookie) : ['Secure', 'SameSite'];
    const off = cookie && src.code[cookie.from] === '{' && valueOf(src, cookie.from, /^httpOnly$/) === 'false';
    if (missing)
      tell(
        m.index,
        literalName(src, open),
        missing.filter((f) => f !== 'HttpOnly' || off),
      );
  }
  if (/set-cookie/i.test(src.said)) {
    for (const { at, whole, plain } of strings(src)) {
      const name = /^\s*([\w.-]+)=(?!;)/.exec(plain)?.[1] ?? '';
      if (
        !SESSION.test(name) ||
        !/;\s*(?:path|max-age|expires|httponly|secure|samesite|domain)\b/i.test(plain) ||
        /max-age=0\b|expires=thu, 01 jan 1970/i.test(whole)
      )
        continue;
      seen++;
      // `; Path=/${flags}`: what `flags` holds is read when this file says it
      const more = [...whole.matchAll(/\$\{\s*([\w$]+)\s*\}/g)]
        .slice(0, 6)
        .flatMap((m) => {
          const range = local(src, m[1] ?? '');
          return range ? [src.said.slice(range.from, range.to)] : [];
        })
        .join(' ');
      const missing = ['HttpOnly', 'Secure', 'SameSite'].filter(
        (f) => !new RegExp(`\\b${f}\\b`, 'i').test(`${whole} ${more} ${appended(src, at + whole.length + 2)}`),
      );
      tell(at, name, missing);
    }
  }
  return seen;
}

/** `'sid=…; Path=/' + (secure ? '; Secure' : '')`: the rest of the same statement. */
const appended = (src: Source, from: number): string =>
  /^\s*\+/.test(src.code.slice(from, from + 80)) ? src.said.slice(from, from + (/^[^;]*/.exec(src.code.slice(from))?.[0].length ?? 0)) : '';

const literalName = (src: Source, open: number): string => {
  const range = property(src, open, /^name$/);
  return (range ? literal(src, range) : null) ?? 'connect.sid';
};

const ANY_HOST = /^(?:\*|https?:|https?:\/\/\*|data:|blob:(?:\*)?)$/;
const HAS_NONCE_OR_HASH = /^'(?:nonce-|sha(?:256|384|512)-)/;

/** What is wrong with the sources of a script. `strict-dynamic` makes browsers ignore the hosts beside it. */
function scriptFaults(sources: readonly string[]): readonly string[] {
  const lower = sources.map((s) => s.toLowerCase()),
    free = lower.includes("'strict-dynamic'"),
    pinned = free || lower.some((s) => HAS_NONCE_OR_HASH.test(s));
  return lower.filter((s) => s === "'unsafe-eval'" || (s === "'unsafe-inline'" && !pinned) || (!free && ANY_HOST.test(s)));
}

function policies(src: Source, add: Add): number {
  let seen = 0;
  const tell = (at: number, bad: readonly string[]): void => {
    if (bad.length)
      add(
        'csp-script-open',
        at,
        `the content security policy lets scripts run from ${bad.join(' and ')}, so one injected line is enough`,
        "Use `script-src 'self'` with a nonce or a hash for what is inline.",
      );
  };
  for (const { at, plain } of strings(src)) {
    if (!/(?:^|;|\s)(?:default-src|script-src)\s+\S/i.test(plain)) continue;
    const rules = new Map(
      plain
        .split(';')
        .map((one) => one.trim().split(/\s+/))
        .filter((w) => /^[a-z-]+$/i.test(w[0] ?? ''))
        .map((w) => [(w[0] ?? '').toLowerCase(), w.slice(1).map((s) => s.toLowerCase())]),
    );
    if (!rules.has('default-src') && !rules.has('script-src')) continue; // a sentence about it
    seen++;
    tell(at, scriptFaults(rules.get('script-src') ?? rules.get('default-src') ?? []));
  }
  for (const m of src.said.matchAll(/(['"]?)(scriptSrc|script-src|defaultSrc)\1\s*:\s*\[/g)) {
    if (src.code[m.index] === ' ') continue;
    seen++;
    const said = parts(src.code, m.index + m[0].length - 1).list.flatMap((one) => literal(src, one) ?? []);
    tell(m.index, scriptFaults(said));
  }
  return seen;
}

const FRAME = /frame-?ancestors|x-frame-options|\bhelmet\s*\(|\bsecureHeaders\s*\(|\bframeguard\b/i;
const FRAME_OFF = /\b(?:frameguard|xFrameOptions)\s*:\s*false/;
const PROXY = /(?:^|\/)(?:Caddyfile\w*|[\w.-]*nginx[\w.-]*\.conf|vercel\.json|netlify\.toml|_headers|firebase\.json|next\.config\.\w+)$/;
const LISTENS = new RegExp(
  String.raw`\b(?:createServer|createSecureServer|serve)\s*\(|\bexpress\s*\(\s*\)|\bnew\s+(?:Hono|OpenAPIHono|Elysia` +
    String.raw`|Koa)\b|\b[fF]astify\s*\(|\bBun\.serve\b|\bDeno\.serve\b`,
);
const SENDS_PAGE =
  /(['"`])content-type\1\s*[,:]\s*(['"`])text\/html|\.type\(\s*(['"`])(?:text\/)?html|\bc\.html\s*\(|\bres\.render\s*\(|\bsendFile\([^)]*\.html/i;

/** One finding for a program that sends pages and never says who may put them in a frame. */
function frames(all: Repo, sources: readonly Source[], add: (src: Source) => Add): number {
  if (all.files.some((f) => PROXY.test(f) && /frame-?ancestors|x-frame-options/i.test(all.text(f)))) return 0;
  const packages = new Set(all.files.filter((f) => f.endsWith('/package.json')).map((f) => f.slice(0, -'/package.json'.length)));
  const home = (path: string): string => {
    const above = path.split('/').slice(0, -1);
    return above.map((_, i) => above.slice(0, above.length - i).join('/')).find((dir) => packages.has(dir)) ?? '';
  };
  let seen = 0;
  const done = new Set<string>(),
    protectedHomes = new Set(
      all
        .sources(FRAME)
        .filter((s) => FRAME.test(s.said) && !FRAME_OFF.test(s.code))
        .map((s) => home(s.path)),
    );
  for (const src of sources) {
    const page = LISTENS.test(src.code) ? SENDS_PAGE.exec(src.said) : null;
    if (!page) continue;
    seen++;
    const at = home(src.path);
    if (done.has(at) || protectedHomes.has(at)) continue;
    done.add(at);
    add(src)(
      'no-frame-protection',
      page.index,
      'pages are sent without saying who may frame them, so another site can lay its own buttons over yours',
      "Send `Content-Security-Policy: frame-ancestors 'none'` (or `'self'`), or `X-Frame-Options: DENY`.",
    );
  }
  return seen;
}

export function checkSecurityHeaders(all: Repo): CheckResult {
  const findings: Finding[] = [],
    sources = all.sources(ABOUT);
  const add =
    (src: Source): Add =>
    (rule, at, message, fix) => {
      findings.push({ rule, file: src.path, line: src.lineOf(at), message, fix });
    };
  let seen = 0;
  for (const src of sources) seen += cors(src, add(src)) + cookies(src, add(src)) + policies(src, add(src));
  seen += frames(all, sources, add);
  return { check: 'security-headers', seen, findings };
}
