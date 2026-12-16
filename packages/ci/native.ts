// Default Bedrock CI adapter: testloop-backed dependency graph, conservative affected closure, 500 bps shadow, and bounded commands.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  affected, DEFAULT_GLOBS, discover, listTree, makeGraph, manifestCore, MANIFESTS, metadataGroup, testGlobs,
} from '../testloop/index.ts';
import { parseJson } from '../contract/contract.api.ts';
import type { CiCommand, CiGraph, CiInput, CiPlanner, CiSelection } from './engine.api.ts';

const SHADOW_BPS = 500;
const BPS_SCALE = 10_000n;
const MAX_CONCURRENCY = 2;
const KIT_ROOT = resolve(import.meta.dirname, '../..');

const SAFE_GIT_REF = /^[A-Za-z0-9._/@{}^~-]+$/;

function parseJsonSafe(raw: string): unknown {
  try {
    return parseJson(raw);
  } catch {
    return null;
  }
}

function readPackageJson(repo: string): unknown {
  const pkgPath = join(repo, 'package.json');
  return existsSync(pkgPath) ? parseJsonSafe(readFileSync(pkgPath, 'utf8')) : null;
}

function normalizePath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\uFFFD')) return null;
  const posix = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  if (!posix || posix.startsWith('/')) return null;
  const parts = posix.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) return null;
  return posix;
}

