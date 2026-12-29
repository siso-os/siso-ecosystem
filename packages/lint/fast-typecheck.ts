// A type check by the fastest compiler that is here, with what it learned kept for the next one, and a comparison of the two compilers.
// Go: tsgo, or TypeScript 7 (what `npm run typecheck` starts). JavaScript: TypeScript 6 and older. Each keeps a folder of its own, named by
// what the answer rests on besides the source: the config, the lockfile, the compiler. Within it the compiler's own file says what is still good.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mapBounded, sha256 } from '../contract/contract.api.ts';

export type CompilerKind = 'go' | 'js';
export interface Compiler {
  readonly kind: CompilerKind; readonly path: string; readonly version: string;
  /** Read by Node: a JavaScript file. Else the path is the program. */
  readonly byNode: boolean;
}
export interface TypecheckOptions {
  /** Where node_modules is looked for, upwards; default the folder of the config. */
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Default `.out/typecheck` beside the config. */
  readonly cacheDir?: string;
  /** `fastest`: Go when it is here, else JavaScript. */
  readonly compiler?: CompilerKind | 'fastest';
  /** Default 4096. See `Memory`. */
  readonly memoryMb?: number;
  readonly timeoutMs?: number;
}
/** What the ceiling is worth. JavaScript: V8's old space; past it the compiler dies and the check throws. Go has no such wall: GOMEMLIMIT makes
 *  its collector work harder near the limit, and a program that needs more takes more. */
export interface Memory { readonly mb: number; readonly by: '--max-old-space-size' | 'GOMEMLIMIT'; readonly hard: boolean }
export interface Diagnostic { readonly file: string; readonly line: number; readonly column: number; readonly code: string }
export interface TypecheckResult {
  readonly ok: boolean;
  /** The compiler's own. Of a red project tsc 6 says 2 at first and 1 when it had kept the errors: compare cold runs. */
  readonly exit: number;
  readonly diagnostics: readonly Diagnostic[]; readonly output: string;
  readonly compiler: Compiler; readonly memory: Memory; readonly durationMs: number;
  /** `start`: whether there was something kept for this very config, lockfile and compiler. */
  readonly cache: { readonly start: 'cold' | 'warm'; readonly file: string } | null;
}

interface Said { readonly exit: number | null; readonly why: string; readonly out: string }
interface Room { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly mb: number; readonly timeout: number }
const start = (c: Pick<Compiler, 'path' | 'byNode'>, args: readonly string[], { cwd, env, mb, timeout }: Room): Promise<Said> =>
  new Promise((done) => {
    const [bin, argv] = c.byNode ? [process.execPath, [`--max-old-space-size=${String(mb)}`, c.path, ...args]] : [c.path, [...args]];
    execFile(bin, argv, { cwd, env, encoding: 'utf8', maxBuffer: 256 << 20, timeout }, (error, stdout, stderr) => {
      const exit = error === null ? 0 : error.code;
      const why = error === null ? '' : `${String(exit ?? error.signal)}: ${stderr.trim().slice(-2000)}`;
      done({ exit: typeof exit === 'number' ? exit : null, why, out: `${stdout}${stderr}` });
    });
  });

/** The folder, and each one above it up to the root. */
function upwards(from: string): readonly string[] {
  const parts = resolve(from).split(sep);
  return parts.map((_, i) => parts.slice(0, parts.length - i).join(sep) || sep);
}

