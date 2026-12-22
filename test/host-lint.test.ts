// The audit's L6 asks for actionlint and shellcheck on the enforcement plane. This runs both on what the pack ships: the
// stamped CI workflow (with actionlint's shellcheck pass over its run: steps) and the hook entries. A missing tool fails
// here instead of being skipped. Tools are found on $ACTIONLINT / $SHELLCHECK, then PATH, then mise's install dirs
// (mise shims are not used: an inactive shim exits non-zero with no version set).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { kitFiles } from '../packages/kit/index.ts';
import { recordScore } from '../test-support/harden.ts';
import { ROOT } from '../test-support/harness.ts';

/** First working binary: the env override, a PATH entry that is not a mise shim, then ~/.local/share/mise/installs. */
function tool(name: string, envVar: string, miseDir: string, inner: (version: string) => string): string | null {
  const works = (p: string): boolean => existsSync(p) && spawnSync(p, ['--version'], { encoding: 'utf8' }).status === 0;
  const fromEnv = process.env[envVar];
  if (fromEnv && works(fromEnv)) return fromEnv;
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) if (dir && !dir.includes('mise/shims') && works(join(dir, name))) return join(dir, name);
  const root = join(homedir(), '.local/share/mise/installs', miseDir);
  if (!existsSync(root)) return null;
  for (const v of readdirSync(root).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).toSorted().toReversed()) if (works(join(root, v, inner(v)))) return join(root, v, inner(v));
  return null;
}

test('actionlint (with its shellcheck pass) and shellcheck are clean on the bedrock workflow, what the kit hands out and the hook entries', (t) => {
  const shellcheck = tool('shellcheck', 'SHELLCHECK', 'shellcheck', (v) => `shellcheck-v${v}/shellcheck`);
  const actionlint = tool('actionlint', 'ACTIONLINT', 'aqua-rhysd-actionlint', () => 'actionlint');
  assert.ok(shellcheck, 'shellcheck not found: set SHELLCHECK or install it');
  assert.ok(actionlint, 'actionlint not found: set ACTIONLINT or install it');
  const workflows = [join(ROOT, 'packages', 'teeth', 'templates', 'verify.yml'), join(ROOT, '.github', 'workflows', 'verify.yml')];
  // The workflows a repo really gets are written by kitFiles, not kept as a file: 3.14.1 handed out one this gate refuses.
  const stamped = mkdtempSync(join(tmpdir(), 'siso-stamped-'));
  t.after(() => { rmSync(stamped, { recursive: true, force: true }); });
  const shop = { name: 'shop', role: 'client', liveHosts: [], trunks: ['main'], owners: [], protectedPaths: [], skills: [] } as const;
  const given = kitFiles(shop, 'a'.repeat(40)).filter((f) => f.path.startsWith('.github/workflows/'));
  assert.ok(given.some((f) => f.path.endsWith('/verify.yml')), 'the kit hands out no verify.yml');
  for (const f of given) { const at = join(stamped, f.path); mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, f.body); workflows.push(at); }
  const al = spawnSync(actionlint, ['-shellcheck', shellcheck, ...workflows], { encoding: 'utf8' });
  assert.equal(al.status, 0, al.stdout + al.stderr);
  const hooks = readdirSync(join(ROOT, '.agents', 'hooks')).filter((f) => f.endsWith('.sh')).map((f) => join(ROOT, '.agents', 'hooks', f));
  assert.ok(hooks.length >= 6);
  const sc = spawnSync(shellcheck, ['-x', '-s', 'sh', '-P', 'SCRIPTDIR', ...hooks], { encoding: 'utf8' });
  assert.equal(sc.status, 0, sc.stdout + sc.stderr);
  const version = (bin: string): string => (spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout.match(/\d+\.\d+\.\d+/) ?? ['?'])[0];
  recordScore('host-lint', { actionlint: { version: version(actionlint), exit: al.status, files: ['packages/teeth/templates/verify.yml', '.github/workflows/verify.yml', ...given.map((f) => `kit:${f.path}`)] }, shellcheck: { version: version(shellcheck), exit: sc.status, files: hooks.length } });
});
