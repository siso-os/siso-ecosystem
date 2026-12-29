// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pct, quantile } from './stats.ts';

export type Clock = <T>(name: string, fn: () => T) => T;
export interface Probe {
  name: string;
  command: string;
}

export function detect(repo: string, files: string[]) {
  const probes: Probe[] = [];
  const has = (path: string) => existsSync(join(repo, path));
  const compiler = ['tsgo', 'tsc'].find((name) => has('node_modules/.bin/' + name));
  if (compiler && has('tsconfig.json'))
    probes.push({
      name: compiler,
      command: 'node_modules/.bin/' + compiler + ' --noEmit --incremental --tsBuildInfoFile "$TMPDIR/check.tsbuildinfo"',
    });
  if (has('node_modules/.bin/oxlint')) probes.push({ name: 'oxlint', command: 'node_modules/.bin/oxlint .' });
  if (has('Cargo.toml')) probes.push({ name: 'cargo', command: 'cargo check --offline --locked' });
  const safe = files.filter((f) => /^[\w./-]+$/.test(f));
  const py = safe.find((f) => f.endsWith('.py'));
  if (py) probes.push({ name: 'python', command: 'python3 -m py_compile ./' + py });
  const test = safe.find((f) => /\.test\.[cm]?[jt]s$/.test(f));
  if (test) probes.push({ name: 'unit', command: 'node --test ./' + test });
  return probes;
}

export function measure(cwd: string, cache: string, command: string, cold: boolean, readOnly = false) {
  const env = {
    PATH: process.env['PATH'],
    HOME: cache,
    RUSTUP_HOME: process.env['RUSTUP_HOME'] ?? join(homedir(), '.rustup'),
    CARGO_HOME: process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'),
    TZ: 'UTC',
    LC_ALL: 'C',
    TMPDIR: cache,
    NODE_COMPILE_CACHE: join(cache, 'node'),
    CARGO_TARGET_DIR: join(cache, 'cargo'),
    PYTHONPYCACHEPREFIX: join(cache, 'python'),
    XDG_CACHE_HOME: cache,
    SISO_GATES_NO_CACHE: cold ? '1' : '0',
  };
  const usage = join(cache, 'usage');
  rmSync(usage, { force: true });
  const timer = existsSync('/usr/bin/time') ? ['/usr/bin/time', '-f', '%U %S %M', '-o', usage] : [];
  const start = performance.now();
  const result = spawnSync(
    '/usr/bin/timeout',
    [
      '-k',
      '1',
      '20',
      'bwrap',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-net',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      readOnly ? '--ro-bind' : '--bind',
      cwd,
      cwd,
      '--bind',
      cache,
      cache,
      '--chdir',
      cwd,
      ...timer,
      'sh',
      '-c',
      command,
    ],
    { cwd, env, timeout: 23000, killSignal: 'SIGKILL', maxBuffer: 8388608 },
  );
  const wall = performance.now() - start;
  const report = timer.length && existsSync(usage) ? readFileSync(usage, 'utf8').trim() : '';
  const line = report.split('\n').at(-1) ?? '';
  const [user, system, rss] = line.split(' ').map(Number);
  const valid = /^\d+(?:\.\d+)? \d+(?:\.\d+)? \d+$/.test(line);
  return {
    wall,
    cpu: !valid || user === undefined || system === undefined ? null : Math.round((user + system) * 1000),
    rss: !valid || rss === undefined ? null : rss / 1024,
    exit: result.status ?? 124,
    bytes: (result.stdout?.length ?? 0) + (result.stderr?.length ?? 0),
  };
}
function variance(samples: { wall: number; exit: number }[]) {
  const times = samples.map((s) => s.wall),
    runs = times.length,
    passCount = samples.filter((s) => s.exit === 0).length;
  const mean = times.reduce((a, b) => a + b, 0) / runs;
  const cvPct = pct(Math.sqrt(times.reduce((a, b) => a + (b - mean) ** 2, 0) / runs), mean);
  return {
    runs,
    minMs: Math.min(...times),
    p50Ms: quantile(times),
    p95Ms: quantile(times, 0.95),
    maxMs: Math.max(...times),
    cvPct,
    passCount,
    failCount: runs - passCount,
    flakeRatePct: passCount ? pct(runs - passCount, runs) : 0,
    noisy: cvPct > 20,
  };
}

export function execute(repo: string, probes: Probe[], runs: number, clock: Clock) {
  if (probes.length && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', 'true']).status !== 0)
    throw new Error('Full mode requires Bubblewrap with user namespaces');
  if (probes.length && !existsSync('/usr/bin/timeout')) throw new Error('Full mode requires GNU timeout');
  if (!probes.length)
    return {
      ec3: clock('ec3', () => ({ status: 'skipped', probes: [] })),
      ec4: clock('ec4', () => ({ status: 'skipped', noisy: null, failCount: null, flakeRatePct: null })),
    };
  const root = mkdtempSync(join(tmpdir(), 'ci-bench-'));
  try {
    const cwd = join(root, 'checkout');
    cpSync(repo, cwd, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => path === repo || !['.git', '.out', 'target', '.cache'].includes(basename(path)),
    });
    const rows = clock('ec3', () =>
      probes.map(({ name, command }, i) => {
        const cache = join(root, String(i));
        mkdirSync(cache);
        const cold = clock(name + '.cold', () => measure(cwd, cache, command, true));
        const warm = clock(name + '.warm', () => measure(cwd, cache, command, false));
        return {
          name,
          coldWallMs: cold.wall,
          warmWallMs: warm.wall,
          cacheReuseRatio: cold.wall / warm.wall,
          coldCpuMs: cold.cpu,
          warmCpuMs: warm.cpu,
          peakRssMiB: cold.rss === null ? warm.rss : Math.max(cold.rss, warm.rss ?? 0),
          exitCode: cold.exit || warm.exit,
          coldExit: cold.exit,
          warmExit: warm.exit,
          outputBytes: cold.bytes + warm.bytes,
        };
      }),
    );
    const fastest = rows.filter((p) => !p.coldExit || !p.warmExit).toSorted((a, b) => a.warmWallMs - b.warmWallMs)[0] ?? rows[0];
    const index = rows.findIndex((p) => p === fastest),
      probe = probes[index];
    const ec4 = clock('ec4', () => {
      if (!probe) return { status: 'skipped', noisy: null, failCount: null, flakeRatePct: null };
      const samples = Array.from({ length: runs }, (_, i) =>
        clock(probe.name + '.repeat.' + i, () => measure(cwd, join(root, String(index)), probe.command, false)),
      );
      return { status: 'measured', name: probe.name, ...variance(samples) };
    });
    return { ec3: { status: rows.length ? 'measured' : 'skipped', probes: rows }, ec4 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
