// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import {
  constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pct, quantile } from './stats.ts';

export type Clock = <T>(name: string, fn: () => T) => T;
export interface Probe {
  name: string;
  command: string;
}

function registry() {
  const path = join(homedir(), '.cargo/registry');
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && realpathSync(path) === path ? path : undefined;
}

function unitFile(repo: string, files: string[], pattern: RegExp) {
  const candidates = files.filter(f => pattern.test(f) && !/(?:^|\/)(?:fixtures?|e2e|integration)\//.test(f));
  const pure = candidates.filter(f => !/\bgit\b|\.git\b|child_process|subprocess/.test(readFileSync(join(repo, f), 'utf8')));
  return pure.find(f => !/node:(?:fs|net|http)|\bbundle\(/.test(readFileSync(join(repo, f), 'utf8'))) ?? pure[0];
}

function pythonUnit(repo: string, files: string[]) {
  const tests = files.filter(f => /(?:^|\/)(?:test_\w+|\w+_test)\.py$/.test(f) && !/(?:^|\/)(?:fixtures?|e2e|integration)\//.test(f));
  if (!tests.length) return;
  // Ask the isolated interpreter only for names. Never import checkout code outside Bubblewrap.
  const names = spawnSync('python3', ['-ISc', 'import sys; print(*sys.stdlib_module_names)'], { encoding: 'utf8' });
  if (names.status !== 0) return;
  const stdlib = new Set(names.stdout.trim().split(' '));
  const modules = new Set(files.filter(f => f.endsWith('.py')).flatMap(f => f.slice(0, -3).split('/')));
  const available = (dir: string, name: string) => existsSync(join(repo, dir, name + '.py')) || existsSync(join(repo, dir, name));
  let best: string | undefined, score = Infinity;
  for (const file of tests) {
    const src = readFileSync(join(repo, file), 'utf8');
    if (!/\bTestCase\b/.test(src) || !/\bdef test_/.test(src) || /\bgit\b|subprocess|\.venv|\/home\/|\/Users\/|\bfixtures?\b/.test(src)) continue;
    const imports = [...src.matchAll(/^\s*(?:from\s+([.\w]+)\s+import|import\s+([^#;\n]+))/gm)]
      .flatMap(m => (m[1] ?? m[2] ?? '').split(',')).map(m => m.trim().split(/[.\s]/)[0] ?? '');
    const local = imports.filter(m => !stdlib.has(m));
    const extendsPath = /sys\.path\.(?:insert|append)\(/.test(src);
    if (local.some(m => !m || !(available('.', m) || available(dirname(file), m) || (extendsPath && modules.has(m))))) continue;
    const io = /\b(?:open|read_text|read_bytes)\(|\b(?:runpy|importlib)\b|sys\.path/.test(src);
    const cost = Number(io) * 2 + Number(local.length > 0);
    if (cost < score) {
      best = file;
      score = cost;
    }
  }
  // Discovery adds the sibling directory to sys.path, even for non-package folders such as my-tools/.
  return best && 'python3 -m unittest discover -s ./' + dirname(best) + ' -p ' + basename(best);
}

export function detect(repo: string, files: string[], preferred: readonly string[] = []) {
  const probes: Probe[] = [];
  const has = (path: string) => existsSync(join(repo, path));
  const compiler = ['tsgo', 'tsc'].find((name) => has('node_modules/.bin/' + name));
  if (compiler && has('tsconfig.json'))
    probes.push({
      name: compiler,
      command: 'node_modules/.bin/' + compiler + ' --noEmit --incremental --tsBuildInfoFile "$TMPDIR/check.tsbuildinfo"',
    });
  if (has('node_modules/.bin/oxlint')) probes.push({ name: 'oxlint', command: 'node_modules/.bin/oxlint .' });
  const safe = [...new Set([...preferred, ...files.toSorted()])].filter((f) => /^[\w./-]+$/.test(f));
  const manifests = new Set(['Cargo.toml']);
  for (const parent of ['', 'fleet/rust']) {
    const dir = join(repo, parent);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory() && /^[\w-][\w.-]*$/.test(child.name)) manifests.add(join(parent, child.name, 'Cargo.toml'));
    }
  }
  for (const manifest of manifests) {
    if (has(manifest) && (has('vendor') || has(join(dirname(manifest), 'vendor')) || registry()))
      probes.push({ name: 'cargo', command: 'cargo check --offline --locked --manifest-path ./' + manifest });
  }
  const py = pythonUnit(repo, safe);
  if (py) probes.push({ name: 'python-test', command: py });
  const test = unitFile(repo, safe, /\.(?:test|spec)\.[cm]?[jt]s$/);
  if (test) probes.push({ name: 'unit', command: 'node --test ./' + test });
  return probes;
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

export function checkout(repo: string, cwd: string) {
  const src = realpathSync(repo);
  cpSync(src, cwd, {
    recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
    filter(path) {
      if (path === src) return true;
      if (['.git', '.out', 'target', '.cache', 'node_modules'].includes(basename(path))) return false;
      const stat = lstatSync(path);
      if (!stat.isSymbolicLink()) return stat.isFile() || stat.isDirectory();
      try {
        return !isAbsolute(readlinkSync(path)) && inside(src, realpathSync(path));
      } catch {
        return false;
      }
    },
  });
  const modules = join(src, 'node_modules');
  if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  mkdirSync(join(cwd, 'node_modules'));
  return modules;
}

const systemPaths = ['/usr', '/bin', '/lib', '/lib64'];

export function nodePrefixes(executable: string, home: string) {
  const prefixes = new Set([executable, realpathSync(executable)].map(path => resolve(dirname(path), '..')));
  const allowed = (prefix: string) => prefix !== '/' && !inside(prefix, home) &&
    !/\/(?:\.ssh|\.config)(?:\/|$)/.test(prefix) && !systemPaths.some(path => inside(path, prefix));
  return [...prefixes].filter(prefix => existsSync(prefix) && allowed(prefix) && allowed(realpathSync(prefix)));
}

function mounts(cwd: string, modules?: string) {
  const home = homedir();
  const paths = [...systemPaths, '/etc/ld.so.cache'].filter(existsSync);
  const binds = paths.flatMap(path => ['--ro-bind', path, path]);
  binds.push('--tmpfs', home);
  for (const prefix of nodePrefixes(process.execPath, home)) binds.push('--ro-bind', prefix, prefix);
  const target = join(cwd, 'node_modules');
  const dependencies = modules ? ['--ro-bind', modules, target] : [];
  return { binds, dependencies };
}

export function measure(cwd: string, cache: string, command: string, cold: boolean, readOnly = false, modules?: string) {
  const { binds, dependencies } = mounts(cwd, modules);
  const env = {
    PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    HOME: cache,
    CARGO_HOME: join(cache, 'cargo-home'),
    TZ: 'UTC',
    LC_ALL: 'C',
    TMPDIR: cache,
    NODE_COMPILE_CACHE: join(cache, 'node'),
    CARGO_TARGET_DIR: join(cache, 'cargo'),
    PYTHONPATH: cwd,
    PYTHONPYCACHEPREFIX: join(cache, 'python'),
    XDG_CACHE_HOME: cache,
    SISO_GATES_NO_CACHE: cold ? '1' : '0',
  };
  const crates = /^cargo check\b/.test(command) ? registry() : undefined;
  if (crates) dependencies.push('--ro-bind', crates, join(env.CARGO_HOME, 'registry'));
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
      // timeout needs the host PATH to find Bubblewrap. Only the probe gets this environment.
      '--clearenv',
      ...Object.entries(env).flatMap(([key, value]) => ['--setenv', key, value]),
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-net',
      ...binds,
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
      ...dependencies,
      '--chdir',
      cwd,
      ...timer,
      'sh',
      '-c',
      command,
    ],
    { cwd, timeout: 23000, killSignal: 'SIGKILL', maxBuffer: 8388608 },
  );
  const wall = performance.now() - start;
  const report = timer.length && lstatSync(usage, { throwIfNoEntry: false })?.isFile() ? readFileSync(usage, 'utf8').trim() : '';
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
    brokenProbe: passCount === 0 && runs > 0,
    flakeRatePct: passCount ? pct(runs - passCount, runs) : null,
    noisy: cvPct > 20,
  };
}

export function scratchBase(repo: string, temp = tmpdir(), home = homedir(), device = (path: string) => statSync(path).dev) {
  const dev = device(repo);
  if (device(temp) === dev) return temp;
  const base = join(home, '.cache/siso-ci-bench/tmp');
  try {
    if (device(home) !== dev || inside(realpathSync(repo), base)) return temp;
    mkdirSync(base, { recursive: true, mode: 0o700 });
    return device(base) === dev && !inside(realpathSync(repo), realpathSync(base)) ? base : temp;
  } catch {
    return temp; // A read-only home cannot host the reflink.
  }
}

export function execute(repo: string, probes: Probe[], runs: number, clock: Clock) {
  if (probes.length && spawnSync('bwrap', [...mounts(repo).binds, '--unshare-net', '--unshare-pid', 'true']).status !== 0)
    throw new Error('Full mode requires Bubblewrap with user namespaces');
  if (probes.length && !existsSync('/usr/bin/timeout')) throw new Error('Full mode requires GNU timeout');
  if (!probes.length)
    return {
      ec3: clock('ec3', () => ({ status: 'skipped', probes: [] })),
      ec4: clock('ec4', () => ({ status: 'skipped', noisy: null, failCount: null, flakeRatePct: null })),
    };
  const root = mkdtempSync(join(scratchBase(repo), 'ci-bench-'));
  try {
    // Retain only the best repeat candidate, even in workspaces with many manifests.
    let selected = -1;
    let rank = -1;
    let selectedModules: string | undefined;
    const work = (i: number) => join(root, 'probe-' + i);
    const rows = clock('ec3', () =>
      probes.map(({ name, command }, i) => {
        const cwd = join(work(i), 'checkout');
        const cache = join(work(i), 'cache');
        const warmup = join(root, 'warmup');
        const scratch = join(root, 'scratch');
        mkdirSync(scratch);
        measure(warmup, scratch, command, true, false, checkout(repo, warmup));
        rmSync(warmup, { recursive: true, force: true });
        rmSync(scratch, { recursive: true, force: true });
        const modules = checkout(repo, cwd);
        mkdirSync(cache);
        const cold = clock(name + '.cold', () => measure(cwd, cache, command, true, false, modules));
        const samples = clock(name + '.warm', () =>
          Array.from({ length: 3 }, () => measure(cwd, cache, command, false, false, modules)));
        const warm = samples.toSorted((a, b) => a.wall - b.wall)[1];
        if (!warm) throw new Error('Missing warm sample');
        const warmExit = samples.find(sample => sample.exit)?.exit ?? 0;
        const paired = !cold.exit && !warmExit;
        const priority = paired ? (/test|unit|check/i.test(name) ? 2 : 1) : 0;
        if (priority > rank) {
          if (selected >= 0) rmSync(work(selected), { recursive: true, force: true });
          selected = i;
          selectedModules = modules;
          rank = priority;
        } else rmSync(work(i), { recursive: true, force: true });
        return {
          name,
          coldWallMs: cold.wall,
          warmWallMs: warm.wall,
          cacheReuseRatio: cold.wall / warm.wall,
          coldCpuMs: cold.cpu,
          warmCpuMs: warm.cpu,
          peakRssMiB: cold.rss === null ? warm.rss : Math.max(cold.rss, warm.rss ?? 0),
          exitCode: cold.exit || warmExit,
          coldExit: cold.exit,
          warmExit,
          outputBytes: cold.bytes + warm.bytes,
        };
      }),
    );
    const probe = probes[selected];
    const cwd = join(work(selected), 'checkout'), cache = join(work(selected), 'cache');
    const ec4 = clock('ec4', () => {
      if (!probe) return { status: 'skipped', noisy: null, failCount: null, flakeRatePct: null };
      const samples = Array.from({ length: runs }, (_, i) =>
        clock(probe.name + '.repeat.' + i, () => measure(cwd, cache, probe.command, false, false, selectedModules)),
      );
      return { status: 'measured', name: probe.name, ...variance(samples) };
    });
    return { ec3: { status: rows.length ? 'measured' : 'skipped', probes: rows }, ec4 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
