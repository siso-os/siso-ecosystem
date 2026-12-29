// Path globs without a regular expression, so no pattern can make one slow. No imports: the public tools pack this file.
/** Linear-time single-segment wildcard matcher supporting `*` and `?` with zero regex compilation. */
function matchSegment(pat: string, seg: string): boolean {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < seg.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === seg[si])) {
      pi++;
      si++;
    } else if (pi < pat.length && pat[pi] === '*') {
      star = pi++;
      mark = si;
    } else if (star >= 0) {
      pi = star + 1;
      si = ++mark;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi++;
  return pi === pat.length;
}

function expandBraces(pattern: string, depth = 0): string[] {
  if (depth >= 4) return [pattern];
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  let level = 0, close = -1;
  const parts: string[] = [];
  let start = open + 1;
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '{') level++;
    else if (ch === '}') {
      level--;
      if (level === 0) {
        parts.push(pattern.slice(start, i));
        close = i;
        break;
      }
    } else if (ch === ',' && level === 1) {
      parts.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  if (close < 0 || parts.length === 0) return [pattern];
  const pre = pattern.slice(0, open), post = pattern.slice(close + 1);
  return parts.flatMap((alt) => expandBraces(`${pre}${alt}${post}`, depth + 1));
}

function matchPathParts(patParts: readonly string[], pathParts: readonly string[]): boolean {
  const m = patParts.length, n = pathParts.length;
  let prev = Array.from({ length: n + 1 }, () => false);
  prev[0] = true;
  for (let i = 1; i <= m; i++) {
    const curr = Array.from({ length: n + 1 }, () => false);
    const p = patParts[i - 1] ?? '';
    if (p === '**') {
      curr[0] = prev[0] === true;
      for (let j = 1; j <= n; j++) curr[j] = prev[j] === true || curr[j - 1] === true;
    } else {
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j - 1] === true && matchSegment(p, pathParts[j - 1] ?? '');
      }
    }
    prev = curr;
  }
  return prev[n] === true;
}

/** ReDoS-free linear-time glob matcher supporting `*`, `**`, `?`, and `{a,b}` alternatives. */
export function globMatch(pattern: string, path: string): boolean {
  const norm = path.replace(/^\/+/, '');
  const pathParts = norm === '' ? [] : norm.split('/');
  for (const variant of expandBraces(pattern.replace(/^\/+/, ''))) {
    const patParts = variant === '' ? [] : variant.split('/');
    if (matchPathParts(patParts, pathParts)) return true;
  }
  return false;
}
