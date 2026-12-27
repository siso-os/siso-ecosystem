// Pre-merge SQL migration collision and forward-only guard (`siso ci migrations`).
// Supports legacy 4-digit sequential prefixes (`NNNN_*.sql`), UTC 14-digit timestamp prefixes (`YYYYMMDDHHMMSS_*.sql`),
// and hybrid transitions with frozen legacy prefixes plus committed-migration immutability checks.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type MigrationFormat = 'sequential' | 'timestamp';
export type MigrationMode = 'sequential' | 'timestamp' | 'hybrid';
export type MigrationCollisionKind =
  | 'pr-vs-trunk'
  | 'pr-vs-pr'
  | 'pr-internal'
  | 'invalid-timestamp'
  | 'invalid-prefix'
  | 'out-of-order'
  | 'mutated-migration'
  | 'deleted-migration';

export interface MigrationGuardOptions {
  readonly rootDir?: string;
  readonly mode?: MigrationMode;
  readonly frozenThrough?: number;
  readonly strictChronological?: boolean;
}

export interface MigrationClaim {
  readonly dir: string;
  readonly number: number;
  readonly prefix: string;
  readonly format: MigrationFormat;
  readonly file: string;
}

export interface PrMigrations {
  readonly pr: number;
  readonly files: readonly string[];
  readonly modified?: readonly string[];
  readonly deleted?: readonly string[];
}

export interface MigrationCollision {
  readonly kind: MigrationCollisionKind;
  readonly pr: number;
  readonly file: string;
  readonly against: string;
  readonly nextFree: number;
}

const pad = (n: number): string => String(n).padStart(4, '0');
const formatPrefix = (n: number): string => (n >= 10_000_000_000_000 ? String(n).padStart(14, '0') : pad(n));

