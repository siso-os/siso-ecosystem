#!/usr/bin/env node
// siso-types: the type errors of a project, from a checker that stays in memory (packages/lint/live-types/index.ts).
//   siso-types.ts [-p <tsconfig>] [--typeRoots <dir>]   the errors, as tsc --noEmit prints them. Exit 0 or 2, as tsc
//   siso-types.ts --proof [...]                          the same question to Microsoft's compiler, which has the last word
//   siso-types.ts lint --config <file> [--ignore <name>] <folder>...   what `ast-grep scan` says of these folders, in its own words. Exit 0, or as it
//   siso-types.ts oxlint -c <file> --format unix [--ignore-pattern <pattern>] <folder>...   what oxlint says of these folders, as it says it
//   siso-types.ts status | stop                          the resident program: one for a machine and all its worktrees, gone after 20 idle minutes
//   siso-types.ts why                                    would it be used here, and if not, why not
//   siso-types.ts pin <release> <dir>                    write pin.json for the live-types-<machine> files in <dir>
//   siso-types.ts same <file> <machine>                  is <file> the pinned build? A pin whose source has moved on has nothing to compare
// When it cannot answer, one line says why and Microsoft's compiler, or ast-grep, runs instead.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { askLint, askLive, askOxlint, liveBinary, makePin, sameAsPinned } from '../packages/lint/live-types/index.ts';

const root = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));

function microsoft(args: readonly string[]): number {
  const tsc = root('node_modules/@typescript/native/bin/tsc');
  const r = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false', ...args], { stdio: 'inherit' });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

/** ast-grep's own program. The one in .bin can be a script that starts it. */
export function astGrep(modules = root('node_modules/@ast-grep')): string {
  const mine = existsSync(modules) ? readdirSync(modules).filter((d) => d.startsWith(`cli-${process.platform}-${process.arch}`)).toSorted() : [];
  return mine.map((d) => join(modules, d, 'ast-grep')).find((f) => existsSync(f)) ?? join(modules, 'cli/ast-grep');
}

/** So many files are named one by one; past that the folders are. */
const NAMED = 500;
const LINTABLE_FILE = /\.(?:[mc]?[jt]sx?|html|htm|xhtml)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.out']);
const normPath = (p: string): string => p.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
const isPlainPath = (p: string): boolean => p.length > 0 && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** Minimal non-overlapping folder roots for `live-types lint`, or why the daemon cannot answer for these targets. */
export function resolveLintTargets(
  positionals: readonly string[],
  ignore: readonly string[],
  cwd: string = process.cwd(),
): { readonly roots: readonly string[]; readonly requested: readonly string[]; readonly hasFiles: boolean } | { readonly why: string } {
  if (positionals.length === 0) return { why: 'no targets were named' };
  const ignored = new Set([...SKIPPED_DIRS, ...ignore]);
  const rawRoots: string[] = [];
  const requested: string[] = [];
  let hasFiles = false;
  for (const raw of positionals) {
    const p = normPath(raw);
    if (!isPlainPath(p)) return { why: `target ${raw} is outside plain repo paths` };
    const st = lstatSync(join(cwd, p), { throwIfNoEntry: false });
    if (!st) return { why: `target ${raw} does not exist` };
    if (st.isDirectory()) {
      rawRoots.push(p);
      requested.push(p);
    } else if (st.isFile()) {
      hasFiles = true;
      if (!LINTABLE_FILE.test(p)) return { why: `file ${raw} is not tracked by live-types lint` };
      const segments = p.split('/');
      if (segments.length < 2) return { why: `root-level file ${raw} has no plain folder for live-types lint` };
      if (segments.slice(0, -1).some((seg) => ignored.has(seg))) return { why: `file ${raw} is inside an ignored folder` };
      rawRoots.push(segments.slice(0, -1).join('/'));
      requested.push(p);
    } else {
      return { why: `target ${raw} is not a plain file or folder` };
    }
  }
  const uniq = [...new Set(rawRoots)].toSorted((a, b) => a.length - b.length || a.localeCompare(b));
  const roots: string[] = [];
  for (const dir of uniq) {
    if (!roots.some((parent) => dir === parent || dir.startsWith(`${parent}/`))) roots.push(dir);
  }
  return { roots, requested, hasFiles };
}

/** Green comes from memory. For anything else ast-grep runs, on the files that are wrong, and says it itself. */
async function lint(args: readonly string[]): Promise<number> {
  const options = { config: { type: 'string' }, error: { type: 'boolean' }, ignore: { type: 'string', multiple: true } } as const;
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options });
  const config = values.config ?? 'sgconfig.yml', ignore = values.ignore ?? [], program = astGrep();
  const errorFlag = values.error ? ['--error'] : [];
  const scan = (more: readonly string[]): number => {
    const r = spawnSync(program, ['scan', '--config', config, ...errorFlag, ...more], { stdio: 'inherit' });
    if (r.error) throw r.error;
    return r.status ?? 1;
  };
  const fallback = (): number => scan([...ignore.flatMap((i) => ['--globs', `!**/${i}/**`]), '--globs', '!node_modules/**', ...positionals]);
  const target = resolveLintTargets(positionals, ignore, process.cwd());
  if ('why' in target) {
    process.stderr.write(`live-types is not used: ${target.why}\n`);
    return fallback();
  }
  const said = await askLint(['--program', program, '--config', config, ...ignore.flatMap((i) => ['--ignore', i]), ...target.roots], process.cwd());
  if ('why' in said) {
    process.stderr.write(`live-types is not used: ${said.why}\n`);
    return fallback();
  }
  if (said.files.length === 0) {
    if (target.hasFiles && /^0 files\b/.test(said.line)) {
      process.stderr.write('live-types is not used: it read 0 files for named targets\n');
      return fallback();
    }
    process.stdout.write(`ast-grep: nothing in ${said.line}\n`);
    return 0;
  }
  const inScope = (f: string): boolean => target.requested.some((r) => f === r || f.startsWith(`${r}/`));
  const hits = target.hasFiles ? said.files.filter(inScope) : said.files;
  if (hits.length === 0) {
    process.stdout.write('ast-grep: nothing in requested files\n');
    return 0;
  }
  if (hits.length <= NAMED) {
    const status = scan(['--', ...hits]);
    if (status !== 0) return status;   // else somebody mended them since
  }
  return fallback();
}

