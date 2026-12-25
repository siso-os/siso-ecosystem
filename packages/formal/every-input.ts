// every-input: a function with a `@requires` / `@ensures` comment is proved for EVERY input, or the input that breaks
// it is printed. The proof is ts-prove's (MIT, github.com/Anveio/ts-prove) on the Z3 solver: both fetched by pinned
// version and sha256 into the tools cache, never copied here, no install script. Anything else is red: syntax it cannot
// read, out of time, or no function found. Each file runs in a child of its own, killed with its solver at the limit.
//   every-input.ts [--fetch] [file...]     no file: every tracked .ts file that has such a comment
// Exit 0 all proved, 1 one or more not proved, 2 the tools could not be had.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mapBounded, parseJson, withPidLock, writeFileWhole } from '../contract/contract.api.ts';

const Z3 = 'https://github.com/Z3Prover/z3/releases/download/z3-4.15.4/z3-4.15.4-';
const Z3_BUILDS: Readonly<Record<string, readonly [string, string]>> = {
  'darwin-arm64': ['arm64-osx-13.7.6', '8bb3439772cafd75240d61abf255e89122850bab93563d1283b048359ab4e88f'],
  'linux-x64': ['x64-glibc-2.39', 'a41b690e89c343931471506cdc6d957b6044a200fd2d240cc017432afdff7d3e'],
  'linux-arm64': ['arm64-glibc-2.34', '9e832578e28d9ed51a79b97948728a874854a3c38ee49e7aae05e7d6e0e93508'],
};
const PROVER = {
  url: 'https://github.com/Anveio/ts-prove/archive/27203902800ee18e17afd284e7d6b870432c9088.tar.gz',
  sha256: '1e63bff6d663cdf654d72ff81059d1502a3e309d1c3712dcdb13b84c193540a6',
};
// The one thing ts-prove imports: the TypeScript parser it was written against.
const PARSER = {
  url: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
  sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
};
const PINS = [PROVER.sha256, PARSER.sha256, ...Object.values(Z3_BUILDS).map((b) => b[1])].join();
export interface Pin { readonly url: string; readonly sha256: string }
export interface Pins { readonly prover: Pin; readonly parser: Pin; readonly solver: Pin }

export function pins(host = `${process.platform}-${process.arch}`): Pins {
  const build = Z3_BUILDS[host];
  if (!build) throw new Error(`no pinned Z3 for ${host}`);
  return { prover: PROVER, parser: PARSER, solver: { url: `${Z3}${build[0]}.zip`, sha256: build[1] } };
}
const LIMIT_MS = 20_000;
const CONTRACT = /^[ \t]*(\/\*\*.*|\*[ \t]+)@(requires|ensures)[ \t]/m;
const SELF = fileURLToPath(import.meta.url);

export const toolsDir = (): string => join(homedir(), '.cache', 'siso-ci-tools', `every-input-${PROVER.sha256.slice(0, 8)}-z3-4.15.4`);
export const toolsReady = (dir = toolsDir()): boolean => existsSync(join(dir, 'z3')) && existsSync(join(dir, 'src', 'parse.ts'));

