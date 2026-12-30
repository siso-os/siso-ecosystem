// Use the linter's offset-preserving masks so tag-like strings and comments cannot manufacture controls.
import type { AppLawSource } from './ui-law-app.ts';

export const MARKUP_RULES = [
  'NO_RAW_STYLE_VALUE', 'CLICK_NEEDS_KEYBOARD', 'REQUIRE_ACCESSIBLE_NAME', 'NO_PHONE_OVERFLOW',
  'NO_SILENT_CATCH', 'PROTECT_CODE_CELL', 'PROTECT_APP_PAGE',
] as const;

type Rule = typeof MARKUP_RULES[number];
interface Hit { readonly offset: number; readonly rule: Rule; readonly message: string }

function tagEnd(code: string, start: number): number {
  let braces = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') braces++;
    if (code[i] === '}') braces--;
    if (code[i] === '>' && braces === 0) return i;
  }
  return code.length;
}

function attribute(tag: string, name: string): string | undefined {
  for (const m of tag.matchAll(/\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    if (m[1]?.toLowerCase() === name) return (m[2] ?? m[3] ?? m[4])?.toLowerCase();
  }
  return undefined;
}

function appPage({ path, raw }: AppLawSource, hits: Hit[]): void {
  if (!/(?:^|\/)index\.html$/i.test(path) || /(?:^|\/)(?:_archive|dist|docs|fixtures|ui-hub)\//i.test(path)) return;
  // Consume whole comments and raw text elements so examples cannot stand in for real tags.
  const tokens = /<!--[\s\S]*?-->|<(script|style|title|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  let root: number | undefined;
  let protectedRoot = false, inHead = false, meta = false;
  for (const { 0: tag, index } of raw.matchAll(tokens)) {
    if (tag.startsWith('<!--')) {
      if (/^\s*allow-translate:\s*\S/i.test(tag.slice(4, -3))) return;
    } else if (/^<html[\s>]/i.test(tag) && root === undefined) {
      root = index;
      protectedRoot = attribute(tag, 'translate') === 'no';
    } else if (/^<head[\s>]/i.test(tag)) inHead = true;
    else if (/^<(?:\/head|body)[\s>]/i.test(tag)) inHead = false;
    else if (inHead && /^<meta\s/i.test(tag) && attribute(tag, 'name') === 'google'
      && attribute(tag, 'content') === 'notranslate') meta = true;
  }
  if (!protectedRoot || !meta) hits.push({ offset: root ?? 0, rule: 'PROTECT_APP_PAGE',
    message: 'set <html translate="no"> and <meta name="google" content="notranslate"> in the head or explain <!-- allow-translate: reason -->' });
}

function controls({ codeOnly, noComments }: AppLawSource, hits: Hit[]): void {
  const labels = new Set([...noComments.matchAll(/<label\b[^>]*?\s(?:htmlFor|for)=["']([^"']+)["']/gi)].map((m) => m[1]));
  for (const m of codeOnly.matchAll(/<(div|span|img|button|input|select|textarea|td|th|code)\b/gi)) {
    const tag = m[1]?.toLowerCase();
    const offset = m.index;
    const end = tagEnd(codeOnly, offset);
    const attrs = noComments.slice(offset + m[0].length, end);
    const after = noComments.slice(end + 1);
    const hit = (rule: Rule, message: string): void => { hits.push({ offset, rule, message }); };
    if ((tag === 'div' || tag === 'span') && /\sonClick\s*=/i.test(attrs)
      && !(/\srole\s*=\s*["'](?:button|link)["']/.test(attrs) && /\stabindex\s*=\s*[{'" ]*0\b/i.test(attrs)
        && /\sonKey(?:Down|Up)\s*=/i.test(attrs))) {
      hit('CLICK_NEEDS_KEYBOARD', 'use a button or supply a role, tab stop and keyboard handler');
    }
    if (tag === 'img' && !/\salt\s*=/i.test(attrs)) hit('REQUIRE_ACCESSIBLE_NAME', 'supply alt text or alt="" for a decorative image');
    if (tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select') {
      const id = /\sid\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      const before = codeOnly.slice(0, offset);
      const labelled = /\s(?:aria-label(?:ledby)?|title)\s*=\s*(?:["']\s*[^\s"']|\{\s*[^}\s])/.test(attrs)
        || (id !== undefined && labels.has(id)) || before.lastIndexOf('<label') > before.lastIndexOf('</label>');
      const content = tag === 'button' && !attrs.endsWith('/') && /\S/.test((after.split(/<\/button\s*>/i, 1)[0] ?? '').replace(/<[^>]*>/g, ''));
      if (!labelled && !content && !/\stype=["']hidden["']/i.test(attrs)) hit('REQUIRE_ACCESSIBLE_NAME', 'supply a label or accessible name');
    }
    if (tag === 'td' || tag === 'th' || tag === 'code') {
      const text = after.split(/<\/(?:td|th|code)\s*>/i, 1)[0] ?? '';
      if ((tag === 'code' || /\b(?:sku|code)\b|(?:product|item|order)Code/i.test(text))
        && !/\btranslate\s*=\s*["']no["']/i.test(attrs + text)) hit('PROTECT_CODE_CELL', 'mark identifiers translate="no"');
    }
  }
}

const SPACE = /\b(?:margin|padding|gap|rowGap|columnGap)(?:-?(?:top|bottom|left|right|inline|block))?\s*:\s*["']?(-?[\d.]+)(?:px|r?em|\b)/gi;
const COLOUR = new RegExp(String.raw`\b(?:color|background(?:-?color)?|fill|stroke|border-?color)\s*:\s*["']?(?:(?:rgba?|hsla?|oklch|lab)\(|`
  + String.raw`(?:black|white|red|green|blue|gray|grey)\b)`, 'gi');

export function markupHits(source: AppLawSource, tokens: boolean): Hit[] {
  const { path, noComments, codeOnly } = source;
  const hits: Hit[] = [];
  const screen = /\.(?:[jt]sx|html)$/i.test(path);
  const handler = /(?:^|\/)(?:ui|web|components|pages|views|frontend)\/.*\.[jt]s$/i.test(path);
  const sheet = /\.s?css$/i.test(path);
  if (!sheet && !screen && !handler) return hits;
  appPage(source, hits);
  if (screen) controls(source, hits);
  if (!sheet) {
    for (const m of codeOnly.matchAll(/\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}|\.catch\s*\(\s*(?:\([^)]*\)|\w+)\s*=>\s*\{\s*\}/g)) {
      hits.push({ offset: m.index, rule: 'NO_SILENT_CATCH', message: 'handle or propagate the failure' });
    }
  }
  const styles = sheet || path.endsWith('.html') ? noComments : codeOnly;
  if (!tokens) {
    for (const re of [SPACE, COLOUR]) for (const m of noComments.matchAll(re)) {
      if (styles[m.index] === ' ' || Number(m[1]) === 0) continue;
      hits.push({ offset: m.index, rule: 'NO_RAW_STYLE_VALUE', message: 'use a design token for spacing or colour' });
    }
  }
  for (const m of noComments.matchAll(/(?<![-\w])((?:min-?)?width)\s*:\s*["']?(\d+(?:\.\d+)?)(px|\b)/gi)) {
    if (styles[m.index] === ' ' || Number(m[2]) <= 390 || (sheet && !m[3])) continue;
    if (sheet && /\(\s*$/.test(noComments.slice(0, m.index))) continue;
    const block = noComments.slice(noComments.lastIndexOf('{', m.index) + 1).split('}', 1)[0] ?? '';
    if (m[1]?.toLowerCase() === 'width' && /\bmax-?width\s*:\s*["']?100(?:%|vw)/i.test(block)) continue;
    hits.push({ offset: m.index, rule: 'NO_PHONE_OVERFLOW', message: 'cap the width to fit a 390px viewport' });
  }
  return hits;
}
