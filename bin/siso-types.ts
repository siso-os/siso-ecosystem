#!/usr/bin/env node
// siso-types: the type errors of a project, from a checker that stays in memory (packages/live-types/index.ts).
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
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { askLint, askLive, askOxlint, liveBinary, makePin, sameAsPinned } from '../packages/live-types/index.ts';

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

/** Green comes from memory. For anything else ast-grep runs, on the files that are wrong, and says it itself. */
async function lint(args: readonly string[]): Promise<number> {
  const options = { config: { type: 'string' }, ignore: { type: 'string', multiple: true } } as const;
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options });
  const config = values.config ?? 'sgconfig.yml', ignore = values.ignore ?? [], program = astGrep();
  const scan = (more: readonly string[]): number => {
    const r = spawnSync(program, ['scan', '--config', config, ...more], { stdio: 'inherit' });
    if (r.error) throw r.error;
    return r.status ?? 1;
  };
  const said = await askLint(['--program', program, '--config', config, ...ignore.flatMap((i) => ['--ignore', i]), ...positionals], process.cwd());
  if ('why' in said) process.stderr.write(`live-types is not used: ${said.why}\n`);
  else if (said.files.length === 0) { process.stdout.write(`ast-grep: nothing in ${said.line}\n`); return 0; }
  else if (said.files.length <= NAMED) {
    const status = scan(['--', ...said.files]);
    if (status !== 0) return status;   // else somebody mended them since
  }
  return scan([...ignore.flatMap((i) => ['--globs', `!**/${i}/**`]), ...positionals]);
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
  const said = known ? await askOxlint([...tools, ...left, ...positionals], process.cwd()) : { why: 'only `-c <file> --format unix` is answered from memory' };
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
    writeFileSync(root('packages/live-types/pin.json'), `${JSON.stringify(makePin(a, b), null, 2)}\n`);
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
