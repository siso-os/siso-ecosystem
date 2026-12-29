// SPDX-License-Identifier: MIT
// A webhook that believes whoever calls it. The address is open to the whole internet, so a handler that reads the body has to
// check a signature in constant time, act on the answer, and refuse a message that was already taken or is too old.
import type { Route } from './routes.ts';
import { findRoutes, handlerOf } from './routes.ts';
import type { CheckResult, Finding, Range, Repo, Source } from './source.ts';
import { follow } from './source.ts';
import { WEBHOOK_PATH } from './unguarded-routes.ts';

const READS_BODY = new RegExp(
  String.raw`\b(?:req|request|ctx|c|event|context)\b(?:\.\w+)*\.(?:body|rawBody|json|text|arrayBuffer|formData` +
    String.raw`|parseBody|payload)\b|\b(?:rawBody|readBody|getRawBody|bodyText)\b|\{[^{}]*\bbody\b[^{}]*\}\s*[,)=:]`,
);
/** These check the signature and the age of the message in one call. */
const SDK = new RegExp(
  String.raw`(?:\.|\b)(?:constructEvent(?:Async)?|verifyWebhookSignatureWithTimestamp)\s*\(` +
    String.raw`|(?:\bwebhooks?|wh|svix)\s*\.\s*unwrap\s*\(|\bnew\s+(?:\w+\.)?Webhook\s*\([^)]*\)\s*\.\s*verify\s*\(`,
  'i',
);
const NAMED = new RegExp(
  String.raw`(?<![\w$.])((?:[\w$]+\.)*(?:verify|validate|check|assert|require|is|ensure)\w*(?:signature|webhook|hmac` +
    String.raw`|mac|sig)\w*|(?:[\w$]+\.)*(?:webhooks?|wh)\.verify\w*)\s*\(`,
  'gi',
);
const CONSTANT = new RegExp(
  String.raw`\b(?:timingSafeEqual|constantTimeEqual|constantTimeCompare|safeCompare|secureCompare|verifyHmacBase64Url` +
    String.raw`|verifyCanonicalBase64UrlMac)\s*\(|\bsubtle\s*\.\s*verify\s*\(`,
);
const MAC = /\bcreateHmac\s*\(|\bsubtle\s*\.\s*sign\s*\(|\b(?:hmac|sha256Hmac)\w*\s*\(/i;
const COMPARED = /\b\w*(?:sig(?:nature)?|hmac|digest|expected|mac)\w*\s*[!=]==?|[!=]==?\s*\w*(?:sig(?:nature)?|hmac|digest|expected|mac)\w*\b/i;
/** The age of a message is compared, or its number is looked up and kept. */
const TIME = String.raw`(?:\w*(?:timestamp|tolerance|max_?age|issued_?at|sent_?at)\w*|Date\.now\s*\(|new\s+Date\b)`;
const AGE = new RegExp(String.raw`\b${TIME}[^;{}]{0,120}(?:<|(?<!=)>)|(?:<|(?<!=)>)[^;{}]{0,120}\b${TIME}`, 'i');
const ONCE = new RegExp(
  String.raw`\b(?:doOnce|createReplayLedger|idempoten\w*|replay\w*|already(?:Seen|Handled|Processed)\w*|dedup\w*` +
    String.raw`|(?:seen|processed|handled)\w*\s*\.\s*(?:has|add|get|set)|onConflict\w*|markSeen|claimEvent` +
    String.raw`|recordEvent\w*)\b|\bon\s+conflict\b|\binsert\s+or\s+ignore\b`,
  'i',
);

interface Seen {
  said: string;
  code: string;
  outside: boolean;
}

/** The handler with the code of our own functions that it calls, two calls deep: a check often lives in a helper. */
function gathered(all: Repo, src: Source, range: Range, hops = 2, done = new Set<string>()): Seen {
  const code = src.code.slice(range.from, range.to),
    own: Seen = { code, said: src.said.slice(range.from, range.to), outside: false };
  const signatures = new Set([...code.matchAll(NAMED)].map((m) => m[1] ?? ''));
  for (const m of code.matchAll(/(?<![\w$.])((?:[\w$]+\.)*[\w$]+)\s*\(/g)) {
    const name = m[1] ?? '',
      found = hops > 0 ? follow(all, src, name) : null;
    if (!found) {
      own.outside ||= signatures.has(name) && hops > 0;
      continue;
    }
    const id = `${found.src.path}:${found.range.from}`;
    if (done.has(id) || (found.src === src && found.range.from <= range.from && found.range.to >= range.to)) continue;
    done.add(id);
    const more = gathered(all, found.src, found.range, hops - 1, done);
    own.code += `\n${more.code}`;
    own.said += `\n${more.said}`;
    own.outside ||= more.outside;
  }
  return own;
}

/** `timingSafeEqual(a, b);` by itself, or assigned to a local that is never checked/returned. */
const IGNORED = /(?:^|[;{}]|\n)\s*(?:await\s+)?(?:\w+\.)*timingSafeEqual\s*\([^;]*?\)\s*(?:;|\n)/;
const ASSIGNED_TSE = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*[^;\n]*\btimingSafeEqual\s*\(/g;

function signatureUnused(code: string): boolean {
  if (IGNORED.test(code)) return true;
  for (const m of code.matchAll(ASSIGNED_TSE)) {
    const name = m[1] ?? '';
    const after = code.slice(m.index + m[0].length);
    const used = new RegExp(String.raw`(?<![\w$.])${name.replaceAll('$', String.raw`\$`)}(?![\w$])`);
    if (!used.test(after)) return true;
  }
  return false;
}

function judge({ code, said, outside }: Seen): Omit<Finding, 'file' | 'line'> | null {
  if (SDK.test(code)) return null;
  const safe = CONSTANT.test(code),
    mac = MAC.test(code);
  if (!safe && !outside) {
    return mac && COMPARED.test(code)
      ? {
          rule: 'webhook-signature-not-constant-time',
          message: 'the signature is compared with `===`, which answers sooner the earlier it differs, so it can be guessed',
          fix: 'Compare with `timingSafeEqual` over two buffers of the same length.',
        }
      : {
          rule: 'webhook-unsigned',
          message: 'reads the body and never checks who sent it: anybody can post an event here',
          fix:
            'Check the signature over the raw bytes before you read them (`constructEvent`, or an HMAC compared with' +
            ' `timingSafeEqual`), and refuse when it is wrong.',
        };
  }
  if (safe && signatureUnused(code)) {
    return {
      rule: 'webhook-signature-ignored',
      message: 'the signatures are compared and nothing is done with the answer',
      fix: 'Refuse the message with a 401 when `timingSafeEqual` returns false.',
    };
  }
  if (AGE.test(code) || ONCE.test(said)) return null;
  return {
    rule: 'webhook-no-replay-guard',
    message: 'a message that was signed once can be sent again for ever',
    fix: 'Refuse a signed timestamp that is more than five minutes old, or keep the number of each event and take it once (`doOnce`).',
  };
}

export function checkWebhookSignatures(all: Repo, routes: readonly Route[] = findRoutes(all)): CheckResult {
  const findings: Finding[] = [];
  let seen = 0;
  for (const route of routes) {
    if ((route.method !== 'POST' && route.method !== 'PUT') || !WEBHOOK_PATH.test(route.path)) continue;
    const found = handlerOf(all, route.src, route.handler),
      { src } = route;
    if (!found) continue;
    const body = gathered(all, found.src, found.range);
    for (const one of route.before) {
      // middleware may do the checking
      const more = handlerOf(all, src, one),
        part = more ? gathered(all, more.src, more.range) : null;
      const name = src.code.slice(one.from, one.to);
      body.code += `\n${part?.code ?? ''}`;
      body.said += `\n${part?.said ?? ''}`;
      body.outside ||= (part?.outside ?? false) || (!more && new RegExp(NAMED.source, 'i').test(`${name}(`));
    }
    if (!READS_BODY.test(body.code)) continue;
    seen++;
    const wrong = judge(body);
    if (wrong) findings.push({ ...wrong, message: `${route.method} ${route.path}: ${wrong.message}`, file: src.path, line: src.lineOf(route.at) });
  }
  return { check: 'webhook-sig', seen, findings };
}
