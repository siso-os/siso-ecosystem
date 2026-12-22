// Fast OS-native directory cloning for mutation and proof isolation: CoW on APFS/Btrfs/XFS, hardlink on Linux
// ext4/tmpfs (safe when mutated files are unlinked before write via writeMutatedFile), with clean cpSync fallback.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const DEFAULT_SKIP_COPY: ReadonlySet<string> = new Set(['.git', 'node_modules', '.siso', '.out', 'scratch', 'coverage']);
const REFLINK_BY_DEV = new Map<number, boolean>();

function devOf(dir: string): number | null {
  try { return statSync(dir).dev; } catch { return null; }
}

export interface FastCloneOptions {
  readonly skip?: ReadonlySet<string>;
  readonly hardlink?: boolean;
}

function runCpAsync(args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('cp', args, { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

function runCpSync(args: readonly string[]): boolean {
  const r = spawnSync('cp', args, { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function cpStrategies(src: string, dst: string, opts: FastCloneOptions): string[][] {
  const skip = opts.skip;
  if (skip && skip.size > 0) {
    const entries = readdirSync(src).filter((name) => !skip.has(name)).map((name) => join(src, name));
    if (entries.length === 0) return [];
    if (process.platform === 'darwin') return [['-cR', ...entries, dst], ['-pR', ...entries, dst]];
    if (process.platform === 'linux') return [['-a', '--reflink=auto', ...entries, dst]];
    return [];
  }
  const srcDot = `${src}${sep}.`;
  if (process.platform === 'darwin') return [['-cR', srcDot, dst]];
  if (process.platform === 'linux') {
    if (!opts.hardlink) return [['-a', '--reflink=auto', srcDot, dst]];
    const dev = devOf(dst);
    if (dev !== null && REFLINK_BY_DEV.get(dev) === false) return [['-al', srcDot, dst], ['-a', srcDot, dst]];
    return [['-a', '--reflink=always', srcDot, dst], ['-al', srcDot, dst], ['-a', srcDot, dst]];
  }
  return [];
}

function fallbackCopy(src: string, dst: string, skip?: ReadonlySet<string>): void {
  if (skip && skip.size > 0) {
    cpSync(src, dst, { recursive: true, preserveTimestamps: true, filter: (p) => !skip.has(relative(src, p).split(sep)[0] ?? '') });
    return;
  }
  cpSync(src, dst, { recursive: true, preserveTimestamps: true });
}

async function tryStrategiesAsync(strategies: readonly (readonly string[])[], dst: string, idx = 0): Promise<boolean> {
  const args = strategies[idx];
  if (!args) return false;
  if (await runCpAsync(args)) {
    if (args.includes('--reflink=always')) { const dev = devOf(dst); if (dev !== null) REFLINK_BY_DEV.set(dev, true); }
    return true;
  }
  if (args.includes('--reflink=always')) { const dev = devOf(dst); if (dev !== null) REFLINK_BY_DEV.set(dev, false); }
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  return tryStrategiesAsync(strategies, dst, idx + 1);
}

/** Async OS-native directory clone; falls back to cpSync on unsupported platforms or cross-device errors. */
export async function fastClone(src: string, dst: string, opts: FastCloneOptions = {}): Promise<void> {
  mkdirSync(dst, { recursive: true });
  const skip = opts.skip;
  if (skip && skip.size > 0 && readdirSync(src).every((name) => skip.has(name))) return;
  if (await tryStrategiesAsync(cpStrategies(src, dst, opts), dst)) return;
  fallbackCopy(src, dst, skip);
}

/** Synchronous OS-native directory clone; falls back to cpSync when cp is unavailable. */
export function fastCloneSync(src: string, dst: string, opts: FastCloneOptions = {}): void {
  mkdirSync(dst, { recursive: true });
  const skip = opts.skip;
  if (skip && skip.size > 0 && readdirSync(src).every((name) => skip.has(name))) return;
  for (const args of cpStrategies(src, dst, opts)) {
    if (runCpSync(args)) {
      if (args.includes('--reflink=always')) { const dev = devOf(dst); if (dev !== null) REFLINK_BY_DEV.set(dev, true); }
      return;
    }
    if (args.includes('--reflink=always')) { const dev = devOf(dst); if (dev !== null) REFLINK_BY_DEV.set(dev, false); }
    rmSync(dst, { recursive: true, force: true });
    mkdirSync(dst, { recursive: true });
  }
  fallbackCopy(src, dst, skip);
}

/** Remove a throwaway copy, whatever a test left in it. A folder a test locked (no read or write) is opened first, never through
 *  a link; one that still will not go is left and named: tidying up must not cost a run its verdicts. */
export function removeCopy(dir: string): void {
  const open = (d: string): void => {
    if (!lstatSync(d).isDirectory()) return;
    chmodSync(d, 0o700);
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(join(d, e.name));
  };
  try { rmSync(dir, { recursive: true, force: true }); } catch {
    try { open(dir); rmSync(dir, { recursive: true, force: true }); } catch (e) { process.stderr.write(`left behind: ${dir} (${String(e)})\n`); }
  }
}

/** Unlink before write so hardlinked clones never mutate the pristine copy or live repository. */
export function writeMutatedFile(target: string, content: string): void {
  rmSync(target, { force: true });
  writeFileSync(target, content);
}