/** Every compiler that is here and says its version, Go first. One that is here and does not start is a fault, and throws. */
export async function findCompilers(root: string, env: NodeJS.ProcessEnv = process.env): Promise<readonly Compiler[]> {
  const near = (path: string): string | undefined => upwards(root).map((d) => join(d, 'node_modules', path)).find((p) => existsSync(p));
  const onPath = (env['PATH'] ?? '').split(delimiter).filter((d) => d !== '').map((d) => resolve(d, 'tsgo')).find((p) => existsSync(p));
  const paths: readonly (readonly [string | undefined, boolean])[] = [
    [near('.bin/tsgo'), false], [near('@typescript/native-preview/bin/tsgo.js'), true], [near('@typescript/native/bin/tsc'), true], [onPath, false],
    [near('typescript/bin/tsc'), true],
  ];
  const here = paths.flatMap(([path, byNode]) => path === undefined ? [] : [{ path, byNode }]);
  const all = await mapBounded(here, 2, async (c): Promise<Compiler> => {
    const said = await start(c, ['--version'], { cwd: root, env, mb: 512, timeout: 60_000 }), version = /^Version (\d+\.\d+\.\d+\S*)\s*$/.exec(said.out)?.[1];
    if (said.exit !== 0 || version === undefined) throw new Error(`fast-typecheck: ${c.path} does not say its version (${said.why || said.out.slice(0, 200)})`);
    return { ...c, version, kind: Number.parseInt(version, 10) >= 7 ? 'go' : 'js' };
  });
  return all.toSorted((a, b) => a.kind === b.kind ? 0 : a.kind === 'go' ? -1 : 1);
}

function parseDiagnostics(out: string): readonly Diagnostic[] {
  return [...out.matchAll(/^(?:(.+?)\((\d+),(\d+)\): )?error (TS\d+): /gm)]
    .map((m) => ({ file: m[1] ?? '', line: Number(m[2] ?? 0), column: Number(m[3] ?? 0), code: m[4] ?? '' }));
}

/** The config, every config it extends by a path, and the nearest lockfile. */
function restsOn(config: string, root: string): readonly string[] {
  const files: string[] = [], go = (file: string): void => {
    if (files.includes(file)) return;
    files.push(file);
    // Its text, for a config may hold comments. A name that is no path is a package's, and the lockfile holds that one.
    const list = /"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
    for (const [, name = ''] of list.matchAll(/"([^"]+)"/g)) {
      if (!name.startsWith('.') && !isAbsolute(name)) continue;
      const path = resolve(dirname(file), name), at = [path, `${path}.json`].find((p) => existsSync(p));
      if (at !== undefined) go(at);
    }
  };
  go(config);
  const lock = upwards(root).map((d) => join(d, 'package-lock.json')).find((f) => existsSync(f));
  return lock === undefined ? files : [...files, lock];
}

interface Job { readonly config: string; readonly cwd: string; readonly root: string; readonly env: NodeJS.ProcessEnv }
function jobOf(project: string, o: TypecheckOptions): Job {
  const config = resolve(project);
  if (!existsSync(config)) throw new Error(`fast-typecheck: no ${config}`);
  return { config, cwd: dirname(config), root: resolve(o.root ?? dirname(config)), env: o.env ?? process.env };
}
async function check(job: Job, compiler: Compiler, o: TypecheckOptions, keep: boolean): Promise<TypecheckResult> {
  const mb = o.memoryMb ?? 4096, go = compiler.kind === 'go';
  if (!Number.isSafeInteger(mb) || mb < 1) throw new Error(`fast-typecheck: memoryMb is a whole number above 0, not ${String(mb)}`);
  const cacheDir = resolve(o.cacheDir ?? join(job.cwd, '.out/typecheck'));
  // The kept file names the source from where it lies, so the way from there to the config is part of its name.
  const key = sha256([compiler.kind, compiler.version, relative(cacheDir, job.config),
    ...restsOn(job.config, job.root).map((f) => `${relative(job.cwd, f)}\0${sha256(readFileSync(f))}`)].join('\n'));
  const folder = join(cacheDir, key), file = join(folder, 'kept.tsbuildinfo');
  const own = join(folder, `${String(process.pid)}-${randomBytes(6).toString('hex')}.tsbuildinfo`);
  const warm = keep && existsSync(file), args = ['-p', job.config, '--noEmit', '--pretty', 'false'];
  if (keep) {
    mkdirSync(folder, { recursive: true });
    if (warm) copyFileSync(file, own);
    args.push('--incremental', '--tsBuildInfoFile', own); // a copy of its own: two checks at once never write into one file
  } else args.push('--incremental', 'false', '--composite', 'false');
  const began = performance.now();
  try {
    const env = { ...job.env, TZ: 'UTC', ...(go ? { GOMEMLIMIT: `${String(mb)}MiB` } : {}) };
    const said = await start(compiler, args, { cwd: job.cwd, env, mb, timeout: o.timeoutMs ?? 600_000 });
    const durationMs = performance.now() - began, diagnostics = parseDiagnostics(said.out);
    // 0, and 1 or 2 with an error named, are answers. All else is a compiler that broke, out of memory or stopped, and no answer at all.
    if (said.exit === null || said.exit > 2 || (said.exit === 0) !== (diagnostics.length === 0)) {
      throw new Error(`fast-typecheck: ${compiler.path} ${compiler.version} broke off, ${said.why || `exit 0 with ${String(diagnostics.length)} errors`}`);
    }
    if (keep && existsSync(own)) renameSync(own, file);
    return {
      ok: said.exit === 0, exit: said.exit, diagnostics, output: said.out, compiler, durationMs,
      memory: { mb, by: go ? 'GOMEMLIMIT' : '--max-old-space-size', hard: !go }, cache: keep ? { start: warm ? 'warm' : 'cold', file } : null,
    };
  } finally {
    rmSync(own, { force: true });
  }
}

