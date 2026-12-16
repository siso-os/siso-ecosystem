// siso-worktree-spawn: 1 command creates an isolated git worktree + .leaf-scope.json,
// hard-refusing overlapping active globs, mega-scopes, and _data/scratch double-work.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildPreCommitHookScript } from './fleet-sync.ts';
import {
  LEAF_SCOPE_FILE,
  parseLeafScope,
  validateNewLeafScope,
  type EffortLevel,
  type LeafScope,
} from './scope.ts';

export interface SpawnLeafOptions {
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly lane: string;
  readonly baseRef?: string;
  readonly ownedGlobs: readonly string[];
  readonly deliverables?: number;
  readonly maxFiles?: number;
  readonly effort?: EffortLevel;
  readonly oneWayDoor?: boolean;
  readonly installPreCommitHook?: boolean;
  readonly nowIso?: string;
}

export function gitRun(args: readonly string[], cwd: string): string {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.status !== 0) {
    throw new Error(`GIT_FAILED git ${args.join(' ')}: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

export function listActiveLeafScopes(repoRoot: string): LeafScope[] {
  const raw = gitRun(['worktree', 'list', '--porcelain'], repoRoot);
  const scopes: LeafScope[] = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    const scopePath = join(wt, LEAF_SCOPE_FILE);
    if (existsSync(scopePath)) scopes.push(parseLeafScope(readFileSync(scopePath, 'utf8')));
  }
  return scopes;
}

function ensureExcludeScopeFile(repoRoot: string): void {
  const common = gitRun(['rev-parse', '--path-format=absolute', '--git-common-dir'], repoRoot);
  const excludePath = join(common, 'info', 'exclude');
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  if (!existing.split('\n').includes(LEAF_SCOPE_FILE)) {
    writeFileSync(excludePath, `${existing}${existing.endsWith('\n') || existing === '' ? '' : '\n'}${LEAF_SCOPE_FILE}\n`);
  }
}

export function spawnLeafWorktree(opts: SpawnLeafOptions): LeafScope {
  const active = listActiveLeafScopes(opts.repoRoot);
  const branch = `leaf/${opts.lane}`;
  const worktree = resolve(opts.worktreeRoot, opts.lane);
  const candidate = {
    lane: opts.lane,
    branch,
    worktree,
    deliverables: opts.deliverables ?? 1,
    maxFiles: opts.maxFiles ?? 12,
    effort: opts.effort ?? 'medium',
    oneWayDoor: opts.oneWayDoor ?? false,
    ownedGlobs: [...opts.ownedGlobs],
  };
  const violations = validateNewLeafScope(candidate, active);
  if (violations.length > 0) {
    throw new Error(violations.map((v) => `${v.code}: ${v.message}`).join('\n'));
  }

  mkdirSync(dirname(worktree), { recursive: true });
  ensureExcludeScopeFile(opts.repoRoot);
  gitRun(['worktree', 'add', '-b', branch, worktree, opts.baseRef ?? 'HEAD'], opts.repoRoot);
  const scope: LeafScope = {
    schema: 'siso.leaf-scope/1',
    ...candidate,
    createdAt: opts.nowIso ?? new Date().toISOString(),
  };
  writeFileSync(join(worktree, LEAF_SCOPE_FILE), `${JSON.stringify(scope, null, 2)}\n`);
  if (opts.installPreCommitHook) {
    const common = gitRun(['rev-parse', '--path-format=absolute', '--git-common-dir'], worktree);
    const hookPath = join(common, 'hooks', 'pre-commit');
    mkdirSync(dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, buildPreCommitHookScript());
    chmodSync(hookPath, 0o755);
  }
  return scope;
}
