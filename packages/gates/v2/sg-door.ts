// Which files does this `ast-grep scan` still have to read? For any config whose rules the engine knows, over files or folders. The answer
// is a shorter list for ast-grep itself, which words every finding; whatever is in doubt is its to read, all of it, and `why` says so.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { NO_WORDS, pass, type Said } from '../../scan/scan.api.ts';
import { ruleFolder } from './rule-folder.ts';
import { globTest } from './source.ts';

type Hits = ReadonlyMap<string, NonNullable<Said['hits']>>;
/** The arguments but the paths, the config, the files to read of how many, and what the engine found in them. */
export type ToRead = { readonly words: readonly string[]; readonly config: string; readonly files: readonly string[]; readonly of: number; readonly hits: Hits }
  | { readonly why: string };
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
    const hits = new Map([...said].flatMap(([f, x]) => (x.sg && x.hits?.length ? [[f, x.hits] as const] : [])));
    return { words, config, hits, files: files.filter((f) => (CODE.test(f) ? !silent(f) : HTML.test(f) || named.has(f))), of: files.length };
  } catch (e) { return { why: e instanceof Error ? e.message : String(e) }; } finally { folder.done(); }
}

/** What `ast-grep scan` matches in these files, by a config. */
function matches(bin: string, cwd: string, config: string, files: readonly string[]): readonly { readonly file: string; readonly ruleId: string }[] {
  const r = spawnSync(bin, ['scan', '-c', config, '--json=compact', '--', ...files], { cwd, encoding: 'utf8', maxBuffer: 1 << 30 });
  const list = parseJson(r.stdout);
  if (!Array.isArray(list)) throw new Error(`ast-grep gave no list: ${r.stderr.slice(0, 200)}`);
  return list.map((m) => ({ file: isRecord(m) ? String(m['file']) : '', ruleId: isRecord(m) ? String(m['ruleId']) : '' }));
}
/** Where ast-grep's parser reads something the language has not. An ERROR it marks itself. It also takes a line that starts with `[` or `(`
 *  for more of the line before, where that one ends without a semicolon and cannot go on: after an arrow function with a body, after
 *  `as const` and after `i++`. None of those can be asked for a member or called, so where one is, the file was misread. */
const MISREAD = `rule:
  any:
    - kind: ERROR
    - all:
        - any: [{ kind: arrow_function }, { kind: as_expression }, { kind: satisfies_expression }, { kind: update_expression }]
        - any:
            - inside: { field: object, any: [{ kind: subscript_expression }, { kind: member_expression }] }
            - inside: { field: function, kind: call_expression }
    - kind: arrow_function
      any:
        - inside: { field: left, kind: binary_expression }
        - inside: { field: condition, kind: ternary_expression }
`;
/** Of these files, those whose text ast-grep's own parser cannot make sense of: a mistake in there it may not see, or name another line. */
export function lostIn(bin: string, cwd: string, files: readonly string[]): ReadonlySet<string> {
  if (files.length === 0) return new Set();
  const dir = mkdtempSync(join(tmpdir(), 'sg-lost-')), config = join(dir, 'sgconfig.yml');
  try {
    mkdirSync(join(dir, 'rules'));
    writeFileSync(config, `languageGlobs:\n${JS_AS_TS}\nruleDirs:\n  - rules\n`);
    for (const l of ['typescript', 'tsx']) {
      writeFileSync(join(dir, 'rules', `${l}.yml`), `id: lost-${l}\nlanguage: ${l}\nseverity: error\nmessage: lost\n${MISREAD}`);
    }
    return new Set(matches(bin, cwd, config, files).map((m) => m.file));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** What the engine found where ast-grep's parser misread the file and ast-grep said nothing of that rule, or not as often: in the short style of ast-grep. */
export function unseen(bin: string, cwd: string, config: string, hits: Hits): { readonly lines: readonly string[]; readonly error: boolean } {
  const lost = [...lostIn(bin, cwd, [...hits.keys()])], lines: string[] = [];
  let error = false;
  const theirs = lost.length ? matches(bin, cwd, config, lost) : [];
  for (const file of lost) for (const rule of new Set(hits.get(file)?.map((h) => h.ruleId))) {
    const ours = hits.get(file)?.filter((h) => h.ruleId === rule) ?? [], said = theirs.filter((m) => m.file === file && m.ruleId === rule).length;
    if (said >= ours.length) continue;
    for (const h of ours) lines.push(`${file}:${String(h.line)}:1: ${h.severity}[${rule}]: ${h.message.trim()} `
      + `(found by the engine: ast-grep's parser misreads this file)`);
    error ||= ours.some((h) => h.severity === 'error');
  }
  return { lines, error };
}