function parseMode(raw: string | undefined): MigrationMode {
  if (raw === undefined || raw === 'hybrid') return 'hybrid';
  if (raw === 'sequential' || raw === 'timestamp') return raw;
  throw new RangeError('--mode must be sequential, timestamp, or hybrid');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sqlPathPattern(rootDir: string): RegExp {
  const escaped = escapeRegExp(rootDir.replace(/\/+$/, ''));
  return new RegExp(`^(${escaped}(?:/[\\w-]+)*)/([^/]+)\\.sql$`);
}

function isValidUtcTimestamp(prefix: string): boolean {
  if (!/^\d{14}$/.test(prefix)) return false;
  const year = Number(prefix.slice(0, 4));
  const month = Number(prefix.slice(4, 6));
  const day = Number(prefix.slice(6, 8));
  const hour = Number(prefix.slice(8, 10));
  const minute = Number(prefix.slice(10, 12));
  const second = Number(prefix.slice(12, 14));
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === day
    && dt.getUTCHours() === hour
    && dt.getUTCMinutes() === minute
    && dt.getUTCSeconds() === second;
}

function nextUtcTimestamp(ts: number): number {
  const raw = String(ts).padStart(14, '0');
  if (!isValidUtcTimestamp(raw)) return 0;
  const dt = new Date(Date.UTC(
    Number(raw.slice(0, 4)),
    Number(raw.slice(4, 6)) - 1,
    Number(raw.slice(6, 8)),
    Number(raw.slice(8, 10)),
    Number(raw.slice(10, 12)),
    Number(raw.slice(12, 14)),
  ) + 1000);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const next = `${String(dt.getUTCFullYear()).padStart(4, '0')}${p2(dt.getUTCMonth() + 1)}`
    + `${p2(dt.getUTCDate())}${p2(dt.getUTCHours())}${p2(dt.getUTCMinutes())}${p2(dt.getUTCSeconds())}`;
  return Number(next);
}

function resolveOpts(rootDirOrOpts: string | MigrationGuardOptions, modeOverride?: MigrationMode): {
  readonly rootDir: string;
  readonly mode: MigrationMode;
  readonly frozenThrough: number | undefined;
  readonly strictChronological: boolean;
} {
  if (typeof rootDirOrOpts === 'string') {
    return {
      rootDir: rootDirOrOpts,
      mode: modeOverride ?? 'hybrid',
      frozenThrough: undefined,
      strictChronological: false,
    };
  }
  return {
    rootDir: rootDirOrOpts.rootDir ?? 'db/migrations',
    mode: modeOverride ?? rootDirOrOpts.mode ?? 'hybrid',
    frozenThrough: rootDirOrOpts.frozenThrough,
    strictChronological: rootDirOrOpts.strictChronological ?? false,
  };
}

export function claimOf(
  path: string,
  rootDirOrOpts: string | MigrationGuardOptions = 'db/migrations',
  mode?: MigrationMode,
): MigrationClaim | null {
  const { rootDir, mode: effectiveMode } = resolveOpts(rootDirOrOpts, mode);
  const m = sqlPathPattern(rootDir).exec(path);
  if (m === null) return null;
  const dir = m[1] ?? '';
  const stem = m[2] ?? '';
  const pm = /^(\d+)_[\w.-]+$/.exec(stem);
  if (pm === null) return null;
  const prefix = pm[1] ?? '';
  if (prefix.length === 4) {
    if (effectiveMode === 'timestamp') return null;
    return { dir, number: Number(prefix), prefix, format: 'sequential', file: path };
  }
  if (prefix.length === 14) {
    if (effectiveMode === 'sequential' || !isValidUtcTimestamp(prefix)) return null;
    return { dir, number: Number(prefix), prefix, format: 'timestamp', file: path };
  }
  return null;
}

function compareClaims(a: MigrationClaim, b: MigrationClaim): number {
  if (a.dir !== b.dir) return a.dir < b.dir ? -1 : 1;
  if (a.format !== b.format) return a.format === 'sequential' ? -1 : 1;
  if (a.number !== b.number) return a.number - b.number;
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

/** Detect migration collisions, invalid timestamps/prefixes, and committed-migration mutations in queue order. */
export function detectMigrationCollisions(
  trunkFiles: readonly string[],
  queue: readonly PrMigrations[],
  rootDirOrOpts: string | MigrationGuardOptions = 'db/migrations',
): MigrationCollision[] {
  const { rootDir, mode, frozenThrough, strictChronological } = resolveOpts(rootDirOrOpts);
  const sqlRe = sqlPathPattern(rootDir);
  const holder = new Map<string, string>();
  const highestSeq = new Map<string, number>();
  const highestTs = new Map<string, number>();

  const take = (c: MigrationClaim, by: string): void => {
    holder.set(`${c.dir}#${c.prefix}`, by);
    if (c.format === 'sequential') highestSeq.set(c.dir, Math.max(highestSeq.get(c.dir) ?? 0, c.number));
    else highestTs.set(c.dir, Math.max(highestTs.get(c.dir) ?? 0, c.number));
  };

  const trunkSet = new Set(trunkFiles);
  for (const f of trunkFiles) {
    const c = claimOf(f, rootDir, 'hybrid');
    if (c !== null) take(c, `trunk ${f}`);
  }
  const trunkHighestSeq = new Map(highestSeq);
  const trunkHighestTs = new Map(highestTs);
  const nextFreeSeq = (dir: string): number => (highestSeq.get(dir) ?? 0) + 1;
  const nextFreeTs = (dir: string): number => {
    const hi = highestTs.get(dir);
    return hi === undefined ? 0 : nextUtcTimestamp(hi);
  };

  const out: MigrationCollision[] = [];
  for (const p of queue) {
    for (const f of (p.deleted ?? []).toSorted()) {
      if (trunkSet.has(f) && sqlRe.test(f)) {
        out.push({
          kind: 'deleted-migration',
          pr: p.pr,
          file: f,
          against: `committed trunk migration ${f} cannot be deleted`,
          nextFree: 0,
        });
      }
    }
    for (const f of (p.modified ?? []).toSorted()) {
      if (trunkSet.has(f) && sqlRe.test(f)) {
        out.push({
          kind: 'mutated-migration',
          pr: p.pr,
          file: f,
          against: `committed trunk migration ${f} is immutable`,
          nextFree: 0,
        });
      }
    }

    const mine = new Map<string, string>();
    const validClaims: MigrationClaim[] = [];
    const added = p.files.filter((f) => !trunkSet.has(f)).toSorted();
    for (const f of added) {
      const m = sqlRe.exec(f);
      if (m === null) continue;
      const dir = m[1] ?? '';
      const stem = m[2] ?? '';
      const pm = /^(\d+)_[\w.-]+$/.exec(stem);
      if (pm === null) {
        if (/^\d/.test(stem)) {
          out.push({
            kind: 'invalid-prefix',
            pr: p.pr,
            file: f,
            against: 'migration name must match NNNN_<name>.sql or YYYYMMDDHHMMSS_<name>.sql',
            nextFree: mode === 'timestamp' ? nextFreeTs(dir) : nextFreeSeq(dir),
          });
        }
        continue;
      }
      const prefix = pm[1] ?? '';
      if (prefix.length === 14) {
        if (mode === 'sequential') {
          out.push({
            kind: 'invalid-prefix',
            pr: p.pr,
            file: f,
            against: 'sequential mode requires 4-digit NNNN_<name>.sql prefix',
            nextFree: nextFreeSeq(dir),
          });
        } else if (!isValidUtcTimestamp(prefix)) {
          out.push({
            kind: 'invalid-timestamp',
            pr: p.pr,
            file: f,
            against: `invalid UTC timestamp "${prefix}" (expected valid YYYYMMDDHHMMSS)`,
            nextFree: nextFreeTs(dir),
          });
        } else {
          validClaims.push({ dir, number: Number(prefix), prefix, format: 'timestamp', file: f });
        }
        continue;
      }
      if (prefix.length === 4) {
        if (mode === 'timestamp') {
          out.push({
            kind: 'invalid-prefix',
            pr: p.pr,
            file: f,
            against: 'timestamp mode requires 14-digit YYYYMMDDHHMMSS_<name>.sql prefix',
            nextFree: nextFreeTs(dir),
          });
        } else if (mode === 'hybrid' && frozenThrough !== undefined) {
          out.push({
            kind: 'invalid-prefix',
            pr: p.pr,
            file: f,
            against: `sequential prefix ${prefix} is frozen through ${pad(frozenThrough)}; use YYYYMMDDHHMMSS_<name>.sql`,
            nextFree: nextFreeTs(dir),
          });
        } else if (mode === 'hybrid' && trunkHighestTs.has(dir)) {
          const topTs = formatPrefix(trunkHighestTs.get(dir) ?? 0);
          out.push({
            kind: 'invalid-prefix',
            pr: p.pr,
            file: f,
            against: `trunk ${dir} already uses UTC timestamps (${topTs}); use YYYYMMDDHHMMSS_<name>.sql`,
            nextFree: nextFreeTs(dir),
          });
        } else {
          validClaims.push({ dir, number: Number(prefix), prefix, format: 'sequential', file: f });
        }
        continue;
      }
      out.push({
        kind: prefix.length >= 6 ? 'invalid-timestamp' : 'invalid-prefix',
        pr: p.pr,
        file: f,
        against: `invalid migration prefix "${prefix}" (expected 4-digit NNNN or 14-digit YYYYMMDDHHMMSS)`,
        nextFree: prefix.length >= 6 ? nextFreeTs(dir) : nextFreeSeq(dir),
      });
    }

    for (const c of validClaims.toSorted(compareClaims)) {
      const key = `${c.dir}#${c.prefix}`;
      const next = c.format === 'timestamp' ? nextFreeTs(c.dir) : nextFreeSeq(c.dir);
      const owner = holder.get(key);
      const inside = mine.get(key);
      if (inside !== undefined) {
        out.push({ kind: 'pr-internal', pr: p.pr, file: c.file, against: inside, nextFree: next });
      } else if (owner !== undefined) {
        const kind = owner.startsWith('trunk ') ? 'pr-vs-trunk' : 'pr-vs-pr';
        out.push({ kind, pr: p.pr, file: c.file, against: owner, nextFree: next });
      } else if (c.format === 'sequential' && c.number <= (trunkHighestSeq.get(c.dir) ?? 0)) {
        const top = pad(trunkHighestSeq.get(c.dir) ?? 0);
        out.push({ kind: 'pr-vs-trunk', pr: p.pr, file: c.file, against: `trunk ${c.dir} is already at ${top}`, nextFree: next });
      } else if (
        c.format === 'timestamp'
        && strictChronological
        && trunkHighestTs.has(c.dir)
        && c.number <= (trunkHighestTs.get(c.dir) ?? 0)
      ) {
        const top = formatPrefix(trunkHighestTs.get(c.dir) ?? 0);
        out.push({ kind: 'out-of-order', pr: p.pr, file: c.file, against: `trunk ${c.dir} is already at ${top}`, nextFree: next });
      } else {
        mine.set(key, c.file);
        take(c, `PR #${p.pr} ${c.file}`);
      }
    }
  }
  return out;
}

export function describeMigrationCollision(c: MigrationCollision): string {
  if (c.kind === 'mutated-migration' || c.kind === 'deleted-migration') {
    return `PR #${c.pr} ${c.file}: ${c.kind} (${c.against}); restore it and add a new forward migration`;
  }
  if (c.kind === 'invalid-timestamp' || c.kind === 'invalid-prefix') {
    const hint = c.nextFree > 0 ? `; e.g. ${formatPrefix(c.nextFree)}` : '';
    return `PR #${c.pr} ${c.file}: ${c.kind} (${c.against})${hint}`;
  }
  const renumber = c.nextFree > 0 ? `; renumber it to ${formatPrefix(c.nextFree)}` : '; use a newer UTC timestamp';
  return `PR #${c.pr} ${c.file}: ${c.kind} with ${c.against}${renumber}`;
}

function readOptionalStringArray(obj: Record<string, unknown>, key: string, idx: number): readonly string[] | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((f: unknown) => typeof f === 'string')) {
    throw new RangeError(`--open-prs[${idx}].${key} must be strings`);
  }
  return val;
}

