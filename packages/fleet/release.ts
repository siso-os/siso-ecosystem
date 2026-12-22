// release: one idempotent command to prepare a release (`node bin/siso.ts release <patch|minor>`).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { checkOrWriteRepoMap } from './map-gen.ts';
import { corpusIndexOf, runSyncMeta, STATUS_FILE, STATUS_MAX_BYTES, statusOf } from './sync-meta.ts';

export type BumpKind = 'patch' | 'minor';
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function nextVersion(current: string, kind: BumpKind): string {
  const m = SEMVER.exec(current);
  if (!m) throw new Error(`version is not X.Y.Z: ${current}`);
  const maj = Number(m[1]), min = Number(m[2]), pat = Number(m[3]);
  return kind === 'minor' ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
}

/** Replace only the top-level `"version"` line in package.json, preserving all other lines. */
export function replacePackageVersion(text: string, from: string, to: string): string {
  const re = new RegExp(`^(  "version": )"${from.replaceAll('.', '\\.')}"(,?)$`, 'm');
  if (!re.test(text)) throw new Error(`package.json has no top-level "version": "${from}" line`);
  return text.replace(re, `$1"${to}"$2`);
}

/** Replace only root `"version"` and `packages[""].version` in package-lock.json; never touch dependencies. */
export function replaceLockfileVersion(text: string, from: string, to: string): string {
  const lines = text.split('\n');
  const escaped = from.replaceAll('.', '\\.');
  const verLine = new RegExp(`^(\\s*"version": )"${escaped}"(,?)$`);
  let depth = 0, inPackages = false, inRootPkg = false, rootHits = 0, pkgHits = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (depth === 1 && verLine.test(line)) {
      lines[i] = line.replace(verLine, `$1"${to}"$2`);
      rootHits++;
    } else if (inPackages && inRootPkg && depth === 3 && verLine.test(line)) {
      lines[i] = line.replace(verLine, `$1"${to}"$2`);
      pkgHits++;
    }
    if (depth === 1 && /^\s*"packages":\s*\{\s*$/.test(line)) inPackages = true;
    else if (inPackages && depth === 2 && /^\s*"":\s*\{\s*$/.test(line)) inRootPkg = true;
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        if (inRootPkg && depth === 3) inRootPkg = false;
        if (inPackages && depth === 2) inPackages = false;
        depth--;
      }
    }
  }
  if (rootHits !== 1 || pkgHits !== 1) {
    throw new Error(`package-lock.json version lines not found uniquely (root=${rootHits}, packages[""]=${pkgHits})`);
  }
  return lines.join('\n');
}

