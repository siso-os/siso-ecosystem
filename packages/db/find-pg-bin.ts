// SPDX-License-Identifier: MIT
// Cross-OS PG16 binary discovery + FOR UPDATE -> FOR NO KEY UPDATE lock safety check.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export type PgBinTool = 'initdb' | 'pg_ctl' | 'postgres' | 'psql' | 'pg_dump' | 'pg_restore' | 'createdb' | 'pg_isready';
export interface FindPgBinOptions {
  readonly env?: Readonly<Record<string, string | undefined>>; readonly platform?: NodeJS.Platform; readonly home?: string;
  readonly exists?: (path: string) => boolean; readonly listDir?: (path: string) => readonly string[];
  readonly versionOf?: (bin: string) => string | null;
}
const PLATFORM_DIRS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ['/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin'],
  linux: ['/usr/lib/postgresql/16/bin', '/usr/pgsql-16/bin'],
};
const safeList = (dir: string): readonly string[] => { try { return readdirSync(dir); } catch { return []; } };
const defaultVersion = (bin: string): string | null => {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? r.stdout : null;
};
export function pgBinCandidates(opts: FindPgBinOptions = {}): readonly { readonly dir: string; readonly pinned: boolean }[] {
  const env = opts.env ?? process.env, platform = opts.platform ?? process.platform, list = opts.listDir ?? safeList;
  const mise = join(opts.home ?? homedir(), '.local', 'share', 'mise', 'installs', 'postgres');
  const minor = (v: string): number => Number(v.split('.')[1] ?? '0');
  const miseDirs = list(mise).filter((v) => /^16(?:\.|$)/.test(v)).toSorted((a, b) => minor(b) - minor(a)).map((v) => join(mise, v, 'bin'));
  const out: { dir: string; pinned: boolean }[] = [];
  const explicit = env['PG_BIN'] ?? '';
  if (explicit !== '') out.push({ dir: explicit, pinned: true });
  for (const dir of [...miseDirs, ...(PLATFORM_DIRS[platform] ?? [])]) out.push({ dir, pinned: true });
  for (const dir of ['/usr/bin', ...(env['PATH'] ?? '').split(delimiter)]) if (dir !== '') out.push({ dir, pinned: false });
  return out;
}
export function findPgBin(tool: PgBinTool, opts: FindPgBinOptions = {}): string | null {
  const exists = opts.exists ?? existsSync, versionOf = opts.versionOf ?? defaultVersion;
  for (const c of pgBinCandidates(opts)) {
    const bin = join(c.dir, tool);
    if (!exists(bin)) continue;
    if (c.pinned || /\b16(?:\.\d+)+\b/.test(versionOf(bin) ?? '')) return bin;
  }
  return null;
}

export interface LockFinding { readonly line: number; readonly lock: string; readonly recommend: string }
export interface LockSafety { readonly safe: boolean; readonly findings: readonly LockFinding[]; readonly fixed: string }
const POLICY_HEAD = /\bCREATE\s+POLICY\b[\s\S]*\bON\s+[\w."]+\s*(?:AS\s+(?:PERMISSIVE|RESTRICTIVE)\s*)?$/i;
const ident = (s: string): string => s.replace(/"/g, '').toLowerCase();

export function checkForUpdateLockSafety(sql: string, keyColumns: readonly string[] = []): LockSafety {
  const keys = new Set(keyColumns.map(ident));
  const sets = [...sql.matchAll(/\bSET\s+([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$)/gi)].flatMap((m) =>
    [...(m[1] ?? '').matchAll(/(?:^|,)\s*([\w"]+)\s*=/g)].map((c) => ident(c[1] ?? '')));
  const keyWrite = /\bDELETE\s+FROM\b/i.test(sql) || sets.some((c) => keys.has(c));
  const findings: LockFinding[] = [], spans: { readonly at: number; readonly len: number }[] = [];
  if (!keyWrite) {
    for (const m of sql.matchAll(/\bFOR\s+UPDATE\b/gi)) {
      const head = sql.slice(Math.max(0, m.index - 400), m.index);
      if (POLICY_HEAD.test(head.slice(head.lastIndexOf(';') + 1))) continue;
      const line = sql.slice(0, m.index).split('\n').length;
      findings.push({ line, lock: m[0], recommend: 'FOR NO KEY UPDATE: no conflict with the FOR KEY SHARE an FK child insert takes' });
      spans.push({ at: m.index, len: m[0].length });
    }
  }
  const fixed = spans.toReversed().reduce((s, x) => `${s.slice(0, x.at)}FOR NO KEY UPDATE${s.slice(x.at + x.len)}`, sql);
  return { safe: findings.length === 0, findings, fixed };
}
