// Which files does this `ast-grep scan` still have to read? For any config whose rules the engine knows, over files or folders. The answer
// is a shorter list for ast-grep itself, which words every finding; whatever is in doubt is its to read, all of it, and `why` says so.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { NO_WORDS, pass } from '../../scan/scan.api.ts';
import { ruleFolder } from './rule-folder.ts';
import { globTest } from './source.ts';

/** The arguments but the paths, and the files to read of how many. */
export type ToRead = { readonly words: readonly string[]; readonly files: readonly string[]; readonly of: number } | { readonly why: string };
const CODE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, HTML = /\.x?html?$/; // ast-grep reads the scripts in a page too
const JS_AS_TS = '  typescript: ["*.mjs", "*.cjs", "*.js", "*.mts", "*.cts"]';
const WORDS = new Set(['-c', '--config', '--globs', '--report-style']);

/** The rule folders of a config, or what in it the engine does not know. */
function ruleDirsOf(config: string): readonly string[] | string {
  const dirs: string[] = [];
  let part = '', js = false;
  for (const line of readFileSync(config, 'utf8').split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const key = /^(\w+):\s*$/.exec(line)?.[1];
    if (key !== undefined) { part = key; continue; }
    const dir = /^\s+-\s+([\w./-]+)\s*$/.exec(line)?.[1];
    if (part === 'ruleDirs' && dir !== undefined) dirs.push(resolve(dirname(config), dir));
    else if (part === 'languageGlobs' && line === JS_AS_TS) js = true;
    else if (part !== 'testConfigs' || !line.startsWith(' ')) return `"${line.trim().slice(0, 40)}" in the config`;
  }
  return !js ? 'the config does not read JavaScript as TypeScript' : dirs.length ? dirs : 'no ruleDirs in the config';
}
/** The files below these folders that ast-grep would walk to: not ignored, not hidden. */
function below(cwd: string, dirs: readonly string[]): readonly string[] | string {
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  // Named itself, ast-grep walks into a folder that it would pass over on its way.
  if (dirs.some((d) => d.split('/').some((s) => s.startsWith('.') && s !== '.'))) return 'a hidden folder is named';
  const named = dirs.filter((d) => !/^(?:\.\/?)+$/.test(d));
  if (named.length && git('check-ignore', '--no-index', '--', ...named.map((d) => `./${d}`)).status !== 1) return 'an ignored folder is named';
  const list = (...args: string[]): string[] | null => {
    const r = git('--literal-pathspecs', 'ls-files', '-z', ...args, '--exclude-standard', '--', ...dirs);
    return r.status === 0 ? r.stdout.split('\0').filter((f) => f !== '') : null;
  };
  const seen = list('-c', '-o'), hidden = list('-c', '-i');
  if (!seen || !hidden) return 'git does not list the files here';
  if (seen.some((f) => /(?:^|\/)\.ignore$/.test(f))) return 'there is an .ignore file';
  const no = new Set(hidden), files: string[] = [];
  for (const f of new Set(seen)) {
    const at = lstatSync(join(cwd, f), { throwIfNoEntry: false });
    if (at?.isDirectory()) return `${f} is a repository of its own`;
    if (at?.isFile() && !no.has(f) && !f.split('/').some((s) => s.startsWith('.'))) files.push(f);
  }
  return files;
}
/** `args` are those after `ast-grep scan`. */
export async function toRead(cwd: string, args: readonly string[]): Promise<ToRead> {
  let config = 'sgconfig.yml';
  const skip: ((f: string) => boolean)[] = [], paths: string[] = [], words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '', value = args[i + 1] ?? '';
    if (!a.startsWith('-')) { paths.push(a); continue; }
    if (!WORDS.has(a)) return { why: `${a} is not one it knows` };
    if (a === '-c' || a === '--config') config = value;
    if (a === '--globs') {
      if (!/^!\*\*\/[\w.-]+\/\*\*$/.test(value)) return { why: `--globs ${value} is not one it knows` };
      skip.push(globTest(value.slice(1)));
    }
    words.push(a, value);
    i++;
  }
  config = resolve(cwd, config);
  // The `files:` of a rule are counted from the folder of the config when the files lie in it, else from here.
  if (dirname(config) !== resolve(cwd) && !relative(dirname(config), resolve(cwd)).startsWith('..')) return { why: 'the config lies above this folder' };
  const rules = ruleDirsOf(config);
  if (typeof rules === 'string') return { why: rules };
  const given: string[] = [], dirs: string[] = [];
  for (const p of paths.length ? paths : ['.']) {
    const at = lstatSync(join(cwd, p), { throwIfNoEntry: false });
    if (/^(?:\/|\.\.(?:\/|$))/.test(p) || p.includes('\n') || !(at?.isFile() || at?.isDirectory())) return { why: `${p} is no file or folder below here` };
    (at.isFile() ? given : dirs).push(p);
  }
  const found = dirs.length ? below(cwd, dirs) : [];
  if (typeof found === 'string') return { why: found };
  // A file that is named is read whatever the globs say, as ast-grep does.
  const named = new Set(given), files = [...new Set([...given, ...found.filter((f) => !skip.some((t) => t(f)))])];
  const folder = ruleFolder(rules);
  if ('why' in folder) return folder;
  try {
    const asks = files.filter((f) => CODE.test(f)).map((path) => ({ path, kind: 'source', has: 'o' }));
    const said = await pass({ root: cwd, asks, spec: NO_WORDS, rules: folder.dir });
    const silent = (f: string): boolean => { const s = said.get(f); return s?.sg === true && !s.hits && !s.remark; };
    return { words, files: files.filter((f) => (CODE.test(f) ? !silent(f) : HTML.test(f) || named.has(f))), of: files.length };
  } catch (e) { return { why: e instanceof Error ? e.message : String(e) }; } finally { folder.done(); }
}
