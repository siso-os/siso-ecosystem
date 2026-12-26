// Type-checks a project with a Rust port of TypeScript 7, and goes to Microsoft's own compiler whenever the port gives a reason to doubt it.
// The one answer that does harm is "no errors" where there are some, so a port is heard only if it is the version the parity run was held with,
// and only if, on this machine and at this moment, it also finds a mistake that was planted for it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as module from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import { parseJson, isRecord } from '../contract/contract.api.ts';
import pin from './pin.json' with { type: 'json' };

export interface Checker {
  readonly name: string;
  readonly exe: string;
  readonly args: readonly string[];
  /** The folder in .out/ where it keeps what it learnt, for the next run. Its own: another checker's notes can hide an error. None, and it starts afresh. */
  readonly keeps?: string;
}
export interface Checked {
  /** The compiler's exit code: 0 when there is nothing wrong. */
  readonly code: number;
  readonly output: string;
  readonly by: string;
  /** Why the fast one was not believed, or null when it was. */
  readonly why: string | null;
}
interface Ran { readonly code: number | null; readonly text: string }

/** The native program inside an npm package that wraps TypeScript 7, or null. Node's launcher in front of it costs more than checking a small project. */
export async function programOf(name: string, from: string): Promise<string | null> {
  try {
    const lib = path.join(path.dirname(module.createRequire(from).resolve(`${name}/package.json`)), 'lib/getExePath.js');
    const loaded: unknown = await import(url.pathToFileURL(lib).href);
    const find: unknown = isRecord(loaded) ? loaded['default'] : null;
    const found: unknown = typeof find === 'function' ? find({ fs, module, path, url }) : null;
    return typeof found === 'string' ? found : null;
  } catch {
    return null; // Not installed, or installed without the program for this machine.
  }
}

function versionOf(name: string, from: string): string {
  const file = module.createRequire(from).resolve(`${name}/package.json`);
  const read = parseJson(fs.readFileSync(file, 'utf8'));
  return isRecord(read) ? String(read['version']) : '';
}

/** The fast checker this project has installed, at the version that was measured. A string says why there is none. */
export async function fastChecker(from: string): Promise<Checker | string> {
  const { name, version, args } = pin.checker;
  const exe = await programOf(name, from);
  if (exe === null) return `${name} is not installed`;
  const found = versionOf(name, from);
  return found === version ? { name: `${name} ${version}`, exe, args, keeps: name } : `${name} is ${found}, and only ${version} was measured`;
}

/** For `fast`, if you want it: TypeScript 7.1.2 in Blood, which no registry has. Only the program that was measured is heard, byte for byte. */
export function bloodyTsc(exe: string): Checker | string {
  const name = `bloody-tsc ${pin.bloodyTsc.version}`;
  try {
    const sha256 = createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
    return sha256 === pin.bloodyTsc.sha256 ? { name, exe, args: [] } : `${exe} is not the ${name} that was measured`;
  } catch {
    return `there is no ${exe}`;
  }
}

export async function slowChecker(from: string): Promise<Checker> {
  const exe = await programOf('@typescript/native', from) ?? await programOf('typescript', from);
  if (exe === null) throw new Error('no TypeScript 7 here: install @typescript/native@npm:typescript@7');
  return { name: 'tsgo', exe, args: [] };
}

/** Switches that change how a port checks are left behind: what was measured is what runs. */
const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:TSRS_|GOPORT_|BLOOD_|GOMAXPROCS$|GODEBUG$)/.test(name)));

function run({ exe, args }: Checker, more: readonly string[], cwd: string, timeout: number): Promise<Ran> {
  return new Promise((done) => {
    const out: Buffer[] = [];
    const child = spawn(exe, [...more, ...args], { cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    // Not spawn's own `timeout`: when there is no such program it is never taken back, and holds Node open until it has passed.
    const late = timeout === 0 ? undefined : setTimeout(() => { child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (data: Buffer) => { out.push(data); });
    child.stderr.on('data', (data: Buffer) => { out.push(data); });
    child.on('error', (error) => { clearTimeout(late); done({ code: null, text: error.message }); });
    child.on('close', (code) => { clearTimeout(late); done({ code, text: Buffer.concat(out).toString() }); });
  });
}

const PLANTED = "type Kind = 'a' | 'b';\nexport const planted = (kind: Kind): number => (kind === 'a' ? 1 : kind);\n";
const NOTICED = "planted.ts(2,68): error TS2322: Type 'string' is not assignable to type 'number'.";

const STOPPED = 'it was stopped before it answered';
/** Does this checker see a mistake at all? One that is broken, or stubbed out, says "no errors" to everything. Null when it does. */
async function blindness(checker: Checker, timeout: number): Promise<string | null> {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'fast-typecheck-'));
  try {
    fs.writeFileSync(path.join(dir, 'planted.ts'), PLANTED);
    const { code, text } = await run(checker, ['--noEmit', '--pretty', 'false', '--strict', '--ignoreConfig', 'planted.ts'], dir, timeout);
    if (code === null) return STOPPED;
    return code !== 0 && text.trim() === NOTICED ? null : 'it did not notice a planted mistake';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Null when an answer has the shape of one: silence and 0, or errors and 1 or 2. */
function oddity({ code, text }: Ran): string | null {
  if (code === null) return STOPPED;
  if (code === 0) return text.trim() === '' ? null : 'it says all is well and yet has something to say';
  if (code !== 1 && code !== 2) return `it ended with ${code}`;
  if (/\berror TS5033: /.test(text)) return 'it could not write its build info';
  return /\berror TS\d+: /.test(text) ? null : `it ended with ${code} and named no error`;
}

export interface Asked {
  readonly cwd: string;
  readonly project?: string;
  readonly fast?: Checker | string;
  readonly slow?: Checker;
  /** How long the fast one may take before the slow one is asked. */
  readonly patience?: number;
  /** Whether the fast one may start from what it learnt last time. It may, unless this is false. */
  readonly incremental?: boolean;
}

/** One file for each project, so that two of them do not take turns throwing the other's away. */
function buildInfo({ keeps }: Checker, cwd: string, project: string): readonly string[] {
  if (keeps === undefined) return [];
  const name = encodeURIComponent(path.relative(cwd, path.resolve(cwd, project)));
  return ['--incremental', '--tsBuildInfoFile', path.join('.out', keeps, `${name}.tsbuildinfo`)];
}

export async function fastTypecheck({ cwd, project = 'tsconfig.json', patience = 120_000, incremental = true, ...given }: Asked): Promise<Checked> {
  const from = path.join(path.resolve(cwd), 'package.json');
  const line = ['--noEmit', '--pretty', 'false', '-p', project];
  const slowly = async (why: string): Promise<Checked> => {
    const slow = given.slow ?? await slowChecker(from);
    const { code, text } = await run(slow, line, cwd, 0);
    if (code === null) throw new Error(`${slow.name} did not finish: ${text.slice(0, 300)}`);
    return { code, output: text, by: slow.name, why };
  };
  const fast = given.fast ?? await fastChecker(from);
  if (typeof fast === 'string') return slowly(fast);
  const kept = incremental ? buildInfo(fast, cwd, project) : [];
  // Both at once: the planted mistake is found long before the project is read, so it costs nothing to wait for.
  const [blind, answer] = await Promise.all([blindness(fast, patience), run(fast, [...line, ...kept], cwd, patience)]);
  const why = blind ?? oddity(answer);
  return why === null && answer.code !== null ? { code: answer.code, output: answer.text, by: fast.name, why } : slowly(why ?? STOPPED);
}