function isTagged(repo: string, version: string): boolean {
  const r = spawnSync('git', ['-C', repo, 'tag', '--list', `v${version}`], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() !== '';
}

/** Main already carries this version, so another change under it would never get its own tag. */
function onMain(repo: string, version: string): boolean {
  const r = spawnSync('git', ['-C', repo, 'show', 'origin/main:package.json'], { encoding: 'utf8' });
  const pkg = r.status === 0 ? parseJson(r.stdout) : null;
  return isRecord(pkg) && pkg['version'] === version;
}

function runCmd(cmd: string, args: readonly string[], cwd: string): { ok: boolean; out: string } {
  const r = spawnSync(cmd, [...args], { cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Update BEDROCK-STATUS.json deterministic fields without churning valid benchP50Ms timings. */
function syncStatusIdempotent(repo: string): boolean {
  const statusPath = join(repo, STATUS_FILE);
  if (!existsSync(statusPath)) {
    runSyncMeta(['--repo', repo]);
    return true;
  }
  const prev = readFileSync(statusPath, 'utf8');
  let parsed: unknown;
  try { parsed = parseJson(prev); } catch { parsed = null; }
  const bench = isRecord(parsed) && isRecord(parsed['benchP50Ms']) ? parsed['benchP50Ms'] : null;
  if (!bench || Object.keys(bench).length !== 4) {
    runSyncMeta(['--repo', repo]);
    return readFileSync(statusPath, 'utf8') !== prev;
  }
  const det = statusOf(repo, false);
  const next = `${JSON.stringify({ ...det, benchP50Ms: bench }, null, 2)}\n`;
  if (Buffer.byteLength(next, 'utf8') > STATUS_MAX_BYTES) {
    throw new Error(`${STATUS_FILE} exceeds ${STATUS_MAX_BYTES} bytes`);
  }
  if (next === prev) return false;
  writeFileSync(statusPath, next);
  return true;
}

function syncMeta(repo: string, changed: Set<string>): boolean {
  let dirty = false;
  if (existsSync(join(repo, 'shape-budget.json')) && existsSync(join(repo, 'skills'))) {
    if (syncStatusIdempotent(repo)) { changed.add(STATUS_FILE); dirty = true; }
  }
  const idxRel = 'corpus/corpus-index.json';
  const idxAbs = join(repo, idxRel);
  if (existsSync(idxAbs)) {
    const nextIdx = corpusIndexOf(repo);
    if (readFileSync(idxAbs, 'utf8') !== nextIdx) { writeFileSync(idxAbs, nextIdx); changed.add(idxRel); dirty = true; }
  }
  if (existsSync(join(repo, 'REPO-MAP.md'))) {
    const before = readFileSync(join(repo, 'REPO-MAP.md'), 'utf8');
    if (!checkOrWriteRepoMap(repo, 'check').ok) {
      checkOrWriteRepoMap(repo, 'write');
      if (readFileSync(join(repo, 'REPO-MAP.md'), 'utf8') !== before) { changed.add('REPO-MAP.md'); dirty = true; }
    }
  }
  return dirty;
}

function recordIfChanged(repo: string, rel: string, before: string, changed: Set<string>): void {
  const abs = join(repo, rel);
  if (existsSync(abs) && readFileSync(abs, 'utf8') !== before) changed.add(rel);
}

/** Prepare a release idempotently: bump (only when the current version is tagged or already on origin/main), sync-meta, prove stale, radar, catalogue. */
export function prepareRelease(repo: string, kind: BumpKind): { readonly version: string; readonly bumped: boolean; readonly changed: string[] } {
  const changed = new Set<string>();
  const pkgPath = join(repo, 'package.json');
  const pkgText = readFileSync(pkgPath, 'utf8');
  const pkg = parseJson(pkgText);
  const current = isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : '';
  if (!SEMVER.test(current)) throw new Error(`package.json version is not X.Y.Z: ${current}`);

  let version = current, bumped = false;
  if (isTagged(repo, current) || onMain(repo, current)) {
    version = nextVersion(current, kind);
    writeFileSync(pkgPath, replacePackageVersion(pkgText, current, version));
    changed.add('package.json');
    const lockPath = join(repo, 'package-lock.json');
    if (existsSync(lockPath)) {
      writeFileSync(lockPath, replaceLockfileVersion(readFileSync(lockPath, 'utf8'), current, version));
      changed.add('package-lock.json');
    }
    bumped = true;
  }

  syncMeta(repo, changed);
  let refreshed = false;

  const prove = join(repo, 'packages/truth/bin/siso-prove.ts');
  if (existsSync(prove) && existsSync(join(repo, 'feature-map.json'))) {
    if (!runCmd(process.execPath, [prove, '--repo', repo, '--check'], repo).ok) {
      const r = runCmd(process.execPath, [prove, '--repo', repo, '--stale', '--jobs', '4'], repo);
      if (!r.ok) throw new Error(`siso-prove --stale failed:\n${r.out.slice(-800)}`);
      changed.add('docs/receipts/');
      refreshed = true;
    }
  }

  const radarBin = join(repo, 'packages/radar/bin/siso-radar-bench.ts');
  const radarBench = join(repo, 'packages/radar/benchmarks.json');
  if (existsSync(radarBin) && existsSync(radarBench)) {
    const chk = runCmd(process.execPath, [radarBin, '--check'], repo);
    if (!chk.ok) {
      const before = readFileSync(radarBench, 'utf8');
      if (chk.out.includes('trial-oxlint-tsgolint')) {
        const rec = runCmd(process.execPath, [radarBin, '--trial', 'oxlint-tsgolint', '--record'], repo);
        if (!rec.ok) throw new Error(`radar trial failed:\n${rec.out.slice(-800)}`);
        recordIfChanged(repo, 'packages/radar/benchmarks.json', before, changed);
        refreshed = true;
      }
      const after = runCmd(process.execPath, [radarBin, '--check'], repo);
      if (!after.ok) throw new Error(`radar still stale:\n${after.out.slice(-800)}`);
    }
  }

  const catScript = join(repo, 'skills/agent-compute-ecosystem/build.py');
  const catFile = join(repo, 'skills/agent-compute-ecosystem/catalogue.json');
  if (existsSync(catScript) && existsSync(catFile)) {
    if (!runCmd('python3', ['-I', catScript, '--check'], repo).ok) {
      const before = readFileSync(catFile, 'utf8');
      const r = runCmd('python3', ['-I', catScript], repo);
      if (!r.ok) throw new Error(`catalogue build failed:\n${r.out.slice(-800)}`);
      recordIfChanged(repo, 'skills/agent-compute-ecosystem/catalogue.json', before, changed);
      refreshed = true;
    }
  }

  if (refreshed) syncMeta(repo, changed);
  return { version, bumped, changed: [...changed].toSorted() };
}

export function runRelease(defaultRoot: string, rest: readonly string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: { repo: { type: 'string', default: defaultRoot } },
    });
    const kind = positionals[0];
    if (kind !== 'patch' && kind !== 'minor') {
      process.stderr.write('usage: siso release <patch|minor> [--repo DIR]\n');
      return 2;
    }
    const res = prepareRelease(resolve(values.repo), kind);
    if (res.changed.length === 0) {
      process.stdout.write(`release: nothing changed (v${res.version} ready)\n`);
    } else {
      const action = res.bumped ? `bumped to v${res.version}` : `v${res.version} already untagged`;
      process.stdout.write(`release: ${action}; changed: ${res.changed.join(', ')}\n`);
    }
    return 0;
  } catch (e) {
    process.stderr.write(`siso release: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
