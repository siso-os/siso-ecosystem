// The type check of an arrived folder (packages/gates/arrived.ts). The repo's own tsconfig need not read it: a changed or
// untouched release file is checked with the release's settings, and only an error the release did not have counts; a
// file of the repo's own in that folder is checked with the repo's settings, and every error counts.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { field, isRecord, readJsonOrNull } from '../contract/contract.api.ts';
import type { Arrived, V2Finding as Finding } from '../gates/index.ts';

const CODE = /\.[cm]?tsx?$/;
export type Tsc = (cwd: string, config: string) => readonly Finding[];

/** `@scope/name` of each block in the folder, as its package.json exports it. */
function paths(dir: string, folder: string, files: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const manifest of files.filter((f) => f.startsWith(folder) && f.slice(folder.length).split('/').length === 2 && f.endsWith('/package.json'))) {
    const pkg = readJsonOrNull(join(dir, manifest)), name = field(pkg, 'name'), exports = field(pkg, 'exports');
    if (typeof name !== 'string' || !isRecord(exports)) continue;
    for (const [at, to] of Object.entries(exports)) {
      if (typeof to === 'string') out[`${name}${at.slice(1)}`] = [join(dir, manifest, '..', to)];
    }
  }
  return out;
}

function run(tsc: Tsc, dir: string, config: unknown): readonly Finding[] {
  const at = mkdtempSync(join(tmpdir(), 'siso-arrived-ts-'));
  try {
    writeFileSync(join(at, 'tsconfig.json'), JSON.stringify(config));
    return tsc(dir, join(at, 'tsconfig.json')).map((f) => ({ ...f, message: f.message.replaceAll(`${dir}/`, '') }));
  } finally { rmSync(at, { recursive: true, force: true }); }
}

export function arrivedTypes(
  repo: string, arrived: Arrived, files: readonly string[], base: string | null, typeRoot: string, tsc: Tsc,
): Finding[] {
  const { folder, release } = arrived;
  if (release === null) return [];
  const code = files.filter((f) => f.startsWith(folder) && CODE.test(f) && existsSync(join(repo, f)));
  const own = code.filter((f) => arrived.statusOf(f) === 'own'), theirs = code.filter((f) => arrived.statusOf(f) !== 'own');
  const settings = (dir: string, list: readonly string[]): unknown => ({
    compilerOptions: { ...release.tsconfig, noEmit: true, typeRoots: [typeRoot], paths: paths(dir, folder, files) },
    files: list.map((f) => join(dir, f)),
  });
  const out: Finding[] = [];
  // Untouched files can only break through a change, so nothing runs while the release is as published.
  if (base !== null) {
    const had = new Map<string, number>(), key = (f: Finding): string => `${f.file}\0${f.rule}\0${f.message}`;
    for (const f of run(tsc, base, settings(base, code.filter((c) => arrived.statusOf(c) !== 'own' && existsSync(join(base, c)))
      .concat(arrived.removed.filter((r) => CODE.test(r) && existsSync(join(base, r))))))) had.set(key(f), (had.get(key(f)) ?? 0) + 1);
    for (const f of run(tsc, repo, settings(repo, theirs))) {
      const n = had.get(key(f)) ?? 0;
      if (n > 0) had.set(key(f), n - 1);
      else if (f.file.startsWith(folder)) out.push(f);
    }
  }
  if (own.length) {
    const root = join(repo, 'tsconfig.json');
    const config = existsSync(root)
      ? { extends: root, compilerOptions: { noEmit: true }, include: [], files: own.map((f) => join(repo, f)) } : settings(repo, own);
    out.push(...run(tsc, repo, config).filter((f) => own.includes(f.file)));
  }
  return out;
}
