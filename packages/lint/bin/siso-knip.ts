#!/usr/bin/env node
// siso-knip: knip, its answer and its exit code, without reading again what a checkout of this machine read before (../kept-knip.ts).
//   siso-knip.ts [--compare] <knip> <its arguments>       <knip>: the command in node_modules/.bin
// --compare runs knip as it is beside it, gives that answer, and is red, exit 3, when the two differ: for the last check before main.
// SISO_KNIP=plain runs knip as it is. It is set in both runs of a comparison, and with it --compare is refused, exit 2.
// The readings are in SISO_KNIP_HOME, else ~/.cache/siso-knip. Without the first, a test keeps none, nor does a machine of GitHub, which has
// no yesterday: there, and so in the merge queue, it is knip as it is. A knip whose version is not known here is that everywhere.
import { spawn, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { field, mayAskMemory, parseJson } from '../../contract/contract.api.ts';
import { keepReadings, KNOWN, type Insides } from '../kept-knip.ts';

const both = process.argv[2] === '--compare', [bin, ...args] = process.argv.slice(both ? 3 : 2), way = process.env['SISO_KNIP'];
const home = process.env['SISO_KNIP_HOME']
  ?? (mayAskMemory(process.env) && process.env['GITHUB_ACTIONS'] === undefined ? join(homedir(), '.cache/siso-knip') : undefined);

/** The package folder behind a command, null when it is not knip's own. */
function folderOf(path: string): string | null {
  if (!existsSync(path)) return null;
  for (let d = realpathSync(path); d !== dirname(d); d = dirname(d)) if (existsSync(join(d, 'dist/ProjectPrincipal.js'))) return d;
  return null;
}
const load = async (f: string): Promise<Record<string, unknown>> => await import(pathToFileURL(f).href) as Record<string, unknown>;

/** The code that reads a file: knip's part of it, and which parser and resolver it stands on. */
function codeOf(pkg: string): string {
  const reads = join(pkg, 'dist/typescript');
  const near = (n: string): string => [join(pkg, 'node_modules', n), join(dirname(pkg), n)].find((d) => existsSync(d)) ?? n;
  const files = [join(pkg, 'package.json'), ...['oxc-parser', 'oxc-resolver'].map((n) => join(near(n), 'package.json')), join(pkg, 'dist/ProjectPrincipal.js'),
    ...readdirSync(reads, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js')).toSorted().map((f) => join(reads, f))];
  return files.map((f) => hash('sha1', readFileSync(f))).join('\n');
}

async function run(pkg: string): Promise<void> {
  if (way !== 'plain' && home !== undefined && field(parseJson(readFileSync(join(pkg, 'package.json'), 'utf8')), 'version') === KNOWN) {
    const [a, b, c] = await Promise.all(['ProjectPrincipal.js', 'WorkspaceWorker.js', 'typescript/ast-nodes.js'].map((f) => load(join(pkg, 'dist', f))));
    const proto = (m: Record<string, unknown> | undefined, n: string): unknown => (m?.[n] as { prototype: unknown } | undefined)?.prototype;
    keepReadings({ principal: proto(a, 'ProjectPrincipal'), worker: proto(b, 'WorkspaceWorker'), parse: c?.['_parseFile'], about: codeOf(pkg) } as Insides,
      process.cwd(), home);
  }
  process.argv = [process.argv[0] ?? '', join(pkg, 'bin/knip.js'), ...args];
  await load(join(pkg, 'dist/cli.js'));
}

interface Said { readonly code: number | null; readonly out: string; readonly err: string }
const said = (how: string): Promise<Said> => new Promise((done, no) => {
  const c = spawn(process.execPath, [import.meta.filename, bin ?? '', ...args], { env: { ...process.env, SISO_KNIP: how }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.setEncoding('utf8').on('data', (s: string) => { out += s; });
  c.stderr.setEncoding('utf8').on('data', (s: string) => { err += s; });
  c.on('error', no).on('close', (code) => { done({ code, out, err }); });
});

/** knip's own answer, and 3 when what was kept gives another one. A run it started never compares: one slip at the door would double them without end. */
async function compare(): Promise<number> {
  if (way) { process.stderr.write(`siso-knip: --compare with SISO_KNIP=${way} compares nothing: unset one\n`); return 2; }
  const [knip, kept] = await Promise.all([said('plain'), said('kept')]);
  process.stderr.write(knip.err);
  process.stdout.write(knip.out);
  if (knip.code === kept.code && knip.out === kept.out) return knip.code ?? 2;
  const rows = (s: Said): readonly string[] => s.out.split(/\n|,(?=\{"file")/), [a, b] = [rows(knip), rows(kept)];
  const only = (x: readonly string[], y: readonly string[]): string =>
    x.filter((r) => !y.includes(r)).slice(0, 5).map((r) => `\n  ${r.slice(0, 400)}`).join('');
  process.stderr.write(`siso-knip: with what was kept knip says something else (exit ${String(kept.code)}, alone ${String(knip.code)}).\n`
    + `only knip alone:${only(a, b)}\nonly with what was kept:${only(b, a)}\n${kept.err}`);
  return 3;
}

const pkg = bin === undefined ? null : folderOf(bin);
if (bin === undefined) { process.stderr.write('usage: siso-knip.ts [--compare] <knip> <its arguments>\n'); process.exitCode = 2; }
else if (pkg === null) {
  const r = spawnSync(bin, args, { stdio: 'inherit' });
  if (r.error) process.stderr.write(`siso-knip: ${r.error.message}\n`);
  process.exitCode = r.status ?? 2;
} else if (both) process.exitCode = await compare();
else await run(pkg);