function parseOpenPrs(text: string): PrMigrations[] {
  const v = parseJson(text);
  if (!Array.isArray(v)) throw new RangeError('--open-prs must be a JSON array of {pr, files}');
  return v.map((x: unknown, i) => {
    if (!isRecord(x)) throw new RangeError(`--open-prs[${i}] must be an object`);
    const pr = x['pr'], files = x['files'];
    if (typeof pr !== 'number' || !Number.isInteger(pr) || pr < 1) {
      throw new RangeError(`--open-prs[${i}].pr must be a positive integer`);
    }
    if (!Array.isArray(files) || !files.every((f: unknown) => typeof f === 'string')) {
      throw new RangeError(`--open-prs[${i}].files must be strings`);
    }
    const modified = readOptionalStringArray(x, 'modified', i);
    const deleted = readOptionalStringArray(x, 'deleted', i);
    return {
      pr,
      files,
      ...(modified !== undefined ? { modified } : {}),
      ...(deleted !== undefined ? { deleted } : {}),
    };
  });
}

function parseDiffStatus(lines: readonly string[]): {
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
} {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const status = line.slice(0, tab).trim();
    const path = line.slice(tab + 1);
    if (status === 'A') added.push(path);
    else if (status === 'D') deleted.push(path);
    else if (status === 'M' || status === 'T') modified.push(path);
  }
  return { added, modified, deleted };
}

