// A repo's prompt surface: the files an agent loads as prompt text. Markdown: AGENTS.md, CLAUDE.md and SKILL.md at any
// depth, .claude/{agents,commands,skills}/**/*.md, and every file the boot prefix @imports. Code: .ts, .js and Python files
// (tests and declarations excluded), whose exported prompt builders are checked. Dependencies, output and fixtures never count.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { maskMarkdown } from './mask.ts';

const SKIP: ReadonlySet<string> = new Set(['.git', '.venv', 'venv', '__pycache__', 'node_modules', '.out', 'fixtures', 'scratch', '.siso', 'coverage']);
const PROMPT_MD = /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$|(?:^|\/)\.claude\/(?:agents|commands|skills)\/.+\.md$/;
const CODE = /\.(?:[cm]?[jt]sx?|py)$/;
const NOT_CODE = /(?:^|\/)test_[^/]+\.py$|_test\.py$|\.(?:test|spec)\.(?:[cm]?[jt]sx?|py)$|\.d\.[cm]?ts$/;
const IMPORT = /(?:^|\s)@([^\s`'"()<>]+)/g;
export const MAX_IMPORT_DEPTH = 5;

export function walk(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : walk(root, rel);
    return e.isFile() ? [rel] : [];
  }).toSorted();
}

/** The repo files a markdown file @imports (Claude Code memory syntax), resolved against the importing file's folder;
 * home (`@~/`) and absolute imports live outside the repo and are not followed. */
export function importsOf(root: string, file: string): string[] {
  const text = readFileSync(join(root, file), 'utf8');
  return [...maskMarkdown(text).matchAll(IMPORT)].map((m) => (m[1] ?? '').replace(/[.,;:!?]+$/, ''))
    .filter((p) => p !== '' && !p.startsWith('~') && !p.startsWith('/'))
    .map((p) => normalize(join(dirname(file), p)))
    .filter((rel) => !rel.startsWith('..') && existsSync(join(root, rel)) && statSync(join(root, rel)).isFile());
}

/** What Claude Code loads at session start: CLAUDE.md (else AGENTS.md) and its @imports, depth-first, each file once. */
export function bootPrefix(root: string): string[] {
  const start = ['CLAUDE.md', 'AGENTS.md'].find((f) => existsSync(join(root, f)));
  const seen: string[] = [];
  const visit = (file: string, depth: number): void => {
    if (seen.includes(file) || depth > MAX_IMPORT_DEPTH) return;
    seen.push(file);
    if (file.endsWith('.md')) for (const f of importsOf(root, file)) visit(f, depth + 1);
  };
  if (start) visit(start, 0);
  return seen;
}

export interface Surface { readonly markdown: readonly string[]; readonly code: readonly string[]; readonly boot: readonly string[] }

export function surface(root: string, extra: readonly string[]): Surface {
  const all = walk(root);
  const boot = bootPrefix(root);
  const markdown = new Set([...all.filter((f) => PROMPT_MD.test(f)), ...boot, ...extra].filter((f) => f.endsWith('.md')));
  const code = new Set([...all.filter((f) => CODE.test(f) && !NOT_CODE.test(f)), ...extra.filter((f) => CODE.test(f))]);
  return { markdown: [...markdown].toSorted(), code: [...code].toSorted(), boot };
}
