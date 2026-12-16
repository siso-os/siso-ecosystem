// Function bodies found on the comment-and-string-blanked view: `function` declarations, arrow bodies `=> {` and
// class/object methods. For each: length in lines, control-flow nesting depth (braces opened by if/for/while/switch/
// try/catch/else/do), and a cyclomatic proxy (1 + branches + short-circuits + ternaries).
import { lineOf } from './lines.ts';
import type { FnInfo, SourceFile } from './types.ts';

const OPENERS = [
  /\bfunction\b\s*\*?\s*[\w$]*\s*(?:<[^>{}]*>)?\s*\(/g,
  new RegExp([
    /^[ \t]*(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*/.source,
    /(?!(?:if|for|while|switch|catch|return|function|await|new|typeof|else)\b)[\w$]+\s*(?:<[^>{}]*>)?\s*\(/.source,
  ].join(''), 'gm'),
];
const ARROW = /=>\s*\{/g;
const CONTROL_WORD = /\b(?:if|for|while|switch|catch|else|try|do|finally)\s*$/;
const BRANCH = /\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|\?(?![.?:])/g;

/** Index of the char matching the opener at `open` (`(`/`{`), or -1. */
export function matchClose(code: string, open: number): number {
  const o = code.charAt(open);
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const ch = code.charAt(i);
    if (ch === o) depth += 1;
    else if (ch === c) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** After a parameter list closing at `close`, the `{` of the body (skipping a return type), or -1. */
function bodyAfterParams(code: string, close: number): number {
  let depth = 0;
  for (let i = close + 1; i < code.length && i < close + 400; i += 1) {
    const ch = code.charAt(i);
    if (ch === '<' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '>' && code.charAt(i - 1) !== '=') depth -= 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ';' || (ch === '=' && code.charAt(i + 1) === '>')) return -1;
    else if (ch === '{' && depth <= 0) {
      const between = code.slice(close + 1, i).trim();
      if (between === '' || between.startsWith(':')) return i;
      return -1;
    }
  }
  return -1;
}

function depthOf(body: string): number {
  const stack: boolean[] = [];
  let max = 0;
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch === '{') {
      const before = body.slice(Math.max(0, i - 80), i).trimEnd();
      const control = before.endsWith(')') ? /\b(?:if|for|while|switch|catch)\s*\(/.test(lastStatement(before)) : CONTROL_WORD.test(before);
      stack.push(control);
      if (control) depth += 1;
      if (depth > max) max = depth;
    } else if (ch === '}') {
      if (stack.pop() === true) depth -= 1;
    }
  }
  return max;
}

function lastStatement(before: string): string {
  const cut = Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}'));
  return before.slice(cut + 1);
}

export function functionsOf(f: SourceFile): FnInfo[] {
  const code = f.code;
  const bodies = new Set<number>();
  for (const re of OPENERS) {
    for (const m of code.matchAll(re)) {
      const paren = m.index + m[0].length - 1;
      const close = matchClose(code, paren);
      if (close < 0) continue;
      const body = bodyAfterParams(code, close);
      if (body >= 0) bodies.add(body);
    }
  }
  for (const m of code.matchAll(ARROW)) bodies.add(m.index + m[0].length - 1);
  const out: FnInfo[] = [];
  for (const open of [...bodies].toSorted((a, b) => a - b)) {
    const close = matchClose(code, open);
    if (close < 0) continue;
    const body = code.slice(open + 1, close);
    const start = lineOf(f, open);
    out.push({
      file: f.rel,
      line: start,
      length: lineOf(f, close) - start + 1,
      depth: depthOf(body),
      complexity: 1 + [...body.matchAll(BRANCH)].length,
    });
  }
  return out;
}
