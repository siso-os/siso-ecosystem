// First-parent replay is static by default. Only --seed-recall executes historical code, in disposable copies.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { mapBounded, readJsonFile } from '../contract/contract.api.ts';
import { safeRepoPath } from '../host/index.ts';
import { changedLines, mutationVerdict, planMutants, runGroup, type DiffLine } from '../teeth/mutants.api.ts';
import { affected, DEFAULT_GLOBS, discover, makeGraph, manifestCore, MANIFESTS, metadataGroup, siblingTests, testGlobs } from '../testloop/index.ts';

export type FallbackReason = 'manifest' | 'deleted' | 'outside-graph' | 'unresolved';
export interface ReplayCommit {
  readonly sha: string; readonly subject: string; readonly changedCount: number;
  readonly missingInventory: readonly string[];
  readonly siblingCount: number; readonly closureCount: number; readonly fullCount: number;
  readonly fallback: boolean; readonly fallbackReason: FallbackReason | null; readonly ms: number;
}
interface Distribution { readonly p50: number; readonly p95: number; readonly max: number }
export interface SeedRecall {
  readonly planted: number; readonly invalid: number; readonly caught: number; readonly fullKills: number; readonly upperBound95: number;
}
export interface PrBenchReport {
  readonly schema: 'siso.pr-bench/1'; readonly commitsReplayed: number; readonly commits: readonly ReplayCommit[];
  readonly fallbackCount: number; readonly fallbackPct: number; readonly fallbackReasons: Readonly<Partial<Record<FallbackReason, number>>>;
  readonly missingInventory: readonly string[];
  readonly sibling: Distribution; readonly closure: Distribution; readonly full: Pick<Distribution, 'p50' | 'max'>;
  readonly reductionPct: number; readonly worstCommits: readonly ReplayCommit[]; readonly seedRecall?: SeedRecall;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 128 << 20, stdio: 'pipe',
    env: { PATH: process.env['PATH'], TZ: 'UTC', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

function selectors(root: string, paths: string[], parent: string | null) {
  const pkg = join(root, 'package.json');
  const globs = existsSync(pkg) ? testGlobs(readJsonFile(pkg)) : [];
  const full = discover(root, globs.length ? globs : DEFAULT_GLOBS);
  const siblings = new Set(paths.filter((p) => /\.(?:[cm]?ts|tsx)$/.test(p)).flatMap((p) => siblingTests(root, p)));
  const siblingCount = full.filter((f) => siblings.has(f)).length;
  const graph = makeGraph(root), changed = new Set(paths), covered = new Set<string>();
  let unresolved = false, tree = false;
  const resolves = paths.some((p) => {
    if (!MANIFESTS.includes(p)) return false;
    if (p !== 'package.json' || !parent || !existsSync(pkg)) return true;
    try { return manifestCore(p, git(root, 'show', `${parent}:${p}`)) !== manifestCore(p, readFileSync(pkg, 'utf8')); }
    catch { return true; }
  });
  const selected = full.filter((file) => {
    const c = graph.closure(file);
    for (const f of c.files) covered.add(f);
    if (c.unresolved.length) unresolved = true;
    tree ||= c.io !== null;
    return affected({ file, closure: c.files, declared: c.declared, traced: [], tree: c.io !== null }, changed, resolves);
  });
  // Whole-tree consumers already run for every unclassified path. Report gaps even when those consumers cover them.
  const missingInventory = paths.filter((p) => !covered.has(p) && !metadataGroup(p) && !MANIFESTS.includes(p));
  const reason: FallbackReason | null = resolves ? 'manifest'
    : paths.some((p) => !metadataGroup(p) && !existsSync(join(root, p))) ? 'deleted'
    : missingInventory.length && !tree ? 'outside-graph'
    : unresolved ? 'unresolved' : null;
  return { full, closure: reason ? full : selected, siblingCount, reason, missingInventory };
}

function distribution(values: number[]): Distribution {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number): number => sorted[Math.ceil(p * sorted.length) - 1] ?? 0;
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

export function summarizeReplay(commits: readonly ReplayCommit[]): PrBenchReport {
  const reasons: Partial<Record<FallbackReason, number>> = {};
  let fallbackCount = 0, total = 0, chosen = 0;
  for (const { fallbackReason, fullCount, closureCount } of commits) {
    if (fallbackReason) {
      reasons[fallbackReason] = (reasons[fallbackReason] ?? 0) + 1;
      fallbackCount++;
    }
    total += fullCount;
    chosen += closureCount;
  }
  const { p50, max } = distribution(commits.map((c) => c.fullCount));
  return {
    missingInventory: [...new Set(commits.flatMap((c) => c.missingInventory))].toSorted(),
    schema: 'siso.pr-bench/1', commitsReplayed: commits.length, commits, fallbackCount, fallbackReasons: reasons,
    fallbackPct: commits.length ? 100 * fallbackCount / commits.length : 0,
    sibling: distribution(commits.map((c) => c.siblingCount)), closure: distribution(commits.map((c) => c.closureCount)),
    full: { p50, max }, reductionPct: total ? 100 * (total - chosen) / total : 0,
    worstCommits: commits.toSorted((a, b) => b.closureCount - a.closureCount || Number(b.fallback) - Number(a.fallback)).slice(0, 5),
  };
}

interface Seed { file: string; line: number; mutated: string }
function seeds(root: string, lines: DiffLine[]): Seed[] {
  const regular = lines.filter(({ file }) => safeRepoPath(file) && lstatSync(join(root, file)).isFile());
  const plan = planMutants(regular, (f) => readFileSync(join(root, f), 'utf8'));
  const code = plan.mutants.find((m) => m.operator !== 'none');
  const data = regular.find((l) => /\.(?:txt|md|json|ya?ml|csv)$/.test(l.file) && !MANIFESTS.includes(l.file));
  return [...(code ? [code] : []), ...(data ? [{ ...data, mutated: `SISO_SEED ${data.text}` }] : [])];
}

// Each baseline and each mutant gets a fresh snapshot. Test writes cannot leak into later measurements.
async function probe(root: string, files: readonly string[], seed?: Seed) {
  if (!files.length) return 'survived';
  const cwd = join(dirname(root), 'probe');
  try {
    cpSync(root, cwd, { recursive: true, filter: (p) => p !== join(root, '.git') });
    if (seed) {
      const path = join(cwd, seed.file), lines = readFileSync(path, 'utf8').split('\n');
      lines[seed.line - 1] = seed.mutated;
      writeFileSync(path, lines.join('\n'));
    }
    const args = [process.execPath, '--test', '--test-reporter=tap', '--', ...files];
    const run = await runGroup(args, cwd, { PATH: process.env['PATH'], TZ: 'UTC', HOME: cwd }, 120_000);
    // A command that did not actually report tests is not a usable baseline or kill.
    if (!/^# tests [1-9]\d*$/m.test(run.tail)) return 'infra';
    return mutationVerdict(run);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

async function measureSeeds(root: string, lines: DiffLine[], full: string[], closure: string[]) {
  let planted = 0, invalid = 0, caught = 0, fullKills = 0;
  const cases = seeds(root, lines);
  if (full.length) {
    const green = cases.length > 0 && await probe(root, full) === 'survived' && (closure === full || await probe(root, closure) === 'survived');
    await mapBounded(cases, 1, async (seed) => {
      if (!green) { invalid++; return; }
      planted++;
      const result = await probe(root, full, seed);
      if (result === 'survived') return;
      if (result !== 'killed') { invalid++; return; }
      fullKills++;
      const selected = closure === full ? result : await probe(root, closure, seed);
      if (selected === 'killed') caught++;
      else if (selected !== 'survived') invalid++;
    });
  }
  return { planted, invalid, caught, fullKills };
}

export async function replayPrBench(repo: string, replay = 20, seedRecall = 0): Promise<PrBenchReport> {
  if (!Number.isSafeInteger(replay) || replay < 1) throw new Error('--replay requires a positive integer');
  if (!Number.isSafeInteger(seedRecall) || seedRecall < 0) throw new Error('--seed-recall requires a nonnegative integer');
  const work = mkdtempSync(join(tmpdir(), 'siso-pr-bench-'));
  const root = join(work, 'tree');
  try {
    git(work, 'clone', '--shared', '--no-checkout', '--', resolve(repo), root);
    const shas = git(root, 'rev-list', '--first-parent', '-n', String(replay), 'HEAD').trim().split('\n');
    const commits: ReplayCommit[] = [];
    let planted = 0, invalid = 0, caught = 0, fullKills = 0;
    // Checkouts share a single tree, so only one commit may use it at a time.
    await mapBounded(shas, 1, async (sha) => {
      const start = performance.now();
      git(root, 'checkout', '--detach', '--force', sha);
      const [parents, subject = ''] = git(root, 'show', '-s', '--format=%P%n%s', sha).split('\n');
      const diff = (flags: string[]) => parents
        ? git(root, 'diff', '--no-renames', ...flags, sha + '^', sha, '--')
        : git(root, 'diff-tree', '--root', '-r', '--no-commit-id', '--no-renames', ...flags, sha);
      const paths = diff(['--name-only', '-z']).split('\0').filter(Boolean);
      const { full, closure, siblingCount, reason, missingInventory } = selectors(root, paths, parents ? sha + '^' : null);
      commits.push({ sha, subject, missingInventory, changedCount: paths.length, siblingCount, closureCount: closure.length, fullCount: full.length,
        fallback: reason !== null, fallbackReason: reason, ms: Math.round(performance.now() - start) });
      if (commits.length <= seedRecall) {
        const lines = changedLines(diff(['-p', '--unified=0', '--no-ext-diff', '--no-textconv']));
        const r = await measureSeeds(root, lines, full, closure);
        planted += r.planted; invalid += r.invalid; caught += r.caught; fullKills += r.fullKills;
      }
    });
    const report = summarizeReplay(commits);
    if (!seedRecall) return report;
    const upperBound95 = fullKills === 0 ? 1 : Math.min(1, 3 / fullKills);
    return { ...report, seedRecall: { planted, invalid, caught, fullKills, upperBound95 } };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function writeReceipt(repo: string, file: string, json: string): void {
  if (!safeRepoPath(file)) throw new Error('--out must be a repo-relative path outside .git');
  if (git(repo, '--literal-pathspecs', 'ls-files', '-z', '--', file)) throw new Error('--out cannot replace tracked files');
  let path = repo;
  for (const part of file.split('/')) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('--out cannot follow a symlink');
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = mkdtempSync(join(dirname(path), '.pr-bench-'));
  try {
    writeFileSync(join(temp, 'receipt'), json);
    renameSync(join(temp, 'receipt'), path);
  } finally { rmSync(temp, { recursive: true }); }
}

const USAGE = 'usage: siso ci pr-bench [--replay N] [--repo DIR] [--json] [--out FILE] [--fail-on-fallback-pct P] [--seed-recall K]\n';
export async function prBenchMain(argv: readonly string[], base = process.cwd(),
  out = (s: string): void => { process.stdout.write(s); }, err = (s: string): void => { process.stderr.write(s); }): Promise<number> {
  try {
    const { values: v } = parseArgs({ args: [...argv], options: {
      repo: { type: 'string', default: base }, replay: { type: 'string', default: '20' }, json: { type: 'boolean' },
      out: { type: 'string', default: '.out/pr-bench.json' }, 'seed-recall': { type: 'string', default: '0' },
      'fail-on-fallback-pct': { type: 'string', default: '100' }, help: { type: 'boolean', short: 'h' },
    } });
    if (v.help) { out(USAGE + 'Seed recall runs tests from trusted history only. Output paths are relative to the repository.\n'); return 0; }
    const raw = v['fail-on-fallback-pct'], threshold = Number(raw);
    if (!/^\d+(?:\.\d+)?$/.test(raw) || threshold > 100) throw new Error('--fail-on-fallback-pct requires 0..100');
    const repo = resolve(v.repo), r = await replayPrBench(repo, Number(v.replay), Number(v['seed-recall']));
    const json = JSON.stringify(r, null, 2) + '\n';
    writeReceipt(repo, v.out, json);
    const seed = r.seedRecall;
    const recall = seed ? ` recall=${seed.caught}/${seed.fullKills} upperBound95=${seed.upperBound95} invalid=${seed.invalid}` : '';
    out(v.json ? json : `pr-bench ${r.commitsReplayed} commits, fallback ${r.fallbackPct.toFixed(2)}%, `
      + `p50 sibling/closure/full ${r.sibling.p50}/${r.closure.p50}/${r.full.p50}, reduction ${r.reductionPct.toFixed(2)}%${recall}\n`
      + `fallbackReasons=${JSON.stringify(r.fallbackReasons)} missingInventory=${r.missingInventory.length}\n`);
    const missed = seed ? seed.fullKills - seed.caught : 0;
    return r.fallbackPct > threshold || missed > 0 ? 1 : 0;
  } catch (e) {
    err(`pr-bench: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
}
