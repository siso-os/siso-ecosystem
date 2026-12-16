// The lifecycle frontmatter a doc in the inbox carries: a leading `---` block of `key: value`, `key: [a, b]` or a
// `key:` followed by `  - item` lines. Each key keeps the 1-based line it sits on, so a finding can point at it.
export interface Field { readonly value: string | readonly string[]; readonly line: number }
export type Frontmatter = ReadonlyMap<string, Field>;

const unquote = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, '$2');

/** The frontmatter block, or null when the file does not open with one (or never closes it). */
export function parseFrontmatter(text: string): Frontmatter | null {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return null;
  const out = new Map<string, Field>();
  let open: { key: string; line: number; items: string[] } | null = null;
  const flush = (): void => {
    if (open) out.set(open.key, { value: open.items, line: open.line });
    open = null;
  };
  for (let i = 1; i < end; i++) {
    const l = lines[i] ?? '';
    const item = /^\s+-\s*(.*)$/.exec(l);
    if (item && open) {
      open.items.push(unquote(item[1] ?? ''));
      continue;
    }
    flush();
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(l);
    if (!kv) continue;
    const key = kv[1] ?? '', raw = (kv[2] ?? '').trim();
    if (raw === '') open = { key, line: i + 1, items: [] };
    else if (raw.startsWith('[') && raw.endsWith(']')) out.set(key, { value: raw.slice(1, -1).split(',').map(unquote).filter(Boolean), line: i + 1 });
    else out.set(key, { value: unquote(raw), line: i + 1 });
  }
  flush();
  return out;
}

export const scalar = (fm: Frontmatter, key: string): string => {
  const v = fm.get(key)?.value;
  return typeof v === 'string' ? v : '';
};
export const list = (fm: Frontmatter, key: string): readonly string[] => {
  const v = fm.get(key)?.value;
  return v === undefined ? [] : typeof v === 'string' ? (v ? [v] : []) : v;
};
