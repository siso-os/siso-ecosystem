// Which files does ast-grep still have to read? The engine names the files a rule matches in; ast-grep then reads those and words every
// finding, so a finding is always ast-grep's own. A file is left out only when the engine read it whole: a rule that matches every program
// vouches for it. Here are the rules it gets, all of ast-grep's in one folder, unless one of them holds something it may not know.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const READ = 'one-pass-read-';
const vouch = (language: string): string =>
  `id: ${READ}${language}\nlanguage: ${language}\nseverity: error\nmessage: read\nrule:\n  kind: program\n`;

// The engine refuses a word it does not know inside a rule, and reads past one beside it. So only these may stand there.
const BESIDE = new Set(['id', 'language', 'severity', 'message', 'note', 'url', 'metadata', 'rule', 'constraints',
  'utils', 'files', 'ignores', 'fix', 'transform']);
/** What in this rule file the engine might read otherwise than ast-grep does, or null. */
export function strange(text: string): string | null {
  const keys = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (/^(?:\s|#|$)/.test(line)) continue;
    const m = /^([a-zA-Z]+)\s*:(.*)$/.exec(line), key = m?.[1] ?? '';
    if (!BESIDE.has(key) || keys.has(key)) return `"${line.slice(0, 40)}"`;
    keys.set(key, (m?.[2] ?? '').trim());
  }
  const language = keys.get('language') ?? '';
  if (!/^(?:typescript|tsx)$/.test(language)) return `language "${language}"`;
  if ((keys.get('id') ?? '').startsWith(READ)) return 'an id of its own';
  return /^\s+(?:-\s+)?\{?\s*(?:glob|caseInsensitive)\s*:/m.test(text) ? 'a file pattern with options' : null;
}
/** Every rule file in these folders and the ones below, as ast-grep finds them, in one folder; `done` removes it. */
export function ruleFolder(dirs: readonly string[]): { readonly dir: string; readonly done: () => void } | { readonly why: string } {
  const into = mkdtempSync(join(tmpdir(), 'gates-rules-')), done = (): void => { rmSync(into, { recursive: true, force: true }); };
  let n = 0;
  for (const dir of dirs) for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.ya?ml$/.test(f)) continue;
    const text = readFileSync(join(dir, f), 'utf8'), odd = strange(text);
    if (odd !== null) { done(); return { why: `it may not know all of ${f}: ${odd}` }; }
    writeFileSync(join(into, `${String(n++)}.yml`), text);
  }
  for (const language of ['typescript', 'tsx']) writeFileSync(join(into, `${READ}${language}.yml`), vouch(language));
  return { dir: into, done };
}
