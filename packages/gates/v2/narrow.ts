// Which files does ast-grep still have to read? The engine (packages/engine) reads the whole tree in a second and names the files a
// rule matches in; ast-grep then reads those and words every finding, so a finding is always ast-grep's own. A file counts as clean
// only when the engine says it read it whole: a rule that matches every program vouches for it. Anything else goes to ast-grep.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onePass, type OnePass } from '../../engine/index.ts';

/** Below this many files ast-grep alone is sooner done: the engine always walks the whole tree. */
export const WORTH_IT = 1000;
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
/** Every rule file in these folders and the ones below, as ast-grep finds them, in one folder. */
function gather(dirs: readonly string[], into: string): void {
  let n = 0;
  for (const dir of dirs) for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.ya?ml$/.test(f)) continue;
    const text = readFileSync(join(dir, f), 'utf8'), odd = strange(text);
    if (odd !== null) throw new Error(`it may not know all of ${f}: ${odd}`);
    writeFileSync(join(into, `${String(n++)}.yml`), text);
  }
  for (const language of ['typescript', 'tsx']) writeFileSync(join(into, `${READ}${language}.yml`), vouch(language));
}

/** The files of `check`'s report that were read whole and match no rule. A line in another shape means the report is not understood. */
export function cleanIn(report: string): Set<string> {
  const read = new Set<string>(), hit = new Set<string>();
  for (const line of report.split('\n')) {
    if (line === '') continue;
    const m = /^(?:ast-grep|parse) (.+):\d+ (\S+) /.exec(line), file = m?.[1], id = m?.[2];
    if (file === undefined || id === undefined) throw new Error(`a line it did not expect: ${line.slice(0, 120)}`);
    (id.startsWith(READ) ? read : hit).add(file);
  }
  return new Set([...read].filter((f) => !hit.has(f)));
}

/** What the engine says of the whole tree under these rules; it fails when there is anything in them it does not know. */
export async function engineReport(repo: string, bin: string, ruleDirs: readonly string[]): Promise<string> {
  const rules = mkdtempSync(join(tmpdir(), 'gates-rules-'));
  try {
    gather(ruleDirs, rules);
    return await check(repo, bin, rules);
  } finally { rmSync(rules, { recursive: true, force: true }); }
}
function check(repo: string, bin: string, rules: string): Promise<string> {
  return new Promise((res, rej) => {
    const child = spawn(bin, ['check', `--rules=${rules}`], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', rej);
    child.on('close', (code, sig) => {
      if (code === 0 || code === 1) res(Buffer.concat(out).toString('utf8'));
      else rej(new Error(`${sig ?? `exit ${String(code)}`}: ${Buffer.concat(err).toString('utf8').trim().slice(0, 200)}`));
    });
  });
}

const tell = (line: string): void => { process.stderr.write(`${line}\n`); };
export interface NarrowOptions {
  /** How to get the engine (default: the pinned binary of this kit). */ readonly engine?: () => Promise<OnePass>;
  readonly worthIt?: number; readonly say?: (line: string) => void;
}
/** The files ast-grep has to read: all of them when there is no engine to trust, and then it says so in one line. */
export async function narrow(kit: string, repo: string, files: readonly string[], ruleDirs: readonly string[],
  { engine = () => onePass(kit, null), worthIt = WORTH_IT, say = tell }: NarrowOptions = {}): Promise<readonly string[]> {
  if (files.length < worthIt) return files;
  const all = (why: string): readonly string[] => {
    say(`gates: ast-grep reads every file, because the engine is not used: ${why}`);
    return files;
  };
  const got = await engine();
  if (!('bin' in got)) return all(got.why);
  try {
    const clean = cleanIn(await engineReport(repo, got.bin, ruleDirs));
    return files.filter((f) => !clean.has(f));
  } catch (e) {
    return all(e instanceof Error ? e.message : String(e));
  }
}
