// press/words: serialize Chrome's accessibility tree into stable, markup-independent lines.
// Ignores presentation wrappers so refactors that keep identical user-visible text and ARIA states produce the same words.
import { isRecord } from '../../contract/contract.api.ts';

const IGNORED_KINDS = new Set(['', 'none', 'generic', 'InlineTextBox']);
const SEMANTIC_STATES = new Set([
  'disabled',
  'checked',
  'expanded',
  'selected',
  'pressed',
  'required',
  'invalid',
  'readonly',
  'modal',
]);

const tidy = (s: string): string => s.replaceAll(/\s+/g, ' ').trim();
const rec = (v: unknown): Readonly<Record<string, unknown>> => (isRecord(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const fmtVal = (v: unknown): string =>
  (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));

/** Render Chrome's `Accessibility.getFullAXTree` nodes as normalized `depth|kind|name|states` lines. */
export function pageWords(nodes: readonly unknown[]): string {
  const byId = new Map<string, Readonly<Record<string, unknown>>>();
  for (const node of nodes) {
    const r = rec(node);
    const id = str(r['nodeId']);
    if (id !== '') byId.set(id, r);
  }
  const lines: string[] = [];
  let pendingText = '';
  const flush = (depth: number): void => {
    const cleaned = tidy(pendingText);
    if (cleaned !== '') lines.push(`${String(depth)}|text|${cleaned}`);
    pendingText = '';
  };

  const walk = (id: string, depth: number): void => {
    const n = byId.get(id);
    if (n === undefined) return;
    const kind = str(rec(n['role'])['value']);
    const children = list(n['childIds']).map((c) => str(c));
    if (kind === 'StaticText') {
      pendingText += str(rec(n['name'])['value']);
      return;
    }
    if (kind === 'LineBreak') {
      pendingText += ' ';
      return;
    }
    if (n['ignored'] === true || IGNORED_KINDS.has(kind)) {
      for (const childId of children) walk(childId, depth);
      return;
    }
    flush(depth);
    const states: string[] = [];
    for (const rawProp of list(n['properties'])) {
      const prop = rec(rawProp);
      const propName = str(prop['name']);
      const propVal = rec(prop['value'])['value'];
      if (SEMANTIC_STATES.has(propName) && propVal !== false && propVal !== undefined) {
        states.push(`${propName}=${fmtVal(propVal)}`);
      }
    }
    const rawValue = rec(n['value'])['value'];
    const parts: string[] = [String(depth), kind, tidy(str(rec(n['name'])['value']))];
    if (rawValue !== undefined) {
      parts.push(`= ${typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue)}`);
    }
    parts.push(...states.toSorted());
    lines.push(parts.join('|'));
    for (const childId of children) walk(childId, depth + 1);
    flush(depth + 1);
  };

  for (const [id, n] of byId) {
    if (!byId.has(str(n['parentId']))) walk(id, 0);
  }
  flush(0);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
