// One environment for fast, repeatable checks in any language: temporary files in RAM, a private cache, config and state home,
// job counts that fit the container, UTC, a Node compile cache and a fast Rust linker.
// `buildFastEnv` decides from facts alone. `openFastEnv` reads the facts, makes the folders and removes them again.
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parseArgs } from 'node:util';
import { detectHostResources, type HostResources } from './schedule.ts';

const MIB = 2 ** 20, GIB = 2 ** 30;
/** Less free RAM disk than this and temporary files stay on the normal disk. */
export const MIN_SHM_BYTES = 512 * MIB;

export interface FastEnvFacts {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly host: HostResources;
  /** `/dev/shm`: free bytes, and whether this user can write and run files there. Null when there is none. */
  readonly shm: { readonly freeBytes: number; readonly usable: boolean } | null;
  readonly lld: boolean;
  /** A Cargo config that already sets flags or a linker wins: an environment value would silently replace it. */
  readonly cargoConfigured: boolean;
}

export interface FastEnvOptions {
  readonly base: NodeJS.ProcessEnv;
  readonly facts: FastEnvFacts;
  /** Private folder of this job. */
  readonly jobDir: string;
  readonly compileCache: string;
}

export interface FastEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly tmpfs: boolean;
  readonly linker: 'lld' | 'default';
}

/** True when temporary files fit in RAM: enough of the RAM disk is free and the container's own limit leaves room for it. */
export function fitsShm({ platform, shm, host }: FastEnvFacts, base: NodeJS.ProcessEnv = {}): boolean {
  if (platform !== 'linux' || base['SISO_CI_TMPFS'] === '0' || !shm?.usable) return false;
  return Math.min(shm.freeBytes, host.memHeadroomBytes ?? Infinity) >= MIN_SHM_BYTES;
}

// Content-addressed stores of tools. They hold no test state, and a cold one costs minutes.
const TOOL_STORES: readonly (readonly [key: string, folder: string])[] = [
  ['GOCACHE', 'go-build'], ['UV_CACHE_DIR', 'uv'], ['PIP_CACHE_DIR', 'pip'], ['PLAYWRIGHT_BROWSERS_PATH', 'ms-playwright'],
];

function toolStores({ base, facts }: FastEnvOptions): Record<string, string> {
  const home = base['HOME'], out: Record<string, string> = {};
  const cache = base['XDG_CACHE_HOME'] || (home ? join(home, '.cache') : '');
  const config = base['XDG_CONFIG_HOME'] || (home ? join(home, '.config') : '');
  for (const [key, folder] of TOOL_STORES) {
    // On other systems only uv keeps its store under XDG.
    if (base[key]) out[key] = base[key];
    else if (cache && (facts.platform === 'linux' || key === 'UV_CACHE_DIR')) out[key] = join(cache, folder);
  }
  // The version manager finds the pinned tools behind its PATH shims through its own config.
  if (base['MISE_CONFIG_DIR'] || config) out['MISE_CONFIG_DIR'] = base['MISE_CONFIG_DIR'] || join(config, 'mise');
  return out;
}

const RUST_ARCH: Readonly<Record<string, string>> = { x64: 'X86_64', arm64: 'AARCH64' };
const RUST_OWN = /^(?:RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_RUSTFLAGS|CARGO_TARGET_\w+_(?:RUSTFLAGS|LINKER))$/;

/** Flags of the caller pass through. Else lld links for the host target alone, so a wasm or cross build keeps its own linker. */
function rust({ base, facts }: FastEnvOptions): Record<string, string> {
  const own = Object.entries(base).filter((row): row is [string, string] => RUST_OWN.test(row[0]) && Boolean(row[1]));
  if (own.length) return Object.fromEntries(own);
  const arch = RUST_ARCH[facts.arch];
  if (facts.platform !== 'linux' || !facts.lld || facts.cargoConfigured || arch === undefined) return {};
  return { [`CARGO_TARGET_${arch}_UNKNOWN_LINUX_GNU_RUSTFLAGS`]: '-C link-arg=-fuse-ld=lld' };
}

/** Pure: the same facts give the same variables. A caller may ask for fewer jobs than fit, never for more. */
export function buildFastEnv(options: FastEnvOptions): FastEnv {
  const { base, facts, jobDir, compileCache } = options;
  const { cpus } = facts.host, room = facts.host.memHeadroomBytes ?? facts.host.memBytes;
  const jobs = (key: string, fits: number): string => {
    const asked = Number(base[key]), cap = Math.max(1, Math.floor(fits));
    return String(Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, cap) : cap);
  };
  const linker = rust(options);
  return {
    env: {
      TZ: 'UTC',
      TMPDIR: join(jobDir, 'tmp'), XDG_CACHE_HOME: join(jobDir, 'cache'), XDG_CONFIG_HOME: join(jobDir, 'config'),
      XDG_STATE_HOME: join(jobDir, 'state'),
      ...toolStores(options),
      NODE_COMPILE_CACHE: base['NODE_COMPILE_CACHE'] || compileCache,
      CARGO_BUILD_JOBS: jobs('CARGO_BUILD_JOBS', Math.min(cpus, room / (2 * GIB))),
      UV_THREADPOOL_SIZE: jobs('UV_THREADPOOL_SIZE', Math.min(16, Math.max(4, cpus))),
      SISO_TEST_MAX_CONCURRENCY: jobs('SISO_TEST_MAX_CONCURRENCY', Math.min(cpus, room / GIB)),
      ...linker,
    },
    tmpfs: fitsShm(facts, base),
    linker: Object.values(linker).some(flags => flags.includes('-fuse-ld=lld')) ? 'lld' : 'default',
  };
}