/** Checks the project of `project` (a tsconfig.json) and keeps what the compiler learned. Red is an answer; a compiler that is missing or breaks throws. */
export async function fastTypecheck(project: string, o: TypecheckOptions = {}): Promise<TypecheckResult> {
  const job = jobOf(project, o), want = o.compiler ?? 'fastest', all = await findCompilers(job.root, job.env);
  const compiler = all.find((c) => want === 'fastest' || c.kind === want);
  if (compiler === undefined) throw new Error(`fast-typecheck: no ${want === 'fastest' ? '' : `${want} `}TypeScript compiler from ${job.root} up`);
  return check(job, compiler, o, true);
}

export type TypecheckParity =
  | { readonly state: 'not-measured'; readonly reason: string }
  | {
    /** `same`: one exit code and the same errors, each by file and code. Lines and words may differ between compilers. */
    readonly state: 'same' | 'different'; readonly go: TypecheckResult; readonly js: TypecheckResult;
    readonly onlyGo: readonly string[]; readonly onlyJs: readonly string[];
  };
/** `a` without one of each that is in `b`. */
function without(a: readonly string[], b: readonly string[]): readonly string[] {
  const rest = [...b];
  return a.filter((x) => { const i = rest.indexOf(x); if (i >= 0) rest.splice(i, 1); return i < 0; });
}
/** Both compilers on the project, each from nothing. With one of them missing that is said, and never called the same. */
export async function verifyParity(project: string, o: Omit<TypecheckOptions, 'compiler' | 'cacheDir'> = {}): Promise<TypecheckParity> {
  const job = jobOf(project, o), all = await findCompilers(job.root, job.env);
  const goOne = all.find((c) => c.kind === 'go'), jsOne = all.find((c) => c.kind === 'js');
  if (goOne === undefined || jsOne === undefined) {
    return { state: 'not-measured', reason: `no ${goOne === undefined ? 'Go' : 'JavaScript'} compiler from ${job.root} up` };
  }
  const go = await check(job, goOne, o, false), js = await check(job, jsOne, o, false);
  const names = (r: TypecheckResult): string[] => r.diagnostics.map((d) => `${relative(job.cwd, resolve(job.cwd, d.file))} ${d.code}`).toSorted();
  const onlyGo = without(names(go), names(js)), onlyJs = without(names(js), names(go));
  return { state: go.exit === js.exit && onlyGo.length + onlyJs.length === 0 ? 'same' : 'different', go, js, onlyGo, onlyJs };
}