/** oxlint's script, and the library that does the work. */
function oxlintFiles(): { script: string; library: string } {
  const modules = root('node_modules/@oxlint'), mine = `binding-${process.platform}-${process.arch}`;
  const dirs = existsSync(modules) ? readdirSync(modules).filter((d) => d.startsWith(mine)).toSorted() : [];
  const files = dirs.flatMap((d) => readdirSync(join(modules, d)).filter((f) => f.endsWith('.node')).map((f) => join(modules, d, f)));
  return { script: root('node_modules/oxlint/bin/oxlint'), library: files[0] ?? modules };
}

/** The answer from memory is the whole answer, green or red. oxlint leaves out what git ignores, also when it is named by a pattern of folders. */
async function oxlint(args: readonly string[]): Promise<number> {
  const { script, library } = oxlintFiles();
  const text = { type: 'string' } as const;
  const options = { config: { ...text, short: 'c' }, format: { ...text, short: 'f' }, 'ignore-pattern': { ...text, multiple: true } } as const;
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options, strict: false });
  const known = Object.keys(values).every((k) => k in options) && values.format === 'unix' && typeof values.config === 'string';
  const left = (values['ignore-pattern'] ?? []).flatMap((i) => ['--ignore-pattern', String(i)]);
  const tools = ['--node', process.execPath, '--script', script, '--library', library, '--config', String(values.config)];
  const normPos = positionals.map((p) => normPath(p));
  const said = known ? await askOxlint([...tools, ...left, ...normPos], process.cwd()) : { why: 'only `-c <file> --format unix` is answered from memory' };
  if ('why' in said) {
    process.stderr.write(`live-types is not used: ${said.why}\n`);
    const r = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' });
    if (r.error) throw r.error;
    return r.status ?? 1;
  }
  // A run over the folders just now left them out itself.
  const files = said.line.includes(', state ') ? [...new Set(said.findings.map((f) => f.file))] : [];
  const gitArgs = ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-z', '--stdin'];
  const git = files.length > 0 ? spawnSync('git', gitArgs, { input: files.join('\0'), encoding: 'utf8' }).stdout : '';
  const ignored = new Set(git.split('\0')), told = said.findings.filter((f) => !ignored.has(f.file)).map((f) => f.text);
  if (told.length > 0) process.stdout.write(`${told.join('\n')}\n\n${String(told.length)} problem${told.length === 1 ? '' : 's'}\n`);
  return told.some((t) => /\[Error(?:\/[^\]]*)?\]$/.test(t)) ? 1 : 0;
}

export async function typesCli(args: readonly string[]): Promise<number> {
  const [verb, a, b] = args;
  if (verb === 'why') {
    const got = await liveBinary();
    process.stdout.write('bin' in got ? `used: ${got.bin}\n` : `not used: ${got.why}\n`);
    return 'bin' in got ? 0 : 1;
  }
  if (verb === 'pin' && a && b) {
    writeFileSync(root('packages/lint/live-types/pin.json'), `${JSON.stringify(makePin(a, b), null, 2)}\n`);
    return 0;
  }
  if (verb === 'same' && a && b) {
    const { ok, line } = sameAsPinned(readFileSync(a), b);
    process.stdout.write(`${line}\n`);
    return ok ? 0 : 1;
  }
  if (verb === 'lint') return lint(args.slice(1));
  if (verb === 'oxlint') return oxlint(args.slice(1));
  if (verb === '--proof') return microsoft(args.slice(1));
  const said = await askLive(verb === 'status' || verb === 'stop' ? args : ['check', ...args], process.cwd());
  if ('status' in said) return said.status;
  process.stderr.write(`live-types is not used: ${said.why}\n`);
  return verb === 'status' || verb === 'stop' ? 1 : microsoft(args);
}

if (import.meta.main) process.exitCode = await typesCli(process.argv.slice(2));
