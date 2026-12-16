// anchor-lock: a lock list freezes behaviour, not only files. `frozen.lockLists` names files of `<id> <file>:<line>
// <anchor text>` lines (blank lines and `#` comments skipped). The engine already skips rewrite findings in the named
// files; this gate checks each anchor: the file must exist and must still contain the anchor text (anywhere, so an edit
// above it that shifts the line is fine). A lock list that is named but missing, or a line that does not parse, is red
// too: a lock that cannot be read must never pass as a lock that holds.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

const ID = 'anchor-lock';
const SEE = 'packages/gates/gates/anchor-lock.ts';

export interface AnchorItem { readonly id: string; readonly file: string; readonly line: number; readonly anchor: string; readonly listLine: number }

/** The items of one lock list; a line that does not parse is returned as its line number. */
export function parseLockList(text: string): { readonly items: readonly AnchorItem[]; readonly bad: readonly number[] } {
  const items: AnchorItem[] = [];
  const bad: number[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s+(\S+?):(\d+)\s+(\S.*)$/.exec(line);
    if (!m?.[1] || !m[2] || !m[3] || !m[4]) { bad.push(i + 1); continue; }
    items.push({ id: m[1], file: m[2], line: Number(m[3]), anchor: m[4], listLine: i + 1 });
  }
  return { items, bad };
}

export const anchorLock: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const findings: Finding[] = [];
    const texts = new Map<string, string | null>();
    const textOf = (file: string): string | null => {
      if (!texts.has(file)) texts.set(file, existsSync(join(ctx.root, file)) ? readFileSync(join(ctx.root, file), 'utf8') : null);
      return texts.get(file) ?? null;
    };
    let items = 0;
    let held = 0;
    for (const list of ctx.config.frozen.lockLists) {
      const body = textOf(list);
      if (body === null) {
        findings.push(find({ rule: 'anchor-lock/missing-list', file: list, line: 1, kind: 'safety', message: `the lock list ${list} named in frozen.lockLists does not exist`,
          fix: 'Restore the lock list from git; removing a lock is an owner decision made in config, not by deleting its list.' }));
        continue;
      }
      const parsed = parseLockList(body);
      for (const n of parsed.bad) {
        findings.push(find({ rule: 'anchor-lock/bad-line', file: list, line: n, kind: 'safety', message: 'not `<id> <file>:<line> <anchor text>`',
          fix: 'Write each item as `<id> <file>:<line> <anchor text>`, or comment it out with #.' }));
      }
      for (const it of parsed.items) {
        items++;
        const text = textOf(it.file);
        if (text === null) {
          findings.push(find({ rule: 'anchor-lock/missing-file', file: list, line: it.listLine, kind: 'safety', message: `${it.id}: ${it.file} is gone`,
            fix: `Restore ${it.file}: locked UI or behaviour is added beside, never removed.` }));
        } else if (!text.includes(it.anchor)) {
          findings.push(find({ rule: 'anchor-lock/anchor-gone', file: it.file, line: it.line, kind: 'safety', message: `${it.id}: the locked anchor "${it.anchor}" is no longer in ${it.file}`,
            fix: 'Put the locked anchor back exactly as written in the lock list; new work adds beside a locked item.' }));
        } else held++;
      }
    }
    return { findings, metrics: { lists: ctx.config.frozen.lockLists.length, items, held } };
  },
};