function run(cmd: string, args: readonly string[]): void {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 300_000 });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${r.error?.message ?? r.stderr.slice(-300)}`);
}

/** Downloads each pin, checks its sha256 before anything opens it, and moves the finished folder into place at once. */
export function fetchTools(dir = toolsDir(), from?: Pins): void {
  if (toolsReady(dir)) return;
  const { prover, parser: compiler, solver } = from ?? pins();
  mkdirSync(dirname(dir), { recursive: true });
  const stage = mkdtempSync(`${dir}.part-`);
  const get = (name: string, { url, sha256 }: Pin): string => {
    const file = join(stage, name);
    run('curl', ['--retry', '4', '--retry-all-errors', '-fsSLo', file, url]);
    const got = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (got !== sha256) throw new Error(`${url}: sha256 is ${got}, pinned ${sha256}`);
    return file;
  };
  try {
    const parser = join(stage, 'node_modules', 'ts-parser');
    mkdirSync(parser, { recursive: true });
    run('tar', ['-xzf', get('prover.tgz', prover), '-C', stage, '--strip-components=1']);
    run('tar', ['-xzf', get('parser.tgz', compiler), '-C', parser, '--strip-components=1']);
    const zip = get('z3.zip', solver);
    run('unzip', ['-qj', zip, `*/bin/z3`, `*/bin/libz3.${process.platform === 'darwin' ? 'dylib' : 'so'}`, '-d', stage]);
    chmodSync(join(stage, 'z3'), 0o755);
    for (const f of ['prover.tgz', 'parser.tgz', 'z3.zip']) rmSync(join(stage, f));
    try { renameSync(stage, dir); } catch (e) { if (!toolsReady(dir)) throw e; } // another run got there first
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface Verdict {
  readonly file: string; readonly name: string; readonly line: number; readonly ms: number;
  readonly status: 'proved' | 'broken' | 'cannot-read' | 'out-of-time'; readonly detail: string;
}
interface Said {
  readonly names?: readonly { name: string; line: number }[];
  readonly status?: Verdict['status']; readonly detail?: string; readonly ms?: number;
}

/** The files a file imports by a relative path: ts-prove reads numeric constants from them, so they are inputs too. */
function imports(file: string, code: string): string[] {
  const found = [...code.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'(\.{1,2}\/[^']+)'/gm)];
  return found.map((m) => resolve(dirname(file), m[1] ?? '')).filter((f) => existsSync(f));
}

/** Proves every contract in one file. The limit is per function; the child and its solver die when it passes. */
export async function proveFile(repo: string, file: string, limitMs = LIMIT_MS, tools = toolsDir()): Promise<Verdict[]> {
  const path = resolve(repo, file), done: Verdict[] = [];
  let names: readonly { name: string; line: number }[] = [];
  const add = (status: Verdict['status'], detail: string, ms: number): void => {
    const at = names[done.length];
    done.push({ file, name: at?.name ?? '(whole file)', line: at?.line ?? 1, status, detail: detail.replaceAll(path, file), ms });
  };
  const child = (start: number): Promise<void> => new Promise((closed) => {
    const p = spawn(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', SELF, '--child', tools, path, String(start)],
      { detached: true, env: { Z3: join(tools, 'z3'), TMPDIR: tmpdir() }, stdio: ['ignore', 'pipe', 'pipe'] }); // no secret reaches it
    let buffer = '', stderr = '', late = false, since = performance.now(), wait = Math.max(limitMs, LIMIT_MS); // to start; then a function's own
    const stop = (): void => { late = true; try { process.kill(-(p.pid ?? Number.NaN), 'SIGKILL'); } catch { p.kill('SIGKILL'); } };
    let timer = setTimeout(stop, wait);
    p.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-600); });
    p.stdout.on('data', (d: Buffer) => {
      buffer += d.toString();
      for (let cut = buffer.indexOf('\n'); cut >= 0; cut = buffer.indexOf('\n')) {
        const said = parseJson(buffer.slice(0, cut)) as Said;
        buffer = buffer.slice(cut + 1);
        if (said.names) names = said.names;
        else add(said.status ?? 'cannot-read', said.detail ?? '', said.ms ?? 0);
        since = performance.now();
        clearTimeout(timer);
        timer = setTimeout(stop, wait = limitMs);
      }
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (names.length > 0 ? done.length < names.length : done.length === 0) {
        if (late) add('out-of-time', `no answer in ${wait} ms; say less in the contract or bound the inputs`, Math.round(performance.now() - since));
        else add('cannot-read', `the prover stopped (exit ${code}): ${stderr.trim()}`, 0);
      }
      closed();
    });
  });
  do await child(done.length); while (done.length < names.length); // a prover that stopped is started again at the next function
  return done;
}

interface Proof { check(d: unknown, id: number): unknown }
interface Parse { parse(file: string, code: string, includes: ReadonlyMap<string, string>): readonly { name: string; line: number }[] }

/** Inside the child: one JSON line naming the functions, then one per verdict. */
async function inChild(tools: string, file: string, start: number): Promise<void> {
  const load = async (name: string): Promise<unknown> => import(pathToFileURL(join(tools, 'src', name)).href);
  const [parser, prover] = await Promise.all([load('parse.ts') as Promise<Parse>, load('check.ts') as Promise<Proof>]);
  const say = (o: Said): void => { process.stdout.write(`${JSON.stringify(o)}\n`); };
  const code = readFileSync(file, 'utf8');
  let found: ReturnType<Parse['parse']>;
  try {
    found = parser.parse(file, code, new Map(imports(file, code).map((f) => [f, readFileSync(f, 'utf8')])));
  } catch (e) {
    say({ status: 'cannot-read', detail: e instanceof Error ? e.message : String(e) });
    return;
  }
  say({ names: found.map((d) => ({ name: d.name, line: d.line })) });
  for (const [i, d] of found.entries()) {
    if (i < start) continue;
    const t = performance.now();
    let status: Verdict['status'] = 'proved', detail = '';
    try { prover.check(d, i); } catch (e) {
      // ts-prove throws `Refuted` (it carries the failed query) for a false claim; anything else it could not decide.
      status = e instanceof Error && 'query' in e ? 'broken' : 'cannot-read';
      detail = e instanceof Error ? e.message : String(e);
    }
    say({ status, detail, ms: Math.round(performance.now() - t) });
  }
}

/** Every tracked file with a contract comment. */
export function contractFiles(repo: string): string[] {
  const tagged = '^[[:space:]]*(/\\*\\*.*|\\*[[:space:]]+)@(requires|ensures)[[:space:]]';
  const r = spawnSync('git', ['-C', repo, 'grep', '-lE', tagged, '--', '*.ts', '*.tsx', ':!**/fixtures/**'], { encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git grep failed: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}

type Kept = Record<string, Verdict[]>;
/** The proofs kept so far. A file torn or overwritten by hand is empty: it costs its proofs again, not every run after it. */
function keptProofs(file: string): Kept {
  if (!existsSync(file)) return {};
  try { const all = parseJson(readFileSync(file, 'utf8'));
    return typeof all === 'object' && all !== null ? all as Kept : {};
  } catch (e) {
    if (e instanceof SyntaxError) return {};
    throw e;
  }
}
/** Adds `fresh` to what is there now: another run may have kept its own since this one began. */
export function keepProofs(file: string, fresh: Kept): void {
  mkdirSync(dirname(file), { recursive: true });
  withPidLock(`${file}.lock`, 2_000, () => { writeFileWhole(file, `${JSON.stringify({ ...keptProofs(file), ...fresh })}\n`); });
}

/** The verdicts of `files`; a file proved before with the same text, imports, prover and solver is not proved again. */
export async function everyInput(repo: string, files: readonly string[], limitMs = LIMIT_MS): Promise<{ verdicts: Verdict[]; kept: number }> {
  const cacheFile = join(repo, '.out', 'every-input.json');
  const cache = keptProofs(cacheFile), fresh: Kept = {};
  const self = readFileSync(SELF, 'utf8');
  let kept = 0;
  const of = await mapBounded(files, availableParallelism(), async (file) => {
    const path = resolve(repo, file);
    const none = (status: Verdict['status'], detail: string): Verdict[] => [{ file, name: '(whole file)', line: 1, ms: 0, status, detail }];
    if (!existsSync(path)) return none('cannot-read', 'no such file');
    const code = readFileSync(path, 'utf8');
    if (!CONTRACT.test(code)) return none('cannot-read', 'no function with a @requires / @ensures comment: nothing would be proved');
    const inputs = [PINS, self, relative(repo, path), code, ...imports(path, code).map((f) => readFileSync(f, 'utf8'))];
    const key = createHash('sha256').update(inputs.join('\0')).digest('hex');
    const before = cache[key];
    if (before) { kept += before.length; return before; }
    fetchTools();
    const found = await proveFile(repo, file, limitMs);
    if (found.length === 0) return none('cannot-read', 'the prover found no function: nothing was proved');
    if (found.every((v) => v.status === 'proved')) fresh[key] = found;
    return found;
  });
  if (Object.keys(fresh).length > 0) keepProofs(cacheFile, fresh);
  return { verdicts: of.flat(), kept };
}

export async function everyInputMain(argv: readonly string[], repo = process.cwd()): Promise<number> {
  const named = argv.filter((a) => a !== '--fetch');
  const t0 = performance.now();
  try {
    if (argv.includes('--fetch')) fetchTools();
    if (argv.includes('--fetch') && named.length === 0) return 0;
    const { verdicts, kept } = await everyInput(repo, named.length ? named : contractFiles(repo));
    for (const v of verdicts) {
      process.stdout.write(`${v.status}  ${v.file}:${v.line}  ${v.name}  ${v.ms} ms${v.detail ? `\n    ${v.detail}` : ''}\n`);
    }
    const bad = verdicts.filter((v) => v.status !== 'proved').length;
    process.stdout.write(`every-input: ${verdicts.length - bad} proved, ${bad} not, ${kept} unchanged, ${Math.round(performance.now() - t0)} ms\n`);
    return bad ? 1 : 0;
  } catch (e) {
    process.stderr.write(`every-input: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (import.meta.main) {
  const [first, tools = '', file = '', start = '0'] = process.argv.slice(2);
  if (first === '--child') await inChild(tools, file, Number(start));
  else process.exitCode = await everyInputMain(process.argv.slice(2));
}
