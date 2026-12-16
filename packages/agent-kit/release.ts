// release: packs one installable, self-contained Agent Kit release at <dest>/<ref>/: bin/siso-agent-kit.ts, package.json,
// every package the CLI reaches by relative import (whole package dirs minus tests, so templates/ come along), and skills/,
// so a consumer's `sync --source` and a spawn spec's `skillRoots` can point at the release instead of a checkout.
// release.json pins every file by sha256. A release is immutable: an existing <ref> is refused, never overwritten.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { listFiles } from '../rewrite-gates/index.ts';

export const RELEASE_SCHEMA = 'siso.agent-kit-release/1';
export const RELEASE_MANIFEST = 'release.json';
const CLI_ENTRY = 'bin/siso-agent-kit.ts';
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)'(\.{1,2}\/[^']+)'/g;
const isTest = (rel: string): boolean => rel.endsWith('.test.ts');

export type ReleaseResult = ReturnType<typeof packRelease>;

/** The package dirs (`packages/<name>`) the entry reaches through relative imports, followed through whole packages to a fixpoint. */
export function importClosure(kitRoot: string, entry = CLI_ENTRY): { readonly packages: string[]; readonly errors: string[] } {
  const root = resolve(kitRoot), packages = new Set<string>(), errors: string[] = [];
  const queue: string[] = [entry];
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    for (const m of readFileSync(join(root, rel), 'utf8').matchAll(IMPORT)) {
      const target = relative(root, resolve(root, dirname(rel), m[1] ?? '')).split(sep).join('/');
      const [top, name] = target.split('/');
      if (top !== 'packages' || name === undefined || target.startsWith('..')) { errors.push(`${rel} imports ${m[1] ?? ''}, outside packages/`); continue; }
      const pkg = `packages/${name}`;
      if (packages.has(pkg)) continue;
      if (!existsSync(join(root, pkg))) { errors.push(`${rel} imports ${pkg}, which does not exist`); continue; }
      packages.add(pkg);
      for (const f of listFiles(join(root, pkg), { extensions: ['.ts'] })) if (!isTest(f)) queue.push(`${pkg}/${f}`);
    }
  }
  return { packages: [...packages].toSorted(), errors };
}

/** Packs the release from kitRoot into destRoot/<ref>, staged then renamed so a half-written release never appears. */
export function packRelease(kitRoot: string, destRoot: string, ref: string) {
  const root = resolve(kitRoot), dest = resolve(destRoot);
  const fail = (...errors: string[]) => ({ ok: false, dir: null, ref, kitVersion: null, packages: [] as string[], skills: [] as string[], files: 0, errors });
  if (!SAFE_REF.test(ref) || ref.includes('..')) return fail(`ref "${ref}" must be a plain name (a commit sha)`);
  const final = join(dest, ref);
  if (existsSync(final)) return fail(`${final} exists: releases are immutable; remove it by hand to repack`);
  const pkg = parseStrictJson(readFileSync(join(root, 'package.json'), 'utf8'));
  const kitVersion = pkg.ok && isRecord(pkg.value) && typeof pkg.value['version'] === 'string' ? pkg.value['version'] : null;
  if (kitVersion === null) return fail('package.json has no version');
  if (!existsSync(join(root, 'skills'))) return fail('no skills/ to ship');
  const closure = importClosure(root);
  if (closure.errors.length > 0) return fail(...closure.errors);
  const rels = [CLI_ENTRY, 'package.json',
    ...closure.packages.flatMap((p) => listFiles(join(root, p)).filter((f) => !isTest(f)).map((f) => `${p}/${f}`)),
    ...listFiles(join(root, 'skills')).map((f) => `skills/${f}`)].toSorted();
  mkdirSync(dest, { recursive: true });
  const stage = join(dest, `.staging-${randomBytes(8).toString('hex')}`);
  try {
    const files: Record<string, string> = {};
    for (const rel of rels) {
      mkdirSync(dirname(join(stage, rel)), { recursive: true });
      copyFileSync(join(root, rel), join(stage, rel));
      files[rel] = sha256(readFileSync(join(stage, rel)));
    }
    const skills = [...new Set(rels.filter((r) => r.startsWith('skills/') && r.endsWith('/SKILL.md')).map((r) => r.split('/')[1] ?? ''))].toSorted();
    const manifest = { schema: RELEASE_SCHEMA, ref, kitVersion, entry: CLI_ENTRY, packages: closure.packages, skills, files };
    writeFileSync(join(stage, RELEASE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    renameSync(stage, final);
    return { ok: true, dir: final, ref, kitVersion, packages: closure.packages, skills, files: rels.length, errors: [] };
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** HEAD of a kit checkout, refused when its shipped paths have uncommitted changes (the ref would not name the bytes). */
export function cleanHeadRef(root: string): { readonly ref: string } | { readonly error: string } {
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  const status = git('status', '--porcelain', '--', CLI_ENTRY, 'package.json', 'packages', 'skills');
  if (status.status !== 0) return { error: `release: ${root} is not a git checkout; pass --ref` };
  if (status.stdout.trim() !== '') return { error: 'release: uncommitted changes under bin, packages or skills; commit them or pass --ref' };
  const head = git('rev-parse', '--verify', 'HEAD');
  return head.status === 0 ? { ref: head.stdout.trim() } : { error: 'release: no HEAD commit; pass --ref' };
}

/** Re-hashes an installed release against its release.json: every pinned file present and byte-identical, nothing missing. */
export function checkRelease(dir: string): readonly string[] {
  const m = existsSync(join(dir, RELEASE_MANIFEST)) ? parseStrictJson(readFileSync(join(dir, RELEASE_MANIFEST), 'utf8')) : null;
  if (m === null || !m.ok || !isRecord(m.value) || m.value['schema'] !== RELEASE_SCHEMA || !isRecord(m.value['files'])) {
    return [`${RELEASE_MANIFEST} is missing or invalid`];
  }
  const pinned = m.value['files'];
  const errors = Object.entries(pinned).flatMap(([rel, sha]) =>
    (!existsSync(join(dir, rel)) ? [`${rel} is missing`] : sha256(readFileSync(join(dir, rel))) === sha ? [] : [`${rel} differs from its pin`]));
  for (const rel of listFiles(dir)) if (rel !== RELEASE_MANIFEST && !(rel in pinned)) errors.push(`${rel} is not in ${RELEASE_MANIFEST}`);
  return errors;
}