function gitShowFile(repo: string, ref: string, path: string): string | null {
  if (!SAFE_GIT_REF.test(ref) || ref.startsWith('-')) return null;
  const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'show', `${ref}:${path}`], {
    cwd: repo, encoding: 'utf8', maxBuffer: 16 << 20, stdio: 'pipe',
    env: { PATH: process.env['PATH'], TZ: 'UTC', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  return r.status === 0 ? r.stdout : null;
}

function manifestChanged(repo: string, path: string, base: string | undefined): boolean {
  if (!MANIFESTS.includes(path)) return false;
  if (path !== 'package.json' || !base) return true;
  const pkgPath = join(repo, path);
  if (!existsSync(pkgPath)) return true;
  const was = gitShowFile(repo, base, path);
  if (was === null) return true;
  const now = readFileSync(pkgPath, 'utf8');
  if (manifestCore(path, was) !== manifestCore(path, now)) return true;
  return JSON.stringify(testGlobs(parseJsonSafe(was))) !== JSON.stringify(testGlobs(parseJsonSafe(now)));
}

function shadowBucket(seed: string, file: string): number {
  const digest = createHash('sha256').update(`${seed}\0${file}`).digest();
  return Number((digest.readBigUInt64BE(0) * BPS_SCALE) >> 64n);
}

interface TestMeta {
  readonly file: string;
  readonly files: readonly string[];
  readonly declared: readonly string[];
  readonly unresolved: boolean;
  readonly hasIo: boolean;
  readonly volatile: boolean;
}

function analyzeRepo(repo: string): { readonly tests: readonly string[]; readonly metas: readonly TestMeta[]; readonly covered: ReadonlySet<string> } {
  const globs = testGlobs(readPackageJson(repo));
  const tests = discover(repo, globs.length ? globs : DEFAULT_GLOBS);
  const graph = makeGraph(repo);
  const covered = new Set<string>();
  const metas: TestMeta[] = [];
  for (const file of tests) {
    const c = graph.closure(file);
    for (const dep of c.files) covered.add(dep);
    // Treat ambient dependencies as tree-wide for selection. Testloop's own
    // volatility policy remains the sole authority for sharing signed results.
    const volatile = c.envOpaque || c.spawns || c.env.length > 0 || c.reachable.some(path =>
      /['"](?:node:)?(?:https?|net|dns|tls|dgram|http2|http[s]?\/[^'"]+)['"]|\.git\b|\bgit\s|\bsudo\b/.test(graph.text(path)));
    metas.push({ file, files: c.files, declared: c.declared, unresolved: c.unresolved.length > 0, hasIo: c.io !== null, volatile });
  }
  return { tests, metas, covered };
}

export function createPlanner(root: string): CiPlanner {
  if (!root.trim()) throw new Error('planner root must be a non-empty path');
  const repo = resolve(root);
  let memo: ReturnType<typeof analyzeRepo> | null = null;
  const analyzed = (): ReturnType<typeof analyzeRepo> => {
    memo ??= analyzeRepo(repo);
    return memo;
  };

  const graph = (): CiGraph => {
    const { tests, metas } = analyzed();
    const fileSet = new Set<string>([...listTree(repo), ...tests]);
    const edges: [string, string][] = [];
    for (const meta of metas) {
      for (const dep of meta.files) {
        fileSet.add(dep);
        if (dep !== meta.file) edges.push([meta.file, dep]);
      }
    }
    return { files: [...fileSet].toSorted(), tests: [...tests], edges };
  };

  const plan = (changed: readonly string[], seed: string, base?: string): CiSelection => {
    const { tests, metas, covered } = analyzed();
    const fallbackReasons = new Set<string>();
    const validPaths = new Set<string>();
    for (const raw of changed) {
      const norm = normalizePath(raw);
      if (norm === null) fallbackReasons.add(`ambiguous:${raw}`);
      else validPaths.add(norm);
    }
    const paths = [...validPaths].toSorted();
    if (paths.length === 0 && fallbackReasons.size === 0) return { mode: 'affected', tests: [], shadow: [], reasons: ['no-changes'] };
    if (tests.length === 0) return { mode: 'full', tests: [], shadow: [], reasons: ['no-tests-discovered'] };

    for (const p of paths) {
      if (manifestChanged(repo, p, base)) { fallbackReasons.add(`manifest:${p}`); continue; }
      if (!existsSync(join(repo, p))) { fallbackReasons.add(`deleted:${p}`); continue; }
      if (!covered.has(p) && !metadataGroup(p) && !MANIFESTS.includes(p)) fallbackReasons.add(`unknown:${p}`);
    }
    if (fallbackReasons.size > 0) {
      return { mode: 'full', tests: [...tests], shadow: [], reasons: [...fallbackReasons].toSorted() };
    }

    const selected = new Set<string>();
    const reasons = new Set<string>();
    for (const meta of metas) {
      const direct = affected({ file: meta.file, closure: meta.files, declared: meta.declared, traced: [], tree: false }, validPaths, false);
      if (direct) { selected.add(meta.file); reasons.add('affected-closure'); continue; }
      if (meta.unresolved) { selected.add(meta.file); reasons.add('unresolved-import'); continue; }
      const conservative = meta.hasIo || meta.volatile;
      if (conservative && affected({ file: meta.file, closure: meta.files, declared: meta.declared, traced: [], tree: true }, validPaths, false)) {
        selected.add(meta.file);
        if (meta.hasIo) reasons.add('io-conservative');
        if (meta.volatile) reasons.add('volatile-conservative');
      }
    }

    const shadow: string[] = [];
    for (const file of tests) {
      if (!selected.has(file) && shadowBucket(seed, file) < SHADOW_BPS) shadow.push(file);
    }
    if (shadow.length > 0) reasons.add('shadow:500bps');
    return { mode: 'affected', tests: tests.filter((f) => selected.has(f)), shadow, reasons: [...reasons].toSorted() };
  };

  return { plan, graph };
}

function scriptPath(repo: string, rel: 'bin/siso-test.ts' | 'bin/siso-check.ts'): string {
  const local = join(repo, rel);
  if (existsSync(local)) return local;
  const fallback = join(KIT_ROOT, rel);
  if (existsSync(fallback)) return fallback;
  throw new Error(`missing required Bedrock script: ${rel}`);
}

export function command(input: CiInput): CiCommand {
  if (!input.root.trim()) throw new Error('command root must be a non-empty path');
  const repo = resolve(input.root);
  if (input.mode === 'pr') {
    return { args: [scriptPath(repo, 'bin/siso-check.ts'), '--push', '--repo', repo], env: { TZ: 'UTC' } };
  }
  if (input.mode === 'focus' || input.mode === 'audit') {
    const chosen = input.mode === 'audit' ? [...input.selection.tests, ...input.selection.shadow] : [...input.selection.tests];
    const files: string[] = [];
    for (const raw of chosen) {
      const norm = normalizePath(raw);
      if (norm === null) throw new Error(`unsafe test path in selection: ${raw}`);
      files.push(norm);
    }
    const unique = [...new Set(files)].toSorted();
    if (unique.length === 0) throw new Error(`refusing empty test selection for ${input.mode} mode`);
    return {
      args: [scriptPath(repo, 'bin/siso-test.ts'), '--mode=cached', `--concurrency=${MAX_CONCURRENCY}`, '--repo', repo, '--', ...unique],
      env: { TZ: 'UTC', SISO_TEST_MAX_CONCURRENCY: String(MAX_CONCURRENCY) },
    };
  }
  throw new Error(`unsupported CI mode: ${String(input.mode)}`);
}
