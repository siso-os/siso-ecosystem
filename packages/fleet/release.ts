// release: one idempotent command to prepare a release (`node bin/siso.ts release <patch|minor>`), and `release due`: is one needed?
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { checkOrWriteRepoMap } from './map-gen.ts';
import { corpusIndexOf, STATUS_FILE, statusText } from './sync-meta.ts';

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

/** What `node bin/inspect-bedrock.ts --write` renders (bin/inspect-bedrock/inventory.ts `outputs`). */
const INSPECTED = ['AGENTS.md', 'ECOSYSTEM.json', 'site-facts.json'] as const;

function syncMeta(repo: string, changed: Set<string>): boolean {
  let dirty = false;
  if (existsSync(join(repo, 'shape-budget.json')) && existsSync(join(repo, 'skills'))) {
    const [path, next] = [join(repo, STATUS_FILE), statusText(repo)];
    if (!existsSync(path) || readFileSync(path, 'utf8') !== next) { writeFileSync(path, next); changed.add(STATUS_FILE); dirty = true; }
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
  // The inspector's digest covers package.json and packages/**, so a bump or a radar refresh leaves its outputs stale until it runs again.
  const inspector = join(repo, 'bin/inspect-bedrock.ts');
  if (existsSync(inspector) && existsSync(join(repo, 'ECOSYSTEM.json'))) {
    const read = (rel: string): string => (existsSync(join(repo, rel)) ? readFileSync(join(repo, rel), 'utf8') : '');
    const before = new Map(INSPECTED.map((rel) => [rel, read(rel)]));
    const inspected = runCmd(process.execPath, [inspector, '--write'], repo);
    if (!inspected.ok) throw new Error(`bin/inspect-bedrock.ts --write failed:\n${inspected.out.slice(-800)}`);
    for (const [rel, text] of before) if (read(rel) !== text) { changed.add(rel); dirty = true; }
  }
  return dirty;
}

function recordIfChanged(repo: string, rel: string, before: string, changed: Set<string>): void {
  const abs = join(repo, rel);
  if (existsSync(abs) && readFileSync(abs, 'utf8') !== before) changed.add(rel);
}

/** Prepare a release idempotently: bump (only when the current version is tagged or already on origin/main), sync-meta, radar, catalogue. */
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

export interface ReleaseDue {
  readonly due: boolean; readonly version: string; readonly kind: BumpKind; readonly changes: readonly string[]; readonly why: string;
}

/** Whether `ref` holds changes to `plane`, the enforcement code, that no tag carries yet. A change merges without a number, so that two of them never
 *  want the same one; everything that landed then gets one number together. `Release: minor` in a commit message asks for a minor. */
export function releaseDue(repo: string, plane: readonly string[], ref = 'origin/main'): ReleaseDue {
  const git = (...args: string[]): string => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const pkg = parseJson(git('show', `${ref}:package.json`));
  const current = isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : '';
  const none = { due: false, version: current, kind: 'patch', changes: [] } as const;
  if (!isTagged(repo, current)) return { ...none, why: `v${current} is on its way: it has no tag yet` };
  const since = `v${current}..${ref}`;
  const isDocsOnly = (path: string): boolean => path.startsWith('docs/') || path.endsWith('.md');
  const planeCode = plane.filter((p) => !p.startsWith('docs/'));
  if (planeCode.length === 0) return { ...none, why: `v${current} carries every check on ${ref}` };
  const changed = git('diff', '--name-only', `v${current}`, ref, '--', ...planeCode)
    .split('\n')
    .filter((f) => f !== '' && !isDocsOnly(f));
  if (changed.length === 0) return { ...none, why: `v${current} carries every check on ${ref}` };
  const changes = git('log', '--first-parent', '--format=%s', since, '--', ...changed).split('\n').filter(Boolean);
  const kind = /^Release: minor$/m.test(git('log', '--first-parent', '--format=%B', since)) ? 'minor' : 'patch';
  return { due: true, version: nextVersion(current, kind), kind, changes, why: `${changes.length} change(s) landed since v${current}` };
}

export function runRelease(defaultRoot: string, rest: readonly string[], plane: readonly string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: { repo: { type: 'string', default: defaultRoot } },
    });
    const kind = positionals[0];
    if (kind === 'due') {
      process.stdout.write(`${JSON.stringify(releaseDue(resolve(values.repo), plane), null, 2)}\n`);
      return 0;
    }
    if (kind !== 'patch' && kind !== 'minor') {
      process.stderr.write('usage: siso release <due|patch|minor> [--repo DIR]\n');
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
