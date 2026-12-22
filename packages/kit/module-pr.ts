// Copied modules: a new version reaches every client that copied one, as a tested pull request.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GRAFTABLE_MODULES, upgradeGraftModules } from './adopt.ts';
import type { GraftUpgrade } from './adopt.ts';
import { deliverEnv, edgeRef, frozenPaths, git, removeWt, run } from './auto-update.ts';
import { KIT_ROOT } from './kit.ts';

export interface ModulePr extends Partial<GraftUpgrade> {
  readonly ok: boolean; readonly reason?: string; readonly branch?: string; readonly url?: string; readonly draft?: boolean
}
const section = (title: string, items: readonly string[]): string =>
  (items.length > 0 ? `\n**${title}**\n${items.map((i) => `- ${i}`).join('\n')}\n` : '');

/**
 * Open a pull request that brings the client's copied modules up to this checkout: upstream's changes merged with the
 * client's own edits, and each module's test run on the result. It is a draft when a person has to settle something.
 */
export function upgradeModulesByPr(repo: string, opts: { readonly kitRoot?: string; readonly gh?: string } = {}): ModulePr {
  const kitRoot = opts.kitRoot ?? KIT_ROOT, gh = opts.gh ?? 'gh';
  const { ref, findings } = edgeRef(kitRoot);
  if (findings[0]) return { ok: false, reason: `${findings[0].code}: ${findings[0].message}` };
  if (!git(repo, 'fetch', '-q', 'origin').ok) return { ok: false, reason: 'NO_ORIGIN: the client has no origin to open a pull request on' };
  if (!git(repo, 'rev-parse', '-q', '--verify', 'origin/HEAD').ok) git(repo, 'remote', 'set-head', 'origin', '--auto');
  const ours = '.[]|select(.headRefName|startswith("upstream/"))|.url';
  const open = run(repo, [gh, 'pr', 'list', '--state', 'open', '--limit', '200', '--json', 'headRefName,url', '--jq', ours]);
  if (!open.ok) return { ok: false, reason: `gh pr list: ${open.out}` };
  if (open.out !== '') return { ok: true, url: open.out.split('\n')[0] ?? '', reason: 'ALREADY_OPEN' }; // one at a time: a newer version waits for it
  const branch = `upstream/${ref.slice(0, 12)}`, stage = mkdtempSync(join(tmpdir(), 'siso-land-wt-'));
  const cut = git(repo, 'worktree', 'add', '-q', '-b', branch, stage, 'origin/HEAD');
  if (!cut.ok) { rmSync(stage, { recursive: true, force: true }); return { ok: false, reason: `BRANCH_EXISTS: ${cut.out}` }; }
  try {
    const res = upgradeGraftModules(stage, kitRoot, { markers: true }), { touched, blocked } = frozenPaths(stage);
    if (blocked.length > 0) return { ok: false, reason: `FROZEN_PATH_BLOCKED: ${blocked.slice(0, 5).join(', ')}`, branch };
    if (touched.length === 0) return { ok: res.conflicts.length === 0, reason: res.conflicts.length === 0 ? 'UP_TO_DATE' : 'CONFLICTS', ...res };
    git(stage, 'add', '-A'); // before the tests, so nothing a test writes is committed
    const env = deliverEnv(kitRoot);
    const failed = GRAFTABLE_MODULES.filter((m) => res.upgraded.includes(m.id) && !run(stage, ['sh', '-c', m.ciHook], env).ok).map((m) => m.ciHook);
    const title = `Upgrade ${res.upgraded.join(', ')} from upstream`, draft = res.conflicts.length + failed.length > 0;
    const body = `Brings the copied modules up to upstream \`${ref.slice(0, 12)}\`: ${res.upgraded.join(', ')}.\n${
      section('Your edits, kept on top of the new version (`adopt --offer` sends them upstream)', res.kept)}${
      section('To settle here: both versions are marked in the file', res.conflicts.map((c) => `${c.path}: ${c.reason}`))}${
      section('Tests that fail on this branch', failed.map((f) => `\`${f}\``))}`;
    const c = git(stage, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title);
    if (!c.ok) return { ok: false, reason: `COMMIT_FAILED: ${c.out}`, branch };
    const pushed = git(stage, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    if (!pushed.ok) return { ok: false, reason: `push: ${pushed.out}`, branch };
    const made = run(stage, [gh, 'pr', 'create', '--head', branch, '--title', title, '--body', body, ...(draft ? ['--draft'] : [])]);
    if (!made.ok) {
      git(stage, 'push', '-q', 'origin', `:refs/heads/${branch}`); // a branch without its pull request would block the next run
      return { ok: false, reason: `gh pr create: ${made.out}`, branch };
    }
    return { ok: true, branch, url: made.out.split('\n').at(-1) ?? '', draft, ...res };
  } catch (err) {
    return { ok: false, reason: `UNEXPECTED_ERROR: ${err instanceof Error ? err.message : String(err)}`, branch };
  } finally { removeWt(repo, stage); git(repo, 'branch', '-D', '-q', branch); }
}