export function migrationsMain(argv: readonly string[], defaultRepo: string, out: (s: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(
      'usage: siso ci migrations --base REF [--root DIR] [--dir db/migrations] '
        + '[--mode hybrid|sequential|timestamp] [--frozen-through NNNN] [--strict-order] [--pr N] [--open-prs FILE.json]\n',
    );
    return 0;
  }
  const flag = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  try {
    const base = flag('--base');
    if (base === undefined || !/^[\w./~^@-]+$/.test(base) || base.startsWith('-')) throw new RangeError('--base REF is required');
    const root = resolve(flag('--root') ?? defaultRepo);
    const migDir = flag('--dir') ?? 'db/migrations';
    if (!/^[\w./-]+$/.test(migDir) || migDir.includes('..') || migDir.startsWith('/')) {
      throw new RangeError('--dir must be a safe repo-relative path');
    }
    const mode = parseMode(flag('--mode'));
    const frozenRaw = flag('--frozen-through');
    if (frozenRaw !== undefined && !/^\d{1,4}$/.test(frozenRaw)) {
      throw new RangeError('--frozen-through must be a 1-to-4-digit migration number');
    }
    const frozenThrough = frozenRaw === undefined ? undefined : Number(frozenRaw);
    const strictChronological = argv.includes('--strict-order');
    const prRaw = flag('--pr');
    if (prRaw !== undefined && !/^[1-9]\d*$/.test(prRaw)) throw new RangeError('--pr must be a positive integer');
    const pr = prRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(prRaw);
    const git = (...a: string[]): string[] =>
      execFileSync('git', ['--no-optional-locks', '-C', root, ...a], {
        encoding: 'utf8',
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }).split('\n').filter((l) => l !== '');
    const trunk = git('ls-tree', '-r', '--name-only', base, '--', migDir);
    const diff = parseDiffStatus(git('diff', '--name-status', '--no-renames', `${base}...HEAD`, '--', migDir));
    const others = flag('--open-prs');
    const queue = [
      ...(others === undefined ? [] : parseOpenPrs(readFileSync(others, 'utf8'))).filter((p) => p.pr !== pr),
      { pr, files: diff.added, modified: diff.modified, deleted: diff.deleted },
    ].toSorted((a, b) => a.pr - b.pr);
    const found = detectMigrationCollisions(trunk, queue, {
      rootDir: migDir,
      mode,
      ...(frozenThrough !== undefined ? { frozenThrough } : {}),
      strictChronological,
    });
    for (const c of found) out(`${describeMigrationCollision(c)}\n`);
    out(`ci migrations: ${found.length === 0 ? 'clean' : `${found.length} collision(s)`} (${queue.length} PR(s) checked against ${base})\n`);
    return found.length === 0 ? 0 : 1;
  } catch (e) {
    out(`ci migrations: ${e instanceof Error ? e.message : String(e)}\n`);
    return e instanceof RangeError ? 2 : 1;
  }
}
