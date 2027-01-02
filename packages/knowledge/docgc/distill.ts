// A distillation is real only when each distill_to ref resolves (the file exists and the id is in it) AND the commit
// that put the id there names the doc it was distilled from, so an untracked target never counts. A ref is `path` or
// `path#id`; an id is a JSON value under "id"/"key" at any depth, a JSONL row's, a markdown heading, or plain text.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonText } from './parse.ts';

const holdsId = (v: unknown, id: string): boolean => {
  if (Array.isArray(v)) return v.some((x) => holdsId(x, id));
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return o['id'] === id || o['key'] === id || Object.values(o).some((x) => holdsId(x, id));
};

function idIn(file: string, id: string): boolean {
  const text = readFileSync(file, 'utf8');
  if (file.endsWith('.json')) return holdsId(parseJsonText(text), id);
  if (file.endsWith('.jsonl')) return text.split('\n').some((l) => l.trim() && holdsId(parseJsonText(l), id));
  if (file.endsWith('.md')) return text.split('\n').some((l) => /^#{1,6}\s/.test(l) && l.includes(id));
  return text.includes(id);
}

const git = (root: string, args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout ?? '' };
};

/** Why `ref` is not a real distillation of `doc`, or null when it is. */
export function distillProblem(root: string, doc: string, ref: string): string | null {
  const [path = '', id] = ref.split('#');
  if (!path || !existsSync(join(root, path))) return `distill_to ${ref}: ${path || '(empty)'} does not exist`;
  if (id !== undefined && (!id || !idIn(join(root, path), id))) return `distill_to ${ref}: id "${id ?? ''}" is not in ${path}`;
  if (!git(root, ['ls-files', '--error-unmatch', path]).ok) return `distill_to ${ref}: ${path} is not tracked, so no commit names this doc`;
  const log = git(root, ['log', '--format=%H%x00%B%x01', ...(id ? [`-S${id}`] : ['--diff-filter=A']), '--', path]);
  const commits = log.out.split('\x01').map((c) => c.trim()).filter(Boolean);
  const adding = commits.at(-1);
  if (!adding) return `distill_to ${ref}: no commit added ${id ? `"${id}" to ` : ''}${path}`;
  return adding.includes(doc) ? null : `distill_to ${ref}: the commit that added it (${adding.slice(0, 12)}) does not name ${doc}`;
}
