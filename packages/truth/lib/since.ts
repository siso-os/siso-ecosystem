// What the check of a pull request needs to know before it may start somebody's program: what the change touches, and the packages it runs on.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

const MINUTES = 5, LINES = 3;

/** The files that differ from where this branch left `base`. */
export function changedSince(root: string, base: string): readonly string[] {
  const r = spawnSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`cannot compare with ${base}: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter((f) => f !== '');
}

/** Installs what the program needs, if nobody has. Gives the reason when it cannot. */
export function install(root: string, npm = 'npm'): string | null {
  const file = join(root, 'package.json'), said = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : {};
  const needs = isRecord(said) && isRecord(said['dependencies']) && Object.keys(said['dependencies']).length > 0;
  if (!needs || existsSync(join(root, 'node_modules'))) return null;
  if (!existsSync(join(root, 'package-lock.json'))) return 'its packages are not installed, and there is no package-lock.json to install them from';
  const r = spawnSync(npm, ['ci', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8', timeout: MINUTES * 60_000 });
  if (r.status === 0) return null;
  if (r.error !== undefined) return `\`npm ci\` failed: ${r.error.message}`; // there is no npm, or it took too long
  const errors = r.stderr.split('\n').filter((l) => /^npm err/i.test(l)).slice(0, LINES).join(' ');
  return `\`npm ci\` failed: ${errors}`;
}
