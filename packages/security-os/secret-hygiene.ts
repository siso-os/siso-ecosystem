// SPDX-License-Identifier: MIT
// Keys that are quietly something else than a key: a default written in the code, one key for DEV and PROD, or no key at all.
import type { CheckResult, Finding, Range, Repo, Source } from './source.ts';
import { closing, literal, local, parts } from './source.ts';

const NAMED =
  '[A-Z0-9_]*(?:SECRET|SECRET_KEY|API_KEY|APIKEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY' +
  '|ACCESS_KEY|SESSION_KEY|WEBHOOK_KEY|JWT_KEY|TOKEN|PASSWORD|PASSWD|CREDENTIALS)';
const NOT_SECRET = /PUBLIC|PUBLISHABLE|(?:^|_)(?:SITE_KEY|MAX_TOKEN|CSRF_TOKEN)$/;
const ENV = String.raw`(?:process\.env|import\.meta\.env|Bun\.env|(?<![\w$.])env)`;
const READ = new RegExp(
  String.raw`${ENV}(?:\??\.(${NAMED})\b|(?:\?\.)?\[\s*['"](${NAMED})['"]\s*\])|\bDeno\.env\.get\(\s*['"](${NAMED})['"]\s*\)`,
  'g',
);
const ABOUT = new RegExp(String.raw`(?:SECRET|KEY|TOKEN|PASSWORD|PASSWD|CREDENTIALS)\b|(?:dev|prod)\w*['"]?\s*:\s*\{`);
/** Signing, proving who somebody is, or taking money: without the key, nothing may go on. */
const USES_KEY = new RegExp(
  String.raw`(?:createHmac|createSecretKey|scryptSync|importKey|\.sign|\.verify|constructEvent(?:Async)?` +
    String.raw`|timingSafeEqual|new\s+Stripe|betterAuth|sealData|encrypt|decrypt)\s*\($`,
);
const REFUSES = new RegExp(
  String.raw`\bthrow\b|process\.exit|\b(?:40[13]|50[0-3])\b|\breturn\s+(?:false|null)\b|unauthori[sz]ed|forbidden` +
    String.raw`|\breject\s*\(|\bfail\w*\s*\(|\binvariant\s*\(|\bassert\w*\s*\(`,
  'i',
);
const GOES_ON = new RegExp(
  String.raw`\breturn\s+(?:true\b|(?:await\s+)?(?:NextResponse\.)?next\s*\(|\{\s*(?:ok|valid|verified|success)\s*:\s*true)` +
    String.raw`|^\s*\{?\s*(?:return\s+)?(?:NextResponse\.)?next\s*\(\s*\)`,
);

const nameOf = (m: RegExpMatchArray | RegExpExecArray): string => m[1] ?? m[2] ?? m[3] ?? '';

