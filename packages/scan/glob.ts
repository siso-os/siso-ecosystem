// Globs and .gitignore patterns, compiled once to RegExp. One implementation for config globs (frozen slices, pure
// files, allowlists) and for .gitignore files, so a path is never matched two different ways.

const escapeRe = (s: string): string => s.replace(/[.+^${}()|\\]/g, '\\$&');

/** Translates a glob body (`*`, `**`, `?`, `[...]`) to a regex source over `/`-separated paths. */
function body(glob: string): string {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const before = i === 0 || glob[i - 1] === '/';
        const after = glob[i + 2] === '/' || i + 2 === glob.length;
        if (before && after) {
          if (glob[i + 2] === '/') { re += '(?:[^/]*/)*'; i += 2; continue; }
          re += '.*';
          i += 1;
          continue;
        }
      }
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close < 0) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, close);
      if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
      re += `[${cls.replace(/\\/g, '\\\\')}]`;
      i = close;
    } else if (c === '\\' && i + 1 < glob.length) {
      re += escapeRe(glob[i + 1] ?? '');
      i++;
    } else {
      re += escapeRe(c);
    }
  }
  return re;
}

/**
 * A config glob, matched against a whole repo-relative path. A glob without `/` matches a basename anywhere, unless
 * `anchored`, when it names a top-level path (`docs` is the repo's docs directory only).
 */
export function globToRegExp(glob: string, anchored = false): RegExp {
  const g = glob.startsWith('./') ? glob.slice(2) : glob;
  if (!g.includes('/') && !anchored) return new RegExp(`(?:^|/)${body(g)}$`);
  return new RegExp(`^${body(g.replace(/^\//, '').replace(/\/$/, ''))}$`);
}

/** Rewrites redundant leading `**` / `*` anchors that cause backtracking across every `/` in V8 Irregexp. */
function simplifyGlobSource(src: string): string {
  return src.replace(/^\^\(\?:\[\^\/\]\*\\\/\)\*/, '(?:^|\\/)').replace(/^\(\?:\^\|\\\/\)\[\^\/\]\*/, '');
}

/** One matcher for a list of globs. */
export function globMatcher(globs: readonly string[], anchored = false): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  const first = globs[0];
  if (globs.length === 1 && first !== undefined) {
    const re = new RegExp(simplifyGlobSource(globToRegExp(first, anchored).source));
    return (path) => re.test(path);
  }
  const combined = new RegExp(globs.map((g) => `(?:${simplifyGlobSource(globToRegExp(g, anchored).source)})`).join('|'));
  return (path) => combined.test(path);
}

export interface IgnoreRule {
  readonly re: RegExp;
  readonly negate: boolean;
  readonly dirOnly: boolean;
}

/** Parses one .gitignore file whose directory is `base` (repo-relative, '' for the root). */
export function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  const prefix = base ? `${escapeRe(base)}/` : '';
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine;
    if (line === '' || line.startsWith('#')) continue;
    // Trailing spaces are dropped unless escaped.
    line = line.replace(/(?<!\\)\s+$/, '');
    if (line === '') continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    if (line === '') continue;
    const anchored = line.includes('/');
    const pat = line.replace(/^\//, '');
    const src = anchored ? `^${prefix}${body(pat)}$` : `^${prefix}(?:.*/)?${body(pat)}$`;
    rules.push({ re: new RegExp(src), negate, dirOnly });
  }
  return rules;
}

/** Last matching rule wins, as git does. `rules` is ordered root first, deeper files later. */
export function isIgnored(rules: readonly IgnoreRule[], path: string, isDir: boolean): boolean {
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.negate === !ignored) continue; // cannot change the outcome
    if (r.re.test(path)) ignored = !r.negate;
  }
  return ignored;
}
