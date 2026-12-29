// SPDX-License-Identifier: MIT
// A route that changes something, or shows something private, and never asks who is calling.
// Guards count where they really work: on the route, on its router before it, where the router is mounted, or in the handler.
// `const session = await getSession()` that nothing looks at is no guard, and neither is a `requireAuth` of this repo that refuses nobody.
import type { Route } from './routes.ts';
import { findRoutes, handlerOf, SERVER_NAME } from './routes.ts';
import type { CheckResult, Finding, Range, Repo, Source } from './source.ts';
import { closing, follow, functionAround, imported, literal, local, parts, property, segments } from './source.ts';

const CHANGES = /^(?:POST|PUT|PATCH|DELETE|ALL)$/;
const PRIVATE = new RegExp(
  '^(?:admin|internal|users?|customers?|clients?|accounts?|billing|invoices?|payments?|payouts?|payroll|salar(?:y|ies)|exports?' +
    '|settings|secrets?|tokens?|logs|audit|orders|employees?|staff|patients?|debug|env)$',
);
const ENTRY =
  /^(?:login|logout|log-?in|log-?out|signin|sign-in|signout|sign-out|signup|sign-up|register|forgot-password|reset-password|verify-email|refresh|callback)$/;
/** Under `/auth` these come before anybody is signed in, and carry a proof of their own. */
const BEFORE = /^(?:setup|verify|confirm|magic-link|otp|challenge|exchange|token|sso)$/;
const WHOLE = /^(?:health|healthz|livez|readyz|ready|live|ping|status|version|public|robots\.txt|favicon\.ico)$/;
export const WEBHOOK_PATH = /(?:^|\/)(?:[\w-]*webhooks?|hooks?|callbacks?)(?:\/|$)|(?:^|\/)in\/[\w-]+\/?$/i;
const PUBLIC_NOTE = /\/[/*]\s*security-os:\s*public-route\b/;

/** `/health`, `/login`, `/auth/sign-up`, `/public/…`. `/users/7/status` and `/public-orders` are none of them. */
function isPublicPath(path: string): boolean {
  const all = segments(path),
    [first = '', ...rest] = all;
  if (first === 'public') return true;
  if (rest.length === 0) return WHOLE.test(first) || ENTRY.test(first);
  const under = /^(?:auth|account|users?|sessions?)$/.test(first) ? rest : all;
  return under.length === 1 && (ENTRY.test(under[0] ?? '') || (first === 'auth' && BEFORE.test(under[0] ?? '')));
}

const SUBJECT =
  'auth\\w*|user|session|log(?:ged)?_?in|sign(?:ed)?_?in|role|permissions?|capabilit(?:y|ies)|access|tenant' +
  '|admin|owner|member|staff|token|jwt|bearer|api_?key' +
  '|principal|actor|identity|scope|org|signature|credentials?|secret';
/** A name that promises to refuse: requireUser, assertCapability, withAuth, authorize. Not requireUserInput or ensureUserExists. */
const ENFORCES = new RegExp(
  String.raw`(?:^|\.)(?:(?:require|ensure|assert|enforce|must_?(?:be|have)|with|guard|expect|only|restrict_?to)_?(?:\w*_)?(?:\w*?)(?:${SUBJECT})\w*` +
    String.raw`|(?:check|verify)_?\w*?(?:auth|session|permission|capabilit|access|token|jwt|bearer|api_?key|signature` +
    String.raw`|tenant|secret|owner)\w*|authori[sz]e\w*|authenticate\w*|protect(?:ed)?(?:Route)?` +
    String.raw`|(?:auth|jwt|session|tenant|admin|access|role|permission|capability)_?(?:guard|required|middleware|gate` +
    String.raw`|only)|(?:is|ensure)_?(?:authenticated|authori[sz]ed|admin|logged_?in|signed_?in)` +
    String.raw`|(?:bearer|basic)_?auth|jwt|guard|can)$`,
  'i',
);
const NO_GUARD = /^(?:require)$|exists|input|schema|body|payload|params|optional|maybe|unauth|noauth|skip|csrf|authors?(?![iI])|limit|email$/i;
const STRONG_NO = /\b40[13]\b|unauthori[sz]ed|unauthenticated|forbidden|access.?denied|\bredirect\s*\([^)]*(?:login|sign-?in)/i;
const WEAK_NO = /\bthrow\b|\breturn\s+(?:false|null)\b|\bnotFound\s*\(|\bredirect\s*\(|\breject\s*\(|\bfail\s*\(/;
const WIDE = new RegExp(
  String.raw`(?:\b(?:${SUBJECT}|authorization|cookie|me|who|caller|viewer|claims|can|allowed|key)\b` +
    String.raw`|!\s*(?:await\s+)?[\w.]+\(\s*(?:c|ctx|req|request)\b)`,
  'i',
);
const ASKED = new RegExp(
  String.raw`\b(?:const|let|var)\s+(?:\{([^}]*)\}|\[([^\]]*)\]|([\w$]+))\s*(?::[^=;]+)?=\s*(?:await\s+)?[^` +
    String.raw`;\n]*?(?:auth|session|currentUser|getUser|principal|actor|identity|verifyToken|jwt` +
    String.raw`|claims)\w*(?:\.\w+)*\s*(?:<[^()]*>)?\(`,
  'gi',
);

const HANDS_REQUEST = /(?<![\w$.])((?:[\w$]+\.)*[\w$]+)\s*\(\s*(?:c|ctx|context|req|request|event|headers)(?:\.\w+)*\s*[,)]/g;

/** Something here refuses a caller that it does not know: `if (!session) return 401`, or a call that promises to. */
function refusesStrangers(all: Repo, src: Source, range: Range, hops = 3): boolean {
  const code = src.code.slice(range.from, range.to);
  for (const m of code.matchAll(/(?<![\w$.])((?:[\w$]+\.)*[\w$]+)\s*(?:<[^()<>]*>)?\s*\(/g)) {
    if (
      !/^(?:function|if|while|for|switch|catch|return)$/.test(m[1] ?? '') &&
      !/\bfunction\s*$/.test(code.slice(Math.max(0, m.index - 12), m.index)) &&
      keepsOut(all, src, m[1] ?? '', hops) &&
      !(isQuestion(m[1] ?? '') && !asksInIf(code, m.index))
    )
      return true;
  }
  // `const who = caller(c); if (who instanceof Response) return who`: a helper of ours that gets the request, and refuses
  for (const m of hops > 0 ? code.matchAll(HANDS_REQUEST) : []) {
    const found = follow(all, src, m[1] ?? '');
    if (
      found &&
      !(found.src === src && found.range.from <= range.from && found.range.to >= range.to) &&
      refusesStrangers(all, found.src, found.range, hops - 1)
    )
      return true;
  }
  const names = [...code.matchAll(ASKED)]
    .flatMap((m) =>
      (m[1] ?? m[2] ?? m[3] ?? '').split(',').map(
        (n) =>
          n
            .trim()
            .split(/\s*:\s*/)
            .at(-1) ?? '',
      ),
    )
    .filter((n) => /^[\w$]+$/.test(n));
  const own = names.length ? new RegExp(String.raw`(?<![\w$.])(?:${names.map((n) => n.replaceAll('$', String.raw`\$`)).join('|')})(?![\w$])`) : null;
  for (const m of code.matchAll(/(?<![\w$.])if\s*\(/g)) {
    const open = range.from + m.index + m[0].length - 1,
      close = closing(src.code, open),
      asks = src.said.slice(open + 1, close);
    const block = /^\s*\{/.exec(src.code.slice(close + 1, close + 100));
    const end = block ? closing(src.code, close + block[0].length) : close + 1 + (/^\s*[^;\n]*/.exec(src.code.slice(close + 1))?.[0].length ?? 0);
    const then = src.said.slice(close + 1, end + 1);
    if (WIDE.test(asks) && STRONG_NO.test(then)) return true;
    if (own?.test(asks) && WEAK_NO.test(then)) return true;
  }
  // `host.user(c) ?? c.json({ … }, 401)`
  return /\?\?\s*(?:unauthori[sz]ed|forbidden)\s*\(|(?:\?\?|\|\|)\s*[\w$.]+\([^;\n]*\b40[13]\b/i.test(code);
}

const isQuestion = (name: string): boolean => /(?:^|\.)(?:can|is_?\w+|check\w*|verify\w*)$/i.test(name);
/** `if (!can(user, 'x'))` acts on the answer. `can(user, 'x');` does not. A `check…` that throws is followed when it is ours. */
const asksInIf = (code: string, at: number): boolean =>
  !/(?:^|[;{}])\s*(?:await\s+)?$/.test(code.slice(Math.max(0, at - 60), at)) ||
  /(?:^|\.)(?:check|verify)\w*$/i.test(/[\w$.]+/.exec(code.slice(at))?.[0] ?? '');

/** A name that promises to keep strangers out. When it is ours, its code has to hold the promise. */
function keepsOut(all: Repo, src: Source, name: string, hops: number): boolean {
  if (!ENFORCES.test(name) || NO_GUARD.test(name)) return false;
  const found = hops > 0 ? follow(all, src, name) : null;
  if (!found) return hops > 0;
  const said = found.src.said.slice(found.range.from, found.range.to);
  return (
    STRONG_NO.test(said) ||
    WEAK_NO.test(said) ||
    refusesStrangers(all, found.src, found.range, hops - 1) ||
    leansOnPackage(all, found.src, found.range)
  );
}

/** `const requireAuth = jwt({ secret })`: the work is done by a package. */
function leansOnPackage(all: Repo, src: Source, range: Range): boolean {
  const name = /^(?:await\s+)?([\w$]+(?:\.[\w$]+)*)\s*\(/.exec(src.code.slice(range.from, range.to))?.[1] ?? '';
  const spec = imported(src, name.split('.')[0] ?? '');
  return spec !== null && all.resolve(src.path, spec.from) === null && /auth|jwt|session|passport|clerk|guard/i.test(`${name} ${spec.from}`);
}

/** Middleware: a name, a call that makes one, a list of them, Fastify's options, or a function written on the spot. */
function isGuard(all: Repo, src: Source, range: Range, hops = 3): boolean {
  const code = src.code.slice(range.from, range.to),
    first = code[0] ?? '';
  if (first === '[') return parts(src.code, range.from).list.some((one) => isGuard(all, src, one));
  if (first === '{') {
    const hook = property(src, range.from, /^(?:preHandler|onRequest|preValidation|beforeHandle|middlewares?|before|use)$/);
    if (hook) return isGuard(all, src, hook);
    const said = property(
      src,
      range.from,
      /^(?:auth|guards?|capability|capabilities|permissions?|requires?|access|security|roles?|who|caps|scopes?|policy)$/,
    );
    if (said === null)
      return parts(src.code, range.from).list.some((one) => {
        // `{ method, path, ...forStaff }`
        const more = src.code.startsWith('...', one.from) ? local(src, src.code.slice(one.from + 3, one.to).trim()) : null;
        return more !== null && src.code[more.from] === '{' && isGuard(all, src, more);
      });
    return !/^(?:false|null|undefined|\[\s*\]|(['"])(?:none|public|anonymous|any(?:one|body)?|every(?:one|body)|\*)\1)$/.test(
      src.said.slice(said.from, said.to),
    );
  }
  const name = /^(?:await\s+)?((?:[\w$]+\.)*[\w$]+)\s*(?:$|\(|<)/.exec(code)?.[1];
  if (name !== undefined && !/^(?:async|function)$/.test(name)) {
    if (ENFORCES.test(name) || hops === 0) return keepsOut(all, src, name, hops);
    const found = follow(all, src, name); // `const manage = requireCapability('chat:manage')`, `onlyStaff`
    return (
      found !== null &&
      (/^[\w$.]+$/.test(code) && /^[\w$.]+\s*\(/.test(found.src.code.slice(found.range.from, found.range.to))
        ? isGuard(all, found.src, found.range, hops - 1)
        : refusesStrangers(all, found.src, found.range, hops - 1))
    );
  }
  return refusesStrangers(all, src, range);
}

/** `const handle = rows[key]` in a function that has refused strangers. */
function guardedLookup(all: Repo, { src, table }: Route): boolean {
  if (table === undefined) return false;
  return [...src.code.matchAll(/(?<![\w$.])([\w$]+)\s*(?:\?\.)?\[/g)]
    .filter((m) => m[1] === table)
    .some((m) => refusesStrangers(all, src, functionAround(src.code, m.index)));
}

const covers = (prefix: string, path: string): boolean => {
  const bare = prefix.replace(/\/?\*.*$/, '').replace(/\/$/, '');
  return bare === '' || path === bare || path.startsWith(`${bare}/`);
};

const calledIn = (src: Source, range: Range): string => /^(?:await\s+)?([\w$]+)\s*\(/.exec(src.code.slice(range.from, range.to))?.[1] ?? '';

/** The paths that a function of ours guards on the router it is given, or on the one it gives back. */
function guardsPut(all: Repo, src: Source, name: string): readonly string[] {
  const found = name === '' ? null : follow(all, src, name);
  if (!found) return [];
  return [...found.src.code.slice(found.range.from, found.range.to).matchAll(/(?<![\w$])[\w$]+\s*\.\s*use\s*\(/g)].flatMap((m) => {
    const { list } = parts(found.src.code, found.range.from + m.index + m[0].length - 1),
      path = list[0] ? literal(found.src, list[0]) : null;
    return list.slice(path === null ? 0 : 1).some((one) => isGuard(all, found.src, one)) ? [path ?? ''] : [];
  });
}

/** `router.use(requireAuth)` and `app.addHook('onRequest', …)` that stand before the route, for its path. */
function guardedAbove(all: Repo, route: Route): boolean {
  const { src, on, at } = route;
  if (on === null) return false;
  for (const m of src.code.slice(0, at).matchAll(/(?<![\w$])((?:[\w$]+\.)*[\w$]+)\s*\.\s*(use|addHook|onBeforeHandle|all)\s*\(/g)) {
    if (m[1] !== on) continue;
    const { list } = parts(src.code, m.index + m[0].length - 1),
      path = list[0] ? literal(src, list[0]) : null;
    if (m[2] === 'addHook' ? !/^(?:onRequest|preHandler|preValidation|preParsing)$/.test(path ?? '') : path !== null && !covers(path, route.path))
      continue;
    if (list.slice(path === null ? 0 : 1).some((one) => isGuard(all, src, one))) return true;
  }
  const given = local(src, on),
    helpers = [...src.code.slice(0, at).matchAll(/(?<![\w$.])([\w$]+)\s*\(\s*([\w$]+)\s*[,)]/g)].filter((m) => m[2] === on).map((m) => m[1] ?? '');
  return [...(given ? [calledIn(src, given)] : []), ...helpers].some((name) => guardsPut(all, src, name).some((p) => covers(p, route.path)));
}

/** The routes inside one function, or on one router, that a guard elsewhere stands in front of, for paths under `prefix`. */
interface Zone {
  readonly file: string;
  readonly range: Range | null;
  readonly on: string | null;
  readonly prefix: string;
}
type Place = Omit<Zone, 'prefix'>;

const holds = (z: Place, file: string, at: number, on: string | null): boolean =>
  z.file === file && (z.range ? at >= z.range.from && at <= z.range.to : on !== null && z.on === on);

/** What a mounted name is: a function that puts routes on the router it gets, or a router with routes of its own. */
function placeOf(all: Repo, src: Source, name: string): Place | null {
  const found = follow(all, src, name);
  if (!found) return null;
  const code = found.src.code.slice(found.range.from, found.range.to),
    file = found.src.path;
  if (/^(?:async\s+)?function\b|^(?:async\s*)?\([^]*?=>/.test(code)) return { file, range: found.range, on: null };
  const on = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]+)?=\s*$/.exec(
    found.src.code.slice(Math.max(0, found.range.from - 200), found.range.from),
  )?.[1];
  return on === undefined ? null : { file, range: null, on };
}

/** `app.use('/api', requireAuth, orders)`, or `app.use('*', requireAuth)` and then `mountOrders(app)`. What is covered covers what it mounts in turn. */
function guardedMounts(all: Repo): readonly Zone[] {
  const out: Zone[] = [],
    later: { readonly file: string; readonly at: number; readonly on: string; readonly to: Place }[] = [];
  for (const src of all.sources(/\.\s*(?:use|route|register|addHook)\s*\(|\b\w+\(\s*(?:app|router|server|fastify|hono|\w+(?:App|Router))\b/)) {
    const guards: { readonly on: string; readonly path: string }[] = [],
      made = new Set<string>();
    for (const m of src.code.matchAll(/(?<![\w$])((?:[\w$]+\.)*?[\w$]+)\s*\.\s*(use|route|register|addHook)\s*\(|(?<![\w$.])([\w$]+)\s*\(/g)) {
      const open = m.index + m[0].length - 1,
        name = m[3];
      if (name !== undefined) {
        // `mountOrders(app, db)`
        const router = /^\s*([\w$]+)\s*[,)]/.exec(src.code.slice(open + 1, open + 80))?.[1];
        if (router === undefined || !SERVER_NAME.test(router) || /\bfunction\s+$/.test(src.code.slice(Math.max(0, m.index - 12), m.index))) continue;
        if (!made.has(router)) {
          made.add(router);
          const from = local(src, router);
          if (from) for (const path of guardsPut(all, src, calledIn(src, from))) guards.push({ on: router, path });
        }
        const to = placeOf(all, src, name),
          before = guards.filter((g) => g.on === router);
        if (to) {
          out.push(...before.map((g) => ({ ...to, prefix: g.path })));
          later.push({ file: src.path, at: m.index, on: router, to });
        }
        for (const path of guardsPut(all, src, name)) guards.push({ on: router, path }); // `addSession(app)`
        continue;
      }
      const on = m[1] ?? '',
        { list } = parts(src.code, open),
        path = list[0] ? literal(src, list[0]) : null,
        rest = path === null ? list : list.slice(1);
      const at = m[2] === 'addHook' ? '' : (path ?? ''),
        here = rest.some((one) => isGuard(all, src, one)),
        safe = here || guards.some((g) => g.on === on && covers(g.path, at === '' ? '/' : at));
      for (const one of rest) {
        const said = /^[\w$]+(?:\.[\w$]+)*/.exec(src.code.slice(one.from, one.to))?.[0],
          to = said === undefined || m[2] === 'addHook' ? null : placeOf(all, src, said.replace(/\.routes$/, ''));
        if (!to) continue;
        if (safe) out.push({ ...to, prefix: '' });
        later.push({ file: src.path, at: m.index, on, to });
      }
      if (here) guards.push({ on, path: at });
    }
  }
  for (let before = -1; before !== out.length;) {
    before = out.length;
    for (const { file, at, on, to } of later) {
      for (const z of out.filter((one) => holds(one, file, at, on))) {
        if (!out.some((o) => o.file === to.file && o.on === to.on && o.range?.from === to.range?.from && o.prefix === z.prefix))
          out.push({ ...to, prefix: z.prefix });
      }
    }
  }
  return out;
}

/** Next.js: `middleware.ts` (or `proxy.ts`) that refuses, for the paths its `matcher` names. */
function guardedByNext(all: Repo, route: Route): boolean {
  const app = /^(.*?)(?:src\/)?(?:app|pages)\//.exec(route.src.path)?.[1];
  if (app === undefined || route.on !== null) return false;
  return ['middleware.ts', 'src/middleware.ts', 'proxy.ts', 'src/proxy.ts', 'middleware.js'].some((name) => {
    const src = all.source(app + name);
    if (!src || !refusesStrangers(all, src, { from: 0, to: src.code.length })) return false;
    // If middleware branches on explicit pathname prefixes (e.g. pathname.startsWith('/dashboard')), only those prefixes are guarded.
    const scoped = [...src.said.matchAll(/\bpathname\s*(?:\.\s*startsWith\s*\(\s*|===?\s*)(['"`])(\/[^'"`\n]*)\1/g)].map((m) => m[2] ?? '');
    if (scoped.length > 0 && !scoped.some((prefix) => covers(prefix, route.path))) return false;
    const open = /\bmatcher\s*:\s*/.exec(src.code);
    if (!open) return true;
    const from = open.index + open[0].length,
      said = src.said.slice(from, src.code[from] === '[' ? closing(src.code, from) : from + 200);
    return [...said.matchAll(/(['"`])(\/[^'"`\n]*)\1/g)].some((m) => {
      const not = /\(\?!([^)]*)/.exec(m[2] ?? '')?.[1];
      return not === undefined
        ? covers((m[2] ?? '').replace(/[:(].*$/, '*'), route.path)
        : !not.split('|').some((p) => p !== '' && route.path.startsWith(`/${p}`));
    });
  });
}

const isNoted = ({ src, at }: Route): boolean => {
  const line = src.text.lastIndexOf('\n', at) + 1,
    end = src.text.indexOf('\n', at),
    above = src.text.slice(0, line).trimEnd().split('\n').at(-1) ?? '';
  return PUBLIC_NOTE.test(src.text.slice(line, end < 0 ? src.text.length : end)) || (/^\s*\/[/*]/.test(above) && PUBLIC_NOTE.test(above));
};

export function checkUnguardedRoutes(all: Repo, routes: readonly Route[] = findRoutes(all)): CheckResult {
  const mounted = guardedMounts(all),
    findings: Finding[] = [];
  let seen = 0;
  for (const route of routes) {
    const { src, method, path, handler } = route,
      changes = CHANGES.test(method);
    if (!changes && !segments(path).some((s) => PRIVATE.test(s))) continue;
    // Only defer inbound POST/PUT webhook handlers that actually read a body to webhook-sig;
    // DELETE/PATCH management routes (e.g. DELETE /webhooks/:id) and non-body handlers still need auth here.
    const found = handlerOf(all, src, handler);
    const handlerCode = found ? found.src.code.slice(found.range.from, found.range.to) : src.code.slice(handler.from, handler.to);
    const readsBody = /\b(?:body|rawBody|readBody|getRawBody|bodyText|json|text|arrayBuffer|formData|parseBody|payload)\b/.test(handlerCode);
    if ((method === 'POST' || method === 'PUT') && WEBHOOK_PATH.test(path) && readsBody) continue;
    seen++;
    if (isPublicPath(path) || isNoted(route) || mounted.some((z) => holds(z, src.path, route.at, route.on) && covers(z.prefix, path))) continue;
    if (!changes && /\bsendFile\b|\bserveStatic\b/.test(src.code.slice(handler.from, handler.to))) continue; // the shell of a page
    if (route.before.some((one) => isGuard(all, src, one))) continue;
    if (guardedAbove(all, route) || guardedByNext(all, route) || guardedLookup(all, route)) continue;
    const written = src.code.slice(handler.from, handler.to),
      wrapper = /^((?:[\w$]+\.)*[\w$]+)\s*(?:<[^()]*>)?\(/.exec(written)?.[1];
    if (wrapper !== undefined && wrapper !== 'async' && wrapper !== 'function' && keepsOut(all, src, wrapper, 3)) continue; // withAuth(async (req) => …)
    if (found && refusesStrangers(all, found.src, found.range)) continue;
    findings.push({
      rule: 'unguarded-route',
      file: src.path,
      line: src.lineOf(route.at),
      message: `${method} ${path} ${changes ? 'changes something' : 'shows private data'}, and nothing asks who is calling`,
      fix:
        'Put a guard on the route or its router (`requireCapability(…)`), or refuse in the handler when there is no session. ' +
        'If anybody may call it, say so above it: `// security-os: public-route`.',
    });
  }
  return { check: 'unguarded-routes', seen, findings };
}