function defaults(src: Source, add: Add): number {
  let seen = 0;
  for (const m of src.said.matchAll(READ)) {
    const name = nameOf(m);
    if (src.code[m.index] === ' ' || NOT_SECRET.test(name)) continue;
    seen++;
    const end = m.index + m[0].length,
      other = /^\s*(?:\|\||\?\?)\s*/.exec(src.code.slice(end));
    if (other) {
      const from = end + other[0].length,
        range = { from, to: from + (/^(?:[\w$]+|(['"`])\s*\1)/.exec(src.code.slice(from))?.[0].length ?? 0) };
      const named = /^[\w$]+$/.test(src.code.slice(from, range.to)) ? local(src, src.code.slice(from, range.to)) : null;
      const value = literal(src, named ?? range);
      if (value !== null && value !== '') {
        add(
          'secret-default',
          m.index,
          `without ${name} the program runs on a key that stands in the code, where everybody can read it`,
          `Refuse to start: \`if (!process.env.${name}) throw new Error('${name} is not set')\`.`,
        );
      } else if (value === '' && USES_KEY.test(callAround(src, m.index))) emptyKey(add, m.index, name);
      continue;
    }
    // `Bearer ${process.env.CRON_SECRET}` is "Bearer undefined" while nobody has set it, and direct
    // `header !== process.env.API_KEY` passes when both sides are undefined.
    const before = src.code.slice(Math.max(0, m.index - 60), m.index),
      after = src.code.slice(end, end + 30),
      text = /\$\{\s*$/.test(before) || /\bString\(\s*$/.test(before);
    const directCmp = (/[!=]==?\s*$/.test(before) || /^\s*[!=]==?/.test(after)) && !/^\s*[!=]==?\s*(?:undefined|null|['"`]{2})\b/.test(after);
    if ((text || directCmp) && !askedFor(src, name)) emptyKey(add, m.index, name);
    else if (text && USES_KEY.test(callAround(src, m.index)) && !askedFor(src, name)) emptyKey(add, m.index, name);
  }
  for (const m of src.said.matchAll(new RegExp(String.raw`\{([^{}]*)\}\s*=\s*${ENV}(?![\w$.\[])`, 'g'))) {
    for (const one of (m[1] ?? '').matchAll(new RegExp(String.raw`\b(${NAMED})\s*(?::\s*\w+\s*)?=\s*(['"\`])[^'"\`\n]+\2`, 'g'))) {
      const name = one[1] ?? '';
      if (!NOT_SECRET.test(name))
        add(
          'secret-default',
          m.index + 1 + one.index,
          `without ${name} the program runs on a key that stands in the code`,
          `Refuse to start when ${name} is not set.`,
        );
    }
  }
  for (const m of src.said.matchAll(
    new RegExp(String.raw`\b(${NAMED})\s*:\s*(?:z|v|t|s|yup|joi|Joi)\b[^,\n]*?\.default\(\s*(['"\`])[^'"\`\n]+\2`, 'g'),
  )) {
    const name = m[1] ?? '';
    if (src.code[m.index] !== ' ' && !NOT_SECRET.test(name))
      add(
        'secret-default',
        m.index,
        `the settings give ${name} a value that stands in the code`,
        'Take the `.default(…)` away, so that a missing key stops the start.',
      );
  }
  return seen;
}

type Add = (rule: string, at: number, message: string, fix: string) => void;

const emptyKey = (add: Add, at: number, name: string): void =>
  add(
    'secret-unset-accepted',
    at,
    `while ${name} is not set, the key is an empty or known text ("", "undefined") that a stranger can use too`,
    `Refuse when ${name} is not set, before anything is signed or compared with it.`,
  );

/** The call whose arguments hold `at`, up to its bracket. */
function callAround(src: Source, at: number): string {
  let depth = 0;
  for (let i = at - 1; i >= Math.max(0, at - 400); i--) {
    const c = src.code[i] ?? '';
    if (c === ')' || c === ']') depth++;
    else if (c === '(' && depth-- === 0) return src.code.slice(Math.max(0, i - 40), i + 1);
    else if (c === '[') depth--;
    else if (c === ';') return '';
  }
  return '';
}

/** Something in the file stops when it is missing: `if (!process.env.X) throw`, `requireEnv('X')`. */
function askedFor(src: Source, name: string): boolean {
  return new RegExp(
    String.raw`!\s*(?:[\w$]+\.)*(?:env\??\.)?${name}\b|\b(?:require|must|need|assert|get)\w*\(\s*['"]${name}['"]|\b(?:invariant|assert\w*)\([^()]*\b${name}\b`,
  ).test(src.said);
}

/** `if (!process.env.X) return next()`: the check is left out exactly when it is needed. */
function skipped(src: Source, add: Add): void {
  for (const m of src.code.matchAll(/(?<![\w$.])if\s*\(\s*!\s*((?:[\w$]+\??\.)*[\w$]+)\s*\)/g)) {
    const said = m[1] ?? '',
      last = said.split(/\??\./).at(-1) ?? '',
      kept = local(src, said),
      from = kept ? src.said.slice(kept.from, kept.to) : '';
    const name = new RegExp(String.raw`^${NAMED}$`).test(last) ? last : nameOf(new RegExp(`^${READ.source}`).exec(from) ?? ['']);
    if (name === '' || NOT_SECRET.test(name)) continue;
    const after = m.index + m[0].length,
      block = /^\s*\{/.exec(src.code.slice(after));
    const then = block
      ? src.said.slice(after, closing(src.code, after + block[0].length - 1) + 1)
      : (/^[^;\n]*/.exec(src.said.slice(after))?.[0] ?? '');
    if (GOES_ON.test(then.trimStart()) && !REFUSES.test(then)) {
      add(
        'secret-unset-accepted',
        m.index,
        `while ${name} is not set, everybody gets through`,
        `Refuse when ${name} is not set. A check that needs a key may not pass without one.`,
      );
    }
  }
}

const DEV = /^(?:dev|development|local|staging|test)$/i,
  PROD = /^(?:prod|production|live)$/i;
const SECRET_FIELD = /(?:secret|password|passwd|private_?key|api_?key|signing_?key|encryption_?key|token|credentials?)$/i;

/** The secrets in one block of settings: what each is called, and where its value comes from. */
function secretsIn(src: Source, open: number, prefix = ''): ReadonlyMap<string, Range> {
  const out = new Map<string, Range>();
  for (const one of parts(src.code, open).list) {
    const m = /^(['"]?)([\w$-]+)\1\s*:\s*/.exec(src.said.slice(one.from, one.to));
    if (!m) continue;
    const from = one.from + m[0].length,
      key = m[2] ?? '';
    if (src.code[from] === '{') for (const [k, v] of secretsIn(src, from, `${prefix}${key}.`)) out.set(k, v);
    else if (SECRET_FIELD.test(key)) out.set(prefix + key, { from, to: one.to });
  }
  return out;
}

function shared(src: Source, add: Add): number {
  let seen = 0;
  for (const m of src.said.matchAll(/(?<![\w$])(['"]?)(prod|production|live)\1\s*:\s*\{/gi)) {
    if (src.code[m.index] === ' ') continue;
    let depth = 0,
      around = -1;
    for (let i = m.index - 1; i >= 0 && around < 0; i--) {
      const c = src.code[i] ?? '';
      if (')]}'.includes(c)) depth++;
      else if ('([{'.includes(c) && --depth < 0) around = i;
    }
    if (around < 0 || src.code[around] !== '{') continue;
    const blocks = parts(src.code, around).list.flatMap((one) => {
      const said = src.said.slice(one.from, one.to),
        key = /^(['"]?)([\w$-]+)\1\s*:\s*(?=\{)/.exec(said);
      return key ? [{ name: key[2] ?? '', secrets: secretsIn(src, one.from + key[0].length) }] : [];
    });
    const prod = blocks.find((b) => PROD.test(b.name));
    for (const dev of blocks.filter((b) => DEV.test(b.name))) {
      for (const [key, range] of prod?.secrets ?? []) {
        seen++;
        const other = dev.secrets.get(key),
          value = src.said.slice(range.from, range.to).trim();
        if (!other || value !== src.said.slice(other.from, other.to).trim() || /^(?:null|undefined|(['"`])\1)$/.test(value)) continue;
        add(
          'secret-shared-dev-prod',
          range.from,
          `\`${key}\` is the same key in ${dev.name} and ${prod?.name ?? ''}: whoever has DEV has PROD`,
          'Give each its own key, under its own name (`DEV_…`, `PROD_…`).',
        );
      }
    }
  }
  return seen;
}

/** `.env.development` and `.env.production` that lie in the repo with the same secret in both. Its value is never repeated here. */
function sharedFiles(all: Repo): CheckResult {
  const findings: Finding[] = [],
    files = all.files.filter((f) => /(?:^|\/)\.env\.[\w.]+$/.test(f) && !/example|sample|template/.test(f));
  let seen = 0;
  const read = (path: string): ReadonlyMap<string, { readonly value: string; readonly line: number }> =>
    new Map(
      all
        .text(path)
        .split('\n')
        .flatMap((line, i) => {
          const m = new RegExp(String.raw`^\s*(?:export\s+)?(${NAMED})\s*=\s*(['"]?)([^'"\n#]+)\2`).exec(line);
          return m && !NOT_SECRET.test(m[1] ?? '') ? [[m[1] ?? '', { value: (m[3] ?? '').trim(), line: i + 1 }] as const] : [];
        }),
    );
  for (const prod of files.filter((f) => /\.(?:prod|production|live)(?:\.|$)/.test(f))) {
    const dir = prod.slice(0, prod.lastIndexOf('/') + 1),
      mine = read(prod);
    for (const dev of files.filter(
      (f) => f.startsWith(dir) && !f.slice(dir.length).includes('/') && /\.(?:dev|development|local|staging|test)$/.test(f),
    )) {
      const theirs = read(dev);
      for (const [name, { value, line }] of mine) {
        seen++;
        if (value !== '' && theirs.get(name)?.value === value) {
          findings.push({
            rule: 'secret-shared-dev-prod',
            file: prod,
            line,
            message: `${name} has the same value here and in ${dev}: whoever has DEV has PROD`,
            fix: 'Make a new key for each, and change this one.',
          });
        }
      }
    }
  }
  return { check: 'secret-hygiene', seen, findings };
}

export function checkSecretHygiene(all: Repo): CheckResult {
  const files = sharedFiles(all),
    findings: Finding[] = [...files.findings];
  let { seen } = files;
  for (const src of all.sources(ABOUT)) {
    const add: Add = (rule, at, message, fix) => {
      findings.push({ rule, file: src.path, line: src.lineOf(at), message, fix });
    };
    seen += defaults(src, add) + shared(src, add);
    skipped(src, add);
  }
  return { check: 'secret-hygiene', seen, findings };
}
