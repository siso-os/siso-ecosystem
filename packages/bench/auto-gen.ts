import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NATIVE_TSC } from '../contract/contract.api.ts';
import { categories, higher, lower } from './categories.ts';
import type { Category, Manifest, Polarity, Probe, Recipe, Unit } from './categories.ts';

/** Where `siso compound promote` logs an iteration; matrix.test.ts holds the two to one path. */
export const IMPROVEMENT_REL = 'docs/bench/IMPROVEMENT-LOG.jsonl';
const omit = new Set(['node_modules', '.git', '.credentials', '.out']);
function walk(root: string, rel: string): string[] {
  const files: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (omit.has(e.name)) continue;
    const path = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) files.push(...walk(root, path));
    if (e.isFile()) files.push(path);
  }
  return files;
}

export function sourceFiles(root: string): string[] {
  const git = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { encoding: 'utf8', maxBuffer: 64e6 });
  const files = git.status === 0 ? git.stdout.split('\0') : walk(root, '');
  return files.filter(p => /\.(?:tsx?|mts)$/.test(p) && /(?:^|\/)(?:node_modules|fixtures|\.credentials)\/|\.test\.[a-z]+$/.test(p) === false).toSorted();
}

export function generate(root: string): Manifest {
  const has = (p: string) => existsSync(join(root, p));
  const all = has('packages') ? walk(root, 'packages').toSorted() : [];
  const product = all.filter(p => /\.(?:ts|tsx|mts)$/.test(p) && /\/(?:fixtures|__tests__|test)\/|\.(?:test|spec|bench|d)\.ts/.test(p) === false);
  const tests = all.filter(p => p.endsWith('.test.ts') && p.includes('/fixtures/') === false && p.endsWith('/matrix.test.ts') === false);
  const packs = new Map<string, string[]>();
  for (const p of product) {
    const name = p.split('/')[1];
    if (name === undefined) continue;
    const group = packs.get(name) ?? [];
    group.push(p);
    packs.set(name, group);
  }
  const top = [...packs].toSorted(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1)).slice(0, 3);
  const probes: Probe[] = [];
  function add(category: Category, id: string, recipe: Recipe, unit: Unit = categories[category].unit, polarity: Polarity = categories[category].polarity) {
    probes.push({ id, category, unit, polarity, recipe });
  }
  const missing = (reason: string): Recipe => ({ kind: 'missing', reason });
  const cmd = (argv: string[], metric = 'warm-ms'): Recipe => ({ kind: 'command', argv, metric });
  const file = (metric: string, ...paths: string[]): Recipe => ({ kind: 'file', paths, metric });
  const receipt = (metric: string): Recipe => ({ kind: 'receipt', metric });
  const absent = missing('no matching source or test file');
  const bin = 'node_modules/.bin/';
  const one = has('bin/siso.ts') ? 'bin/siso.ts' : product[0];
  const smoke = has('packages/scan/glob.test.ts') ? 'packages/scan/glob.test.ts' : tests[0];
  const tap = (...paths: string[]) => ['node', '--test', '--test-reporter=tap', '--test-concurrency=1', ...paths];
  const lint = (p: string) => cmd([bin + 'oxlint', ...(has('packages/lint/oxlint.json') ? ['-c', 'packages/lint/oxlint.json'] : []), '--deny-warnings', p]);
  const ast = (p: string) => cmd([bin + 'ast-grep', 'scan', '--error', p]);
  const native = has(bin + 'tsgo') ? bin + 'tsgo' : NATIVE_TSC;
  add('inner-loop-speed', 'tsgo-warm', cmd([native, '--noEmit', '-p', 'tsconfig.json', '--incremental', '--tsBuildInfoFile', '{tmp}/warm.info']));
  add('inner-loop-speed', 'oxlint-1f', one ? lint(one) : absent);
  add('inner-loop-speed', 'ast-grep-1f', one ? ast(one) : absent);
  add('inner-loop-speed', 'test-1f', smoke ? cmd(tap(smoke), 'tap-ms') : absent);
  add('inner-loop-speed', 'file-local-gates', receipt('ms'));
  const cohort: string[] = [];
  for (const [name, files] of top) {
    const src = files[0];
    const test = tests.find(p => p.startsWith('packages/' + name + '/'));
    if (test) cohort.push(test);
    add('inner-loop-speed', name + '/lint-1f', src ? lint(src) : absent);
    add('inner-loop-speed', name + '/ast-grep-1f', src ? ast(src) : absent);
    add('test-duration', name + '/fast-smoke', test ? cmd(tap(test), 'tap-ms') : absent);
  }
  for (const p of all.filter(f => f.endsWith('.bench.ts'))) add('inner-loop-speed', 'custom/' + p, cmd(['node', p]));
  add('test-duration', 'fast-cohort', cohort.length > 0 ? cmd(tap(...cohort), 'tap-ms') : absent);
  add('test-duration', 'heavy-tier', receipt('ms'));
  add('test-duration', 'selective-skip', receipt('rate'), '%', higher);
  add('token-budget', 'boot-packet', file('tokens', 'AGENTS.md', 'REPO-MAP.md'));
  add('token-budget', 'green-test-output', smoke ? cmd(tap(smoke), 'tap-tokens') : absent);
  add('token-budget', 'red-test-output', cmd(tap('{tmp}/red.test.mjs'), 'expected-red-tokens'));
  const adapter = (name: string, key: string) => cmd(['node', '{adapter}', name, '{tmp}'], key);
  add('token-budget', 'corpus-slice', adapter('retrieval', 'tokens'));
  const bypass = ['.out/scores/bypass.json', 'bypass.json'].find(has) ?? 'bypass.json';
  add('review-catch-rate', 'bypass-recall', file('bypass-recall', bypass));
  add('review-catch-rate', 'bypass-caught', file('bypass-caught', bypass), 'count', higher);
  add('review-catch-rate', 'open-regressions', file('bugs', 'bugs.json'), 'count', lower);
  add('review-catch-rate', 'planted-bug-recall', receipt('rate'));
  add('review-catch-rate', 'rule-test-pass', cmd([bin + 'ast-grep', 'test', '--skip-snapshot-tests'], 'rules'));
  add('review-catch-rate', 'fp-strikes', file('strikes', 'packages/lint/fp-strikes.json'), 'count', lower);
  for (const id of ['overall', 'raw', 'caps', 'vault']) {
    add('code-grader-score', 'grade-' + id, cmd(['node', 'packages/code-grader/bin/siso-grade.ts', '--repo', '.', '--json'], 'grade-' + id),
      id === 'caps' ? 'count' : 'score/100', id === 'caps' ? lower : higher);
  }
  for (const id of ['crater-consumers', 'copied-skill-refused', 'w7-clean']) add('upgrade-safety', id, adapter('crater', id));
  add('upgrade-safety', 'adopt-local-edit', adapter('adopt', 'preserved'));
  add('parallel-fleet', 'worktree-lease', adapter('lease', 'leaseMs'));
  add('parallel-fleet', 'merge-conflicts', receipt('rate'), '%');
  add('parallel-fleet', 'root-contention', receipt('count'), 'count');
  const logs = ['IMPROVEMENT-LOG.jsonl', 'EVOLVE-TOMBSTONES.jsonl', IMPROVEMENT_REL].filter(has);
  for (const id of ['iterations', 'verified', 'reverted', 'pending', 'net-delta']) {
    const recipe = logs.length ? file(id, ...logs) : missing('no iteration logs');
    add('self-iteration', id, recipe, id === 'net-delta' ? '%' : 'count', id === 'reverted' || id === 'pending' ? lower : higher);
  }
  for (const id of ['top3', 'abstention', 'citations']) add('retrieval-precision', id, adapter('retrieval', id));
  add('estate-hygiene', 'non-test-source-loc', { kind: 'loc' });
  add('estate-hygiene', 'shape-loc-ceiling', file('shape', 'shape-budget.json'));
  add('estate-hygiene', 'dead-exports', cmd([bin + 'knip', '--include', 'exports', '--reporter', 'json', '--no-exit-code'], 'knip'));
  add('estate-hygiene', 'disk-free', { kind: 'disk' }, 'GiB', higher);
  add('estate-hygiene', 'active-archived-ratio', receipt('ratio'), 'ratio', higher);
  return { schema: 'siso.bench-auto-manifest/2', categories, probes: probes.toSorted((a, b) => a.id < b.id ? -1 : 1) };
}
