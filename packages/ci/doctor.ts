// Fail-closed any-device CI doctor (`siso ci doctor`): checks Node major.minor, git >= 2.38 (merge-tree),
// required PATH tools, pinned Bedrock checkout, and required paths in milliseconds with exact Fix lines.
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';

export const DOCTOR_SCHEMA = 'siso.ci-doctor/1';
export const DEFAULT_NODE_MAJOR_MINOR = '22.23';
export const DEFAULT_GIT_MIN = '2.38';
const DEFAULT_TOOLS: readonly string[] = ['git', 'node'];

export interface DoctorSpec {
  readonly node: string;
  readonly gitMin: string;
  readonly tools: readonly string[];
  readonly bedrock: { readonly dir: string; readonly ref: string | null } | null;
  readonly paths: readonly string[];
}

export interface DoctorFacts {
  readonly node: string;
  readonly git: string | null;
  readonly platform: string;
  readonly arch: string;
  readonly tools: Readonly<Record<string, boolean>>;
  readonly bedrockRef: string | null;
  readonly paths: Readonly<Record<string, boolean>>;
}

export interface DoctorMissing {
  readonly component: string;
  readonly detail: string;
  readonly fix: string;
}

export interface DoctorVerdict {
  readonly ok: boolean;
  readonly hash: string;
  readonly missing: readonly DoctorMissing[];
  readonly facts: DoctorFacts;
}

export interface DoctorDeps {
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly gitVersion: () => string | null;
  readonly onPath: (tool: string) => boolean;
  readonly gitHead: (dir: string) => string | null;
  readonly exists: (path: string) => boolean;
}

export const defaultDoctorSpec = (over: Partial<DoctorSpec> = {}): DoctorSpec =>
  ({ node: DEFAULT_NODE_MAJOR_MINOR, gitMin: DEFAULT_GIT_MIN, tools: DEFAULT_TOOLS, bedrock: null, paths: [], ...over });

const majorMinor = (v: string): string | null => /^v?(\d+)\.(\d+)/.exec(v)?.slice(1, 3).join('.') ?? null;

const atLeast = (have: string, min: string): boolean => {
  const [a = 0, b = 0] = have.split('.').map(Number);
  const [c = 0, d = 0] = min.split('.').map(Number);
  return a > c || (a === c && b >= d);
};

function whichIn(pathVar: string, tool: string): string | null {
  for (const d of pathVar.split(delimiter).filter((x) => x !== '')) {
    const p = join(d, tool);
    if (!existsSync(p)) continue;
    try { accessSync(p, constants.X_OK); } catch { continue; }
    if (statSync(p).isFile()) return p;
  }
  return null;
}

export const onPathIn = (pathVar: string): ((tool: string) => boolean) => (tool) => whichIn(pathVar, tool) !== null;

const RACY_NS = 2_000_000_000n; // a file touched this recently can change again without its times moving, so skip cache

function cachedGitVersion(cacheFile: string, key: string): string | null {
  if (!existsSync(cacheFile)) return null;
  try {
    const v = parseJson(readFileSync(cacheFile, 'utf8'));
    if (!isRecord(v)) return null;
    return v['key'] === key && typeof v['version'] === 'string' && /^\d+\.\d+$/.test(v['version']) ? v['version'] : null;
  } catch {
    return null;
  }
}

export function gitVersionCached(
  gitPath: string | null,
  cacheFile: string,
  spawn: () => string | null,
  clock: () => number = Date.now,
): string | null {
  if (gitPath === null) return null;
  let key: string, settled: boolean;
  try {
    const real = realpathSync(gitPath), st = statSync(real, { bigint: true });
    key = `${real}\0${st.dev}\0${st.ino}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}`;
    settled = BigInt(clock()) * 1_000_000n - st.ctimeNs > RACY_NS;
  } catch {
    return spawn();
  }
  if (settled) {
    const hit = cachedGitVersion(cacheFile, key);
    if (hit !== null) return hit;
  }
  const v = spawn();
  if (v === null) return null;
  if (settled) {
    try { writeFileSync(cacheFile, JSON.stringify({ key, version: v })); } catch { return v; }
  }
  return v;
}

