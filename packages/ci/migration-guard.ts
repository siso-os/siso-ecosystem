// Pre-merge SQL migration sequence collision detector (`siso ci migrations`).
// Detects pr-vs-trunk, pr-vs-pr, and pr-internal sequence collisions and reports the exact next free number.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export interface MigrationClaim {
  readonly dir: string;
  readonly number: number;
  readonly file: string;
}

export interface PrMigrations {
  readonly pr: number;
  readonly files: readonly string[];
}

export interface MigrationCollision {
  readonly kind: 'pr-vs-trunk' | 'pr-vs-pr' | 'pr-internal';
  readonly pr: number;
  readonly file: string;
  readonly against: string;
  readonly nextFree: number;
}

function migrationPattern(rootDir: string): RegExp {
  const escaped = rootDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/+$/, '');
  return new RegExp(`^(${escaped}(?:/[\\w-]+)*)/(\\d{4})_[\\w.-]+\\.sql$`);
}

export function claimOf(path: string, rootDir = 'db/migrations'): MigrationClaim | null {
  const m = migrationPattern(rootDir).exec(path);
  return m === null ? null : { dir: m[1] ?? '', number: Number(m[2]), file: path };
}

const pad = (n: number): string => String(n).padStart(4, '0');

/** Detect migration number collisions in queue order against trunk and earlier PRs. */
export function detectMigrationCollisions(
  trunkFiles: readonly string[],
  queue: readonly PrMigrations[],
  rootDir = 'db/migrations',
): MigrationCollision[] {
  const holder = new Map<string, string>();
  const highest = new Map<string, number>();
  const take = (c: MigrationClaim, by: string): void => {
    holder.set(`${c.dir}#${c.number}`, by);
    highest.set(c.dir, Math.max(highest.get(c.dir) ?? 0, c.number));
  };
  const trunkSet = new Set(trunkFiles);
  for (const f of trunkFiles) {
    const c = claimOf(f, rootDir);
    if (c !== null) take(c, `trunk ${f}`);
  }
  const trunkHighest = new Map(highest);
  const out: MigrationCollision[] = [];
  for (const p of queue) {
    const mine = new Map<string, string>();
    const claims = p.files
      .filter((f) => !trunkSet.has(f))
      .map((f) => claimOf(f, rootDir))
      .filter((c): c is MigrationClaim => c !== null)
      .toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    for (const c of claims) {
      const key = `${c.dir}#${c.number}`;
      const next = (highest.get(c.dir) ?? 0) + 1;
      const owner = holder.get(key);
      const inside = mine.get(key);
      if (inside !== undefined) out.push({ kind: 'pr-internal', pr: p.pr, file: c.file, against: inside, nextFree: next });
      else if (owner !== undefined) {
        const kind = owner.startsWith('trunk ') ? 'pr-vs-trunk' : 'pr-vs-pr';
        out.push({ kind, pr: p.pr, file: c.file, against: owner, nextFree: next });
      }
      else if (c.number <= (trunkHighest.get(c.dir) ?? 0)) {
        const top = pad(trunkHighest.get(c.dir) ?? 0);
        out.push({ kind: 'pr-vs-trunk', pr: p.pr, file: c.file, against: `trunk ${c.dir} is already at ${top}`, nextFree: next });
      }
      else {
        mine.set(key, c.file);
        take(c, `PR #${p.pr} ${c.file}`);
      }
    }
  }
  return out;
}

export function describeMigrationCollision(c: MigrationCollision): string {
  return `PR #${c.pr} ${c.file}: ${c.kind} with ${c.against}; renumber it to ${pad(c.nextFree)}`;
}

function parseOpenPrs(text: string): PrMigrations[] {
  const v = parseJson(text);
  if (!Array.isArray(v)) throw new RangeError('--open-prs must be a JSON array of {pr, files}');
  return v.map((x: unknown, i) => {
    if (!isRecord(x)) throw new RangeError(`--open-prs[${i}] must be an object`);
    const pr = x['pr'], files = x['files'];
    if (typeof pr !== 'number' || !Number.isInteger(pr) || pr < 1) throw new RangeError(`--open-prs[${i}].pr must be a positive integer`);
    if (!Array.isArray(files) || !files.every((f: unknown) => typeof f === 'string')) throw new RangeError(`--open-prs[${i}].files must be strings`);
    return { pr, files };
  });
}

export function migrationsMain(argv: readonly string[], defaultRepo: string, out: (s: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    out('usage: siso ci migrations --base REF [--root DIR] [--dir db/migrations] [--pr N] [--open-prs FILE.json]\n');
    return 0;
  }
  const flag = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  try {
    const base = flag('--base');
    if (base === undefined || !/^[\w./~^@-]+$/.test(base) || base.startsWith('-')) throw new RangeError('--base REF is required');
    const root = resolve(flag('--root') ?? defaultRepo);
    const migDir = flag('--dir') ?? 'db/migrations';
    if (!/^[\w./-]+$/.test(migDir) || migDir.includes('..') || migDir.startsWith('/')) throw new RangeError('--dir must be a safe repo-relative path');
    const prRaw = flag('--pr');
    if (prRaw !== undefined && !/^[1-9]\d*$/.test(prRaw)) throw new RangeError('--pr must be a positive integer');
    const pr = prRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(prRaw);
    const git = (...a: string[]): string[] => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).split('\n').filter((l) => l !== '');
    const trunk = git('ls-tree', '-r', '--name-only', base, '--', migDir);
    const added = git('diff', '--name-only', '--diff-filter=A', `${base}...HEAD`, '--', migDir);
    const others = flag('--open-prs');
    const queue = [...(others === undefined ? [] : parseOpenPrs(readFileSync(others, 'utf8'))).filter((p) => p.pr !== pr), { pr, files: added }]
      .toSorted((a, b) => a.pr - b.pr);
    const found = detectMigrationCollisions(trunk, queue, migDir);
    for (const c of found) out(`${describeMigrationCollision(c)}\n`);
    out(`ci migrations: ${found.length === 0 ? 'clean' : `${found.length} collision(s)`} (${queue.length} PR(s) checked against ${base})\n`);
    return found.length === 0 ? 0 : 1;
  } catch (e) {
    out(`ci migrations: ${e instanceof Error ? e.message : String(e)}\n`);
    return e instanceof RangeError ? 2 : 1;
  }
}