function shmFacts(): FastEnvFacts['shm'] {
  try {
    const { bavail, bsize } = statfsSync('/dev/shm');
    accessSync('/dev/shm', constants.W_OK | constants.X_OK);
    const mount = readFileSync('/proc/mounts', 'utf8').split('\n').map(line => line.split(' ')).findLast(row => row[1] === '/dev/shm');
    const flags = (mount?.[3] ?? 'noexec').split(',');
    return { freeBytes: bavail * bsize, usable: flags.includes('rw') && !flags.includes('noexec') };
  } catch { return null; }
}

function cargoConfigured(repo: string, base: NodeJS.ProcessEnv): boolean {
  const homes = [join(repo, '.cargo'), base['CARGO_HOME'] || join(base['HOME'] || homedir(), '.cargo')];
  return homes.flatMap(dir => [join(dir, 'config.toml'), join(dir, 'config')])
    .some(file => existsSync(file) && /^\s*(?:rustflags|linker)\s*=/m.test(readFileSync(file, 'utf8')));
}

export function readFastEnvFacts(repo: string, base: NodeJS.ProcessEnv): FastEnvFacts {
  const { platform, arch } = process;
  return {
    platform, arch, host: detectHostResources(), shm: platform === 'linux' ? shmFacts() : null,
    lld: (base['PATH'] ?? '').split(delimiter).some(dir => dir !== '' && existsSync(join(dir, 'ld.lld'))),
    cargoConfigured: cargoConfigured(repo, base),
  };
}

export interface OpenFastEnv extends FastEnv { readonly jobDir: string; close(): void }

const STALE_MS = 6 * 3_600_000;
/** A killed job cannot clean up, and what it left in RAM stays until a reboot. No job runs this long. */
function sweep(root: string, now: number): void {
  for (const name of readdirSync(root).filter(one => one.startsWith('siso-ci-'))) {
    const path = join(root, name);
    try {
      const { uid, mtimeMs } = lstatSync(path);
      if (uid === process.getuid?.() && now - mtimeMs > STALE_MS) rmSync(path, { recursive: true, force: true });
    } catch { continue; }
  }
}

/** Make the job's private folders, in RAM when they fit. Call `close` when the job ends. */
export function openFastEnv(repo: string, base: NodeJS.ProcessEnv, facts = readFastEnvFacts(repo, base)): OpenFastEnv {
  const disk = base['RUNNER_TEMP'] || base['TMPDIR'] || tmpdir();
  const make = (root: string): string => mkdtempSync(join(root, 'siso-ci-'));
  let jobDir: string | undefined;
  if (fitsShm(facts, base)) try { sweep('/dev/shm', Date.now()); jobDir = make('/dev/shm'); } catch { jobDir = undefined; }
  const tmpfs = jobDir !== undefined;
  const dir = jobDir ?? make(disk);
  const fast = buildFastEnv({ base, facts, jobDir: dir, compileCache: join(repo, '.out', 'node-compile-cache') });
  for (const key of ['TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME']) mkdirSync(fast.env[key] ?? dir, { recursive: true, mode: 0o700 });
  return { ...fast, tmpfs, jobDir: dir, close: () => { rmSync(dir, { recursive: true, force: true }); } };
}

/** `siso ci fast-env`: print the variables, or run a command in them. */
export async function fastEnvMain(args: readonly string[], repo: string, base: NodeJS.ProcessEnv, out: (s: string) => void): Promise<number> {
  const usage = 'usage: siso ci fast-env [--json] | siso ci fast-env -- COMMAND [ARGS...]\n';
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { out(usage); return 0; }
  const [command, ...rest] = positionals;
  if (command === undefined) {
    const facts = readFastEnvFacts(repo, base), root = fitsShm(facts, base) ? '/dev/shm' : base['RUNNER_TEMP'] || base['TMPDIR'] || tmpdir();
    const fast = buildFastEnv({ base, facts, jobDir: join(root, 'siso-ci-job'), compileCache: join(repo, '.out', 'node-compile-cache') });
    out(values.json ? JSON.stringify({ schema: 'siso.ci-fast-env/1', ...fast }) + '\n'
      : Object.entries(fast.env).map(([key, value]) => `${key}=${value}\n`).join(''));
    return 0;
  }
  const { spawn } = await import('node:child_process');
  const fast = openFastEnv(repo, base);
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(command, rest, { cwd: repo, env: { ...base, ...fast.env }, stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', code => { resolve(code ?? 1); });
    });
  } finally { fast.close(); }
}
