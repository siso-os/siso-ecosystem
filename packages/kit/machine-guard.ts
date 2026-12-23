// One released guard for every checkout on this machine. A branch keeps the .agents/hooks of the day it was cut; machine-node.sh
// runs the copy installed here instead. `siso deliver --machine` installs it, and every later `siso deliver` of a release keeps it
// current. Undo: take SISO_NODE out of the login's settings if it is there, then delete ~/.local/share/siso-bedrock/guard*.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const FILES = ['command-guard.ts', 'shell-normalize.ts'] as const, TAG = /^v(\d+\.\d+\.\d+)$/m;
const git = (cwd: string, ...args: string[]): { readonly ok: boolean; readonly out: string; readonly raw: string } => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), raw: r.stdout ?? '' };
};
export interface MachineGuard { readonly ok: boolean; readonly reason: string; readonly version?: string; readonly node?: string }
/** Where guard.sh looks (its `installed` line), under the home folder. */
export const machineGuardDir = (home: string): string => join(home, '.local/share/siso-bedrock/guard');

/** The guard must let a plain command through and stop a read of an env file before any session depends on it. */
function trial(dir: string, home: string): string | null {
  const project = join(dir, 'trial'), hooks = join(project, '.agents/hooks');
  mkdirSync(hooks, { recursive: true });
  const env = { PATH: process.env['PATH'], HOME: home, CLAUDE_PROJECT_DIR: project, SISO_GUARD_LEDGER: join(dir, 'trial.jsonl') };
  const code = (command: string): number | null => spawnSync(join(dir, 'node'), [join(hooks, 'command-guard.ts'), 'bash-guard'], {
    encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: project }) }).status;
  const got = [code('git status'), code('cat .env')];
  rmSync(project, { recursive: true, force: true });
  rmSync(env.SISO_GUARD_LEDGER, { force: true });
  return got[0] === 0 && got[1] === 2 ? null : `TRIAL_FAILED: git status gave ${got[0]} (want 0), cat .env gave ${got[1]} (want 2)`;
}

/** Install the guard of a release: a commit of `kitRoot` on origin/main that carries a version tag. `refresh` only renews an
 *  install that exists, and never moves it back. The switch is one rename, and the copy it replaces stays for calls under way. */
export function installMachineGuard(kitRoot: string, home: string, opts: { readonly ref?: string | undefined; readonly refresh?: boolean } = {}): MachineGuard {
  const link = machineGuardDir(home), parent = dirname(link);
  const now = existsSync(join(link, 'VERSION')) ? readFileSync(join(link, 'VERSION'), 'utf8').trim() : null;
  if (opts.refresh === true && now === null) return { ok: true, reason: 'NOT_INSTALLED' };
  const ref = opts.ref ?? git(kitRoot, 'describe', '--tags', '--abbrev=0', '--match', 'v*', 'refs/remotes/origin/main').out;
  const sha = git(kitRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).out;
  const version = TAG.exec(git(kitRoot, 'tag', '--points-at', sha).out)?.[1];
  if (sha === '' || version === undefined || !git(kitRoot, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main').ok) {
    return { ok: false, reason: `NOT_A_RELEASE: ${ref} is not a tagged commit on origin/main` };
  }
  if (opts.refresh === true && now !== null && now.localeCompare(version, 'en', { numeric: true }) > 0) return { ok: true, reason: 'AHEAD', version: now };
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, `guard-${version}-`));
  const fail = (reason: string): MachineGuard => { rmSync(dir, { recursive: true, force: true }); return { ok: false, reason, version }; };
  for (const f of FILES) {
    const body = git(kitRoot, 'show', `${sha}:.agents/hooks/${f}`);
    if (!body.ok) return fail(`NO_GUARD: ${ref} has no .agents/hooks/${f}`);
    writeFileSync(join(dir, f), body.raw, { mode: 0o444 });
  }
  writeFileSync(join(dir, 'node'), readFileSync(join(import.meta.dirname, 'machine-node.sh')), { mode: 0o555 });
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n', { mode: 0o444 }); // no typeless one above it, no reparse
  writeFileSync(join(dir, 'VERSION'), `${version}\n`, { mode: 0o444 });
  const bad = trial(dir, home);
  if (bad !== null) return fail(bad);
  const last = now === null ? '' : readlinkSync(link);
  symlinkSync(basename(dir), `${dir}.link`);
  renameSync(`${dir}.link`, link);
  const spent = readdirSync(parent).filter((d) => d.startsWith('guard-') && d !== basename(dir) && d !== last);
  for (const d of spent) rmSync(join(parent, d), { recursive: true, force: true });
  return { ok: true, reason: now === version ? 'RENEWED' : 'INSTALLED', version, node: join(link, 'node') };
}