/** Read a checkout's HEAD commit directly from .git files (supports detached HEAD, worktrees, and packed-refs). */
export function gitHeadOf(dir: string): string | null {
  try {
    let gitDir = join(dir, '.git');
    if (!existsSync(gitDir)) return null;
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf8'));
      if (m?.[1] === undefined) return null;
      gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim());
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    if (ref === undefined) return null;
    const common = existsSync(join(gitDir, 'commondir')) ? resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()) : gitDir;
    for (const d of [gitDir, common]) {
      if (existsSync(join(d, ref))) return readFileSync(join(d, ref), 'utf8').trim();
    }
    const packed = join(common, 'packed-refs');
    if (!existsSync(packed)) return null;
    for (const line of readFileSync(packed, 'utf8').split('\n')) {
      const [sha, name] = line.split(' ');
      if (name === ref && sha !== undefined && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
    return null;
  } catch {
    return null;
  }
}

const spawnGitVersion = (): string | null => {
  try {
    const out = execFileSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /git version (\d+\.\d+)/.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
};

export const realDoctorDeps = (env: NodeJS.ProcessEnv = process.env): DoctorDeps => ({
  nodeVersion: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  gitVersion: () => gitVersionCached(whichIn(env['PATH'] ?? '', 'git'), join(tmpdir(), 'siso-ci-doctor-git.json'), spawnGitVersion),
  onPath: onPathIn(env['PATH'] ?? ''),
  gitHead: gitHeadOf,
  exists: existsSync,
});

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isRecord(v)) return Object.fromEntries(Object.keys(v).toSorted().map((k) => [k, sortKeys(v[k])]));
  return v;
}

export function probeDevice(spec: DoctorSpec, deps: DoctorDeps): DoctorFacts {
  const tools: Record<string, boolean> = {};
  for (const t of [...new Set(spec.tools)].toSorted()) tools[t] = deps.onPath(t);
  const paths: Record<string, boolean> = {};
  for (const p of [...new Set(spec.paths)].toSorted()) paths[p] = deps.exists(p);
  return {
    node: majorMinor(deps.nodeVersion) ?? deps.nodeVersion,
    git: deps.gitVersion(),
    platform: deps.platform,
    arch: deps.arch,
    tools,
    bedrockRef: spec.bedrock === null ? null : deps.gitHead(spec.bedrock.dir),
    paths,
  };
}

export const deviceEnvHash = (facts: DoctorFacts): string => sha256(JSON.stringify(sortKeys(facts)));

export function checkDevice(spec: DoctorSpec, facts: DoctorFacts): DoctorVerdict {
  const missing: DoctorMissing[] = [];
  const miss = (component: string, detail: string, fix: string): void => { missing.push({ component, detail, fix }); };
  if (facts.node !== spec.node) miss('node', `Node ${facts.node} installed, repo pins ${spec.node}.x`, `install Node ${spec.node}.x (mise or nvm)`);
  if (facts.git === null) miss('git', 'git is not runnable', `install git ${spec.gitMin}+ on this device`);
  else if (!atLeast(facts.git, spec.gitMin)) {
    miss('git', `git ${facts.git} is older than ${spec.gitMin}`, `upgrade git to ${spec.gitMin}+ (needed for merge-tree --write-tree)`);
  }
  for (const [t, ok] of Object.entries(facts.tools)) {
    if (!ok) miss(`tool:${t}`, `${t} is not executable on PATH`, `install ${t} or add it to PATH`);
  }
  if (spec.bedrock !== null) {
    if (facts.bedrockRef === null) miss('bedrock', `no Bedrock checkout at ${spec.bedrock.dir}`, 'provision the pinned Bedrock store before running CI');
    else if (spec.bedrock.ref !== null && facts.bedrockRef !== spec.bedrock.ref) {
      miss('bedrock', `Bedrock at ${facts.bedrockRef}, pinned ${spec.bedrock.ref}`, `checkout pinned Bedrock ref ${spec.bedrock.ref}`);
    }
  }
  for (const [p, ok] of Object.entries(facts.paths)) {
    if (!ok) miss(`path:${p}`, `${p} does not exist`, `bootstrap ${p} on this device before running CI`);
  }
  return { ok: missing.length === 0, hash: deviceEnvHash(facts), missing, facts };
}

