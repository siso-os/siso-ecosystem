// Read-only checks for the five federated laws in ECOSYSTEM.json. test/repo.test.ts holds Bedrock to them too.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { field, isRecord, readJsonOrNull, sha256 } from '../contract/contract.api.ts';

export const ROLES = ['core', 'pack', 'client', 'data', 'source'] as const;
export type Role = (typeof ROLES)[number];
export const LIMITS = { repoBytes: 128 * 1024 * 1024, blobBytes: 2 * 1024 * 1024, bootBytes: 4096 } as const;
export const BOOT_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
export interface LawFinding { readonly law: string; readonly message: string }

export const LOCK = 'kit.lock', LOCK_SCHEMA = 'siso.kit-lock/2';
export interface RepoSize { readonly bytes: number; readonly reason: string }
export const validRepoSize = (v: unknown): v is RepoSize => isRecord(v) && typeof v['bytes'] === 'number' && Number.isSafeInteger(v['bytes'])
  && v['bytes'] > 0 && typeof v['reason'] === 'string' && v['reason'].trim() !== '';

/** sha256(key)[:3] as a number: 4,096 shards, stable across languages and machines. */
export const shardOf = (key: string): number => Number.parseInt(sha256(key).slice(0, 3), 16);

const SKIP = new Set(['.git', 'node_modules', '.out', 'scratch', '.siso', '.bedrock', 'coverage']);

/** The repo's files as git sees them (tracked plus untracked, not ignored); a plain walk when it is not a git repo. */
export function repoFiles(root: string): string[] {
  if (existsSync(join(root, '.git'))) {
    const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
    if (r.status === 0) return r.stdout.split('\0').filter((f) => f !== '' && existsSync(join(root, f))).toSorted();
  }
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(join(root, dir))) {
      if (SKIP.has(name)) continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (statSync(join(root, rel)).isDirectory()) visit(rel);
      else out.push(rel);
    }
  };
  visit('');
  return out.toSorted();
}

export function checkLaws(root: string, files: readonly string[] = repoFiles(root), sizes?: ReadonlyMap<string, number>): LawFinding[] {
  const out: LawFinding[] = [];
  if (existsSync(join(root, '.gitmodules'))) out.push({ law: 'no-submodules', message: '.gitmodules exists: submodules are banned (CVE-2025-48384, a crafted submodule path writes outside the repo on clone)' });
  let total = 0;
  for (const f of files) {
    const size = sizes?.get(f) ?? statSync(join(root, f)).size;
    total += size;
    if (size > LIMITS.blobBytes) out.push({ law: 'blob-size', message: `${f} is ${size} bytes, over the ${LIMITS.blobBytes}-byte blob cap: keep data outside the repo` });
  }
  const lock = readJsonOrNull(join(root, LOCK)), repoSize = field(field(lock, 'params'), 'repoSize');
  const cap = field(lock, 'schema') === LOCK_SCHEMA && validRepoSize(repoSize) ? repoSize.bytes : LIMITS.repoBytes;
  if (total > cap) out.push({ law: 'repo-size', message: `the tree is ${total} bytes, over the ${cap}-byte repo cap` });
  for (const b of BOOT_FILES) {
    const p = join(root, b);
    if (!existsSync(p)) out.push({ law: 'boot-bytes', message: `${b} is missing: every repo boots an agent from it` });
    else if (statSync(p).size > LIMITS.bootBytes) out.push({ law: 'boot-bytes', message: `${b} is ${statSync(p).size} bytes, over the ${LIMITS.bootBytes}-byte boot ceiling` });
  }
  const flows = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  if (flows.length === 0) out.push({ law: 'tz-utc', message: 'no CI workflow: every repo runs its checks in CI with TZ=UTC' });
  for (const f of flows) {
    if (!/^\s+TZ:\s*['"]?UTC['"]?\s*$/m.test(readFileSync(join(root, f), 'utf8'))) out.push({ law: 'tz-utc', message: `${f} does not pin TZ: UTC` });
  }
  return out;
}
