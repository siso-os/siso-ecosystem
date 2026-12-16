// Prune unselected siblings before the shared scanner opens source files. Its own gitignore
// and config handling still decide which of the requested paths are eligible.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export function scopeExcludes(root: string, paths: ReadonlySet<string>, manifests: readonly string[]): string[] {
  const children = new Map<string, Set<string>>([['', new Set()]]);
  for (const path of paths) {
    let dir = '';
    for (const part of path.split('/')) {
      const names = children.get(dir) ?? new Set<string>();
      names.add(part);
      children.set(dir, names);
      dir = dir ? dir + '/' + part : part;
    }
  }
  const excluded: string[] = [];
  const visit = (dir: string): void => {
    const wanted = children.get(dir);
    if (!wanted) return;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isFile() && paths.size > 0 && manifests.includes(entry.name)) continue;
      if (!wanted.has(entry.name)) {
        // scan's glob grammar supports literal metacharacters in character classes.
        const literal = path.replace(/[\\*?[]/g, ch => ch === '\\' ? '\\\\' : '[' + ch + ']');
        excluded.push('/' + literal);
      } else if (entry.isDirectory()) visit(path);
    }
  };
  visit('');
  return excluded;
}