const SHA_RE = /^[0-9a-f]{40}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SAFE_RE = /^[\w./@+-]+$/;

export function doctorMain(
  argv: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
  deps: DoctorDeps = realDoctorDeps(),
  /** What the contract asks for. A flag on the command line wins. */
  asked: Partial<Pick<DoctorSpec, 'node' | 'gitMin' | 'tools' | 'paths'>> = {},
): number {
  const t0 = performance.now();
  const tools: string[] = [...asked.tools ?? DEFAULT_TOOLS], paths: string[] = [...asked.paths ?? []];
  let node = asked.node ?? DEFAULT_NODE_MAJOR_MINOR, gitMin = asked.gitMin ?? DEFAULT_GIT_MIN;
  let bedrockDir: string | null = null, bedrockRef: string | null = null, expect: string | null = null, json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '', v = argv[i + 1];
    if (a === '--json') { json = true; continue; }
    if (a === '--help' || a === '-h') {
      out(
        'usage: siso ci doctor [--config-path bedrock-ci.json] [--node M.m] [--git-min M.m] [--tool NAME]... ' +
        '[--bedrock DIR [--bedrock-ref SHA]] [--require-path P]... [--expect HASH] [--json]\n',
      );
      return 0;
    }
    if (!['--node', '--git-min', '--tool', '--bedrock', '--bedrock-ref', '--require-path', '--expect'].includes(a)) {
      err(`ci doctor: unknown argument ${a}\n`);
      return 2;
    }
    if (v === undefined || v.startsWith('--') || !SAFE_RE.test(v)) {
      err(`ci doctor: ${a} needs a plain value\n`);
      return 2;
    }
    i++;
    if (a === '--node') {
      if (!/^\d+\.\d+$/.test(v)) { err(`ci doctor: --node must be M.m, got ${v}\n`); return 2; }
      node = v;
    } else if (a === '--git-min') {
      if (!/^\d+\.\d+$/.test(v)) { err(`ci doctor: --git-min must be M.m, got ${v}\n`); return 2; }
      gitMin = v;
    } else if (a === '--tool') {
      if (!/^[\w.+-]+$/.test(v)) { err(`ci doctor: --tool must be a bare program name, got ${v}\n`); return 2; }
      tools.push(v);
    } else if (a === '--bedrock') bedrockDir = v;
    else if (a === '--bedrock-ref') {
      if (!SHA_RE.test(v)) { err('ci doctor: --bedrock-ref must be a 40-hex sha\n'); return 2; }
      bedrockRef = v;
    } else if (a === '--require-path') paths.push(v);
    else {
      if (!HASH_RE.test(v)) { err('ci doctor: --expect must be a 64-hex hash\n'); return 2; }
      expect = v;
    }
  }
  if (bedrockRef !== null && bedrockDir === null) {
    err('ci doctor: --bedrock-ref requires --bedrock DIR\n');
    return 2;
  }
  const spec = defaultDoctorSpec({ node, gitMin, tools, paths, bedrock: bedrockDir === null ? null : { dir: bedrockDir, ref: bedrockRef } });
  const verdict = checkDevice(spec, probeDevice(spec, deps));
  const missing = [...verdict.missing];
  if (expect !== null && verdict.hash !== expect) {
    missing.push({
      component: 'env-hash',
      detail: `hash ${verdict.hash} differs from expected ${expect}`,
      fix: 'align this device toolchain with the repo pin',
    });
  }
  const ms = Math.round((performance.now() - t0) * 100) / 100;
  if (json) out(`${JSON.stringify(sortKeys({ schema: DOCTOR_SCHEMA, ok: missing.length === 0, hash: verdict.hash, ms, missing, facts: verdict.facts }))}\n`);
  for (const m of missing) err(`ci doctor: MISSING ${m.component}: ${m.detail}. Fix: ${m.fix}\n`);
  if (!json) out(missing.length === 0
    ? `ci doctor: ready ${verdict.hash} in ${ms} ms\nnext: siso ci reason asks what makes this CI slow\n`
    : `ci doctor: NOT READY (${missing.length} missing) in ${ms} ms\n`);
  return missing.length === 0 ? 0 : 1;
}
