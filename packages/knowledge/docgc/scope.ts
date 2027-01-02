// Which markdown files the policy governs. An inbox doc matches scope.inboxGlobs and carries lifecycle frontmatter; a
// permanent doc matches a permanentAllowlist entry (the first entry that matches decides its line cap) and is checked
// only for that cap. A file matching both is permanent. A markdown file matching neither is out of scope (SKILL.md and
// other prompt files are held by siso-cache-lint's budgets instead). Fixtures, dependencies and output never count.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Allow, Policy } from './parse.ts';

const SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules', '.out', 'fixtures']);
// Also the root scratch/ (gitignored, wall 8; a test's temp repo vanishing there mid-walk was ENOENT), not _data/scratch.

/** A path glob as a regex: `**` spans any directories (or none), `*` and `?` stay inside one path segment. */
export function globRx(glob: string): RegExp {
  let rx = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      rx += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') rx += '[^/]*';
    else if (c === '?') rx += '[^/]';
    else rx += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${rx}$`);
}

function walkMarkdown(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(dir ? join(root, dir) : root, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP.has(e.name) && rel !== 'scratch') walkMarkdown(root, rel, out);
    } else if (e.isFile() && e.name.endsWith('.md')) {
      out.push(rel);
    }
  }
}

export function markdownFiles(root: string, dir = ''): string[] {
  const out: string[] = [];
  walkMarkdown(root, dir, out);
  return out.toSorted();
}

export type Kind = { readonly kind: 'permanent'; readonly allow: Allow } | { readonly kind: 'inbox' } | null;

/** Classifies one repo-relative path; the same answer for a file on disk and a path in an old commit's tree. */
export function classifier(policy: Policy): (file: string) => Kind {
  const inboxRx = policy.inboxGlobs.map(globRx);
  const allowRx = policy.allowlist.map((a) => ({ a, rx: globRx(a.glob) }));
  return (file) => {
    if (!file.endsWith('.md') || file.startsWith('scratch/') || file.split('/').some((s) => SKIP.has(s))) return null;
    const allow = allowRx.find(({ rx }) => rx.test(file))?.a;
    if (allow) return { kind: 'permanent', allow };
    return inboxRx.some((rx) => rx.test(file)) ? { kind: 'inbox' } : null;
  };
}

export interface Scoped { readonly inbox: readonly string[]; readonly permanent: readonly { file: string; allow: Allow }[] }

export function scope(root: string, policy: Policy): Scoped {
  const kindOf = classifier(policy);
  const inbox: string[] = [], permanent: { file: string; allow: Allow }[] = [];
  for (const file of markdownFiles(root)) {
    const k = kindOf(file);
    if (k?.kind === 'permanent') permanent.push({ file, allow: k.allow });
    else if (k?.kind === 'inbox') inbox.push(file);
  }
  return { inbox, permanent };
}
