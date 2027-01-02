// unread-corpus: every corpus/*.json must be named by at least one non-test .ts source file that reads it. A corpus file
// nobody reads is research that steers nothing; a generic directory walk does not count, because then any dropped-in file
// would be "read" without anyone deciding to use it. Fix: wire a reader that names the file, or delete it.
// Re-audit #3 (V14): the name must be a string literal in code (`'corpus/X.json'`, a `CORPUS_FILES` entry, a template's
// text): a comment that mentions the file is not a reader, so comments are dropped before the search.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from './checks.ts';

const TEST_FILE = /(?:^|\/)(?:test|tests|test-support|fixtures)\/|\.test\.ts$/;
const LIKELY_READER = /(?:^|\/)(?:kb|corpus|docgc)\/|corpus/i;
/** A `/` here starts a regex literal, not a division: after an operator, an opening bracket or nothing. */
const REGEX_BEFORE = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof|\bcase)\s*$/;

/** The contents of every string literal and template text in `src` (comments dropped, regex literals skipped). */
function stringLiterals(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  const lexString = (q: string): void => {
    let v = '';
    for (i++; i < src.length && src[i] !== q && src[i] !== '\n'; i++) { if (src[i] === '\\') i++; v += src[i] ?? ''; }
    i++;
    out.push(v);
  };
  const lexCode = (stopAtBrace: boolean): void => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i] ?? '', n = src[i + 1] ?? '';
      if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
      if (c === "'" || c === '"') { lexString(c); continue; }
      if (c === '`') { lexTemplate(); continue; }
      if (c === '/' && REGEX_BEFORE.test(src.slice(Math.max(0, i - 12), i))) {
        let cls = false;
        for (i++; i < src.length && src[i] !== '\n'; i++) {
          if (src[i] === '\\') { i++; continue; }
          if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; else if (src[i] === '/' && !cls) break;
        }
        i++;
        continue;
      }
      if (c === '{') depth++;
      if (c === '}') { if (stopAtBrace && depth === 0) { i++; return; } depth--; }
      i++;
    }
  };
  const lexTemplate = (): void => {
    let v = '';
    for (i++; i < src.length && src[i] !== '`'; i++) {
      if (src[i] === '\\') { i++; v += src[i] ?? ''; continue; }
      if (src[i] === '$' && src[i + 1] === '{') { i += 2; lexCode(true); i--; continue; }
      v += src[i] ?? '';
    }
    i++;
    out.push(v);
  };
  lexCode(false);
  return out;
}

let lastLitSrc: string | null = null;
let lastLiterals: string[] = [];

/** True when a literal in `src` names corpus/`file`: the bare name, `corpus/<file>`, or a path ending in /corpus/<file>. */
function namesCorpusFile(src: string, file: string): boolean {
  if (lastLitSrc !== src) { lastLitSrc = src; lastLiterals = stringLiterals(src); }
  return lastLiterals.some((l) => l === file || l === `corpus/${file}` || l.endsWith(`/corpus/${file}`) || l.split(/\s+/).includes(`corpus/${file}`));
}

/** The corpus files that no non-test .ts source names, as `unread-corpus` findings (empty when there is no corpus/ dir). */
export function unreadCorpus(root: string): Finding[] {
  const dir = join(root, 'corpus');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted();
  if (files.length === 0) return [];
  const ls = spawnSync('git', ['--no-optional-locks', 'ls-files', '-co', '--exclude-standard', '--', '*.ts'], { cwd: root, encoding: 'utf8' });
  const priority: string[] = [];
  const rest: string[] = [];
  for (const f of (ls.stdout ?? '').split('\n')) {
    if (f === '' || TEST_FILE.test(f)) continue;
    if (LIKELY_READER.test(f)) priority.push(f);
    else rest.push(f);
  }
  const unread = new Set(files);
  try {
    for (const group of [priority, rest]) {
      for (const src of group) {
        if (unread.size === 0) break;
        const full = join(root, src);
        if (!existsSync(full)) continue;
        const text = readFileSync(full, 'utf8');
        for (const f of unread) if (text.includes(f) && namesCorpusFile(text, f)) unread.delete(f); // deleting mid-loop is safe
      }
      if (unread.size === 0) break;
    }
  } finally {
    lastLitSrc = null;
    lastLiterals = [];
  }
  return [...unread].map((f) => ({ code: 'unread-corpus', file: `corpus/${f}`, line: 1,
    message: `no non-test .ts file names corpus/${f} in code (a comment is not a reader): nothing reads it`,
    fix: 'wire a reader that names the file (packages/knowledge/kb/hot.ts CORPUS_FILES is the usual one), or git rm it' }));
}
