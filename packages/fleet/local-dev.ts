// Local dev helpers: `siso try <client-dir>` (unpinned local kit, refused in CI), `siso test-fast` and `siso ship`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const HEAVY_TESTS: readonly RegExp[] = [
  /^packages\/truth\/test\/self-mutants\.test\.ts$/, /^test\/survivors-and-locks\.test\.ts$/, /^packages\/formal\/.*quint\.test\.ts$/,
  /^packages\/deploy\/(?:rehearsal|deploy)\.test\.ts$/, /^packages\/db\/.*\.test\.ts$/, /^bin\/siso-agent-exec\.test\.ts$/,
  /^test\/hooks-(?:45|hostile-corpus)\.test\.ts$/,
];
const WALK_SKIP = new Set(['.git', 'node_modules', '.out', 'scratch', '.siso', '.beads', 'coverage', 'fixtures']);

function discoverFastTests(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (WALK_SKIP.has(e.name)) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile() && e.name.endsWith('.test.ts')) {
        const rel = relative(root, abs).replaceAll('\\', '/');
        if (!HEAVY_TESTS.some((re) => re.test(rel))) out.push(rel);
      }
    }
  };
  walk(root);
  return out.toSorted();
}

export function runLocalTry(root: string, rest: readonly string[]): number {
  if (process.env['CI'] === 'true' || process.env['GITHUB_ACTIONS'] === 'true') {
    process.stderr.write('siso try: local dev only; CI must use pinned .agents/siso-kit.ts\n');
    return 2;
  }
  const target = rest.find((a) => !a.startsWith('-'));
  const dir = target ? resolve(target) : '';
  if (!dir || !existsSync(dir)) {
    process.stderr.write(target ? `siso try: missing target ${dir}\n` : 'usage: siso try <client-dir> [--all] [args...]\n');
    return 2;
  }
  const runAll = rest.includes('--all'), extraArgs = rest.filter((a) => a !== target && a !== '--all'), t0 = performance.now();
  const run = (rel: string, args: readonly string[]): number => spawnSync(
    process.execPath, [join(root, rel), ...args], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' }, timeout: 120_000 },
  ).status ?? 1;
  process.stdout.write(`[TRY: unpinned local kit @ ${root} -> ${dir} (local dev only)]\n`);
  let code = run('packages/code-grader/bin/siso-grade.ts', ['--repo', dir, ...extraArgs]);
  if (runAll && code === 0) code = run('packages/gates/bin/siso-gates.ts', ['--repo', dir, '--changed', '--fail-below', 'T3']);
  process.stdout.write(`[TRY done in ${Math.round(performance.now() - t0)} ms, exit=${code}]\n`);
  return code;
}

export function runFastTests(root: string, rest: readonly string[]): number {
  const files = rest.length > 0 ? rest : discoverFastTests(root);
  const conc = String(Math.min(4, Math.max(1, availableParallelism()))), t0 = performance.now();
  const r = spawnSync(process.execPath, ['--test', `--test-concurrency=${conc}`, ...files], {
    cwd: root, stdio: 'inherit', env: { ...process.env, TZ: 'UTC' }, timeout: 120_000,
  });
  process.stdout.write(`[test-fast: ${files.length} file(s), concurrency=${conc}, ${Math.round(performance.now() - t0)} ms]\n`);
  return r.status ?? 1;
}

/** Prove stale receipts and check a fix for shipping. The flywheel reports any release requirement. */
export async function runShip(root: string): Promise<number> {
  // Only the private scan accepts historical findings. Keep its deny list out of the push canary.
  const { SISO_OSS_DENY_FILE: given, ...base } = process.env, env = { SISO_TIME_SCALE: '4', ...base, TZ: 'UTC' }, at = (rel: string): string => join(root, rel);
  const deny = given || [join(base['XDG_STATE_HOME'] || join(homedir(), '.local', 'state'), 'siso-oss', 'deny.txt')].find((f) => existsSync(f));
  if (!deny) { process.stderr.write('siso ship: no private deny list: set SISO_OSS_DENY_FILE (default $XDG_STATE_HOME/siso-oss/deny.txt)\n'); return 1; }
  const node = (args: string[]): Promise<number> =>
    new Promise((done) => { spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env }).once('close', (c) => { done(c ?? 1); }); });
  if (await node([at('bin/siso-flywheel-fresh.ts')]) !== 0) return 1;
  const prove = at('packages/truth/bin/siso-prove.ts');
  const stale = spawnSync(process.execPath, [prove, '--check'], { cwd: root, stdio: 'ignore', env }).status !== 0;
  if (stale && await node([prove, '--repo', '.', '--stale', '--jobs', '4']) !== 0) return 1;
  const oss = ['--repo', '.', '--accept', '.github/oss-accept.txt', '--require-deny', '--deny-file', deny], receipts = ['--', 'docs/receipts'];
  const walls = await Promise.all([node([at('bin/siso-check.ts'), '--push']), node([at('bin/siso-oss-check.ts'), ...oss])]);
  if (walls.some((c) => c !== 0)) return 1;
  spawnSync('git', ['add', ...receipts], { cwd: root });
  if (spawnSync('git', ['diff', '--cached', '--quiet', ...receipts], { cwd: root }).status === 0) return 0;
  return spawnSync('git', ['commit', '-qm', 'chore: refresh receipts', ...receipts], { cwd: root, stdio: 'inherit' }).status ?? 1;
}
