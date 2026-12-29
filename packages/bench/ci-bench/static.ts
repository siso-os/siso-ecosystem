// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { scanSuite } from '../scan-suite.ts';
import { diagnoseText } from '../speed-audit.ts';
import { git, pct, quantile } from './stats.ts';

function workflow(src: string, native: boolean) {
  const cache = /actions\/cache|cache:\s*['"]?\w|cache-hit/.test(src);
  const legacy = [
    [/\btsc\b/, /tsgo|--incremental/],
    [/\beslint\b/, /oxlint|biome/],
    [/\bpip3? install/, /\buv\b/],
    [/\b(?:flake8|black)\b/, /\bruff\b/],
    [/cargo test/, /nextest/],
  ] as const;
  const cancelsPr = /(?:^|[{,])\s*cancel-in-progress:\s*(?:true\b|\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*\}\})/m.test(src);
  const flags = {
    GHA_UNCACHED_APT_OR_TOOL_INSTALL: !cache && /apt(?:-get)?\s+(?:-\w+\s+)*install|curl[^|\n]*\|\s*(?:tar|bash|sh)\b/.test(src),
    GHA_FULL_GIT_FETCH: /fetch-depth:\s*['"]?0\b/.test(src),
    GHA_CONCURRENCY_CAP: /max-parallel:\s*['"]?[12]\b/.test(src),
    GHA_MISSING_CANCEL_IN_PROGRESS: /\bpull_request(?:_target)?\b/.test(src) && !cancelsPr,
    GHA_NO_CACHE_ENV:
      /SISO_GATES_NO_CACHE\s*[:=]\s*['"]?1\b/.test(src) ||
      (/\b(?:node|npm|pnpm|yarn)\b/.test(src) && !/NODE_COMPILE_CACHE|actions\/cache/.test(src)),
    GHA_SERIAL_TEST_LOOP: /for\s+\w+\s+in[^;\n]+[;\n]\s*do\s+(?:cargo|npm) test|npm test[^&\n]*&&\s*npm test/.test(src),
    GHA_LEGACY_TOOLCHAIN: legacy.some(([old, replacement]) => old.test(src) && !replacement.test(src)),
    GHA_TIMEOUT_BLOAT: /timeout-minutes:\s*['"]?(?:[3-9]\d|\d{3,})\b/.test(src),
    GHA_UNACTIVATED_NATIVE_CRATES: native && !/rust-cache|cargo install --locked|target\/release|cache.*cargo/.test(src),
  };
  return Object.entries(flags)
    .filter(([, hit]) => hit)
    .map(([id]) => id);
}

export function smells(repo: string) {
  const { buckets, findings, defaultTestFiles } = scanSuite(repo);
  const dir = join(repo, '.github/workflows');
  const native = ['crates', 'Cargo.toml'].some((path) => existsSync(join(repo, path)));
  const files = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((f) => f.isFile() && /\.ya?ml$/.test(f.name))
        .map((f) => f.name)
        .toSorted()
    : [];
  const workflows = files.flatMap((file) => {
    const src = readFileSync(join(dir, file), 'utf8').replace(/(^|\s)#.*$/gm, '');
    const ids = new Set([...workflow(src, native), ...diagnoseText(src, 0).map((f) => f.id)]);
    return [...ids].map((id) => ({ file, id }));
  });
  if (native && !files.length) workflows.push({ file: '.github/workflows', id: 'GHA_UNACTIVATED_NATIVE_CRATES' });
  return {
    defaultTestFiles,
    buckets,
    findings: findings.map(({ id, count }) => ({ id, count })),
    workflows,
    smellCount: findings.length + workflows.length,
  };
}

export function history(repo: string, limit: number) {
  const log = git(repo, 'log', '--no-merges', '--numstat', '--no-renames', '--format=%x1e', '-n', String(limit));
  const paths = log
    .split('\x1e')
    .slice(1)
    .map((chunk) =>
      chunk
        .trim()
        .split('\n')
        .flatMap((line) => line.split('\t')[2] ?? []),
    );
  const global = (file: string) => /^(?:\.github\/|[^/]*(?:lock|config|\.toml|\.json|\.ya?ml|\.mod|Makefile))/.test(file);
  const local = paths.filter(
    (files) => !files.some(global) && files.every((f) => f.includes('/')) && new Set(files.map((f) => f.split('/')[0])).size === 1,
  );
  return {
    commitsSampled: paths.length,
    medianFilesTouched: quantile(paths.map((files) => files.length)),
    rootConfigTouchPct: pct(paths.filter((files) => files.some(global)).length, paths.length),
    estimatedSkipCeilingPct: pct(local.length, paths.length),
  };
}

export function sources(repo: string, dir = ''): string[] {
  return readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory() && !/^(?:\.|node_modules$|dist$|target$|build$|vendor$|__pycache__$)/.test(entry.name))
      return sources(repo, file);
    return entry.isFile() && /\.(?:[cm]?[jt]sx?|py|rs|go)$/.test(file) ? [file] : [];
  });
}
export function testValue(repo: string, files: string[]) {
  const touched = new Set(
    git(repo, 'log', '--since=30 days ago', '-i', '--extended-regexp', '--grep=\\b(fix|revert|bug)\\b', '--format=', '--name-only').split(
      '\n',
    ),
  );
  const tests = files.filter((file) => /(?:^|\/)(?:__tests__|tests?)\/|(?:^|\/)test_|[._](?:test|spec)\./.test(file));
  const zeroAssertions: string[] = [];
  let focusedOrSkipped = 0,
    tautologies = 0,
    sleeps = 0;
  for (const file of tests) {
    const src = readFileSync(join(repo, file), 'utf8');
    if (!/\b(?:assert\w*|expect|should|require\.|t\.(?:Error|Fatal)\w*)\b/.test(src)) zeroAssertions.push(file);
    focusedOrSkipped += [...src.matchAll(/\.(?:skip|only|todo)\b/g)].length;
    tautologies += [...src.matchAll(/expect\(\s*true\s*\)\.toBe\(\s*true\s*\)|assert\.ok\(\s*true\s*\)|assert True\b/g)].length;
    sleeps += [...src.matchAll(/\b(?:setTimeout|time\.sleep)\s*\(/g)].length;
  }
  return {
    testFiles: tests.length,
    focusedOrSkipped,
    zeroAssertions,
    tautologies,
    sleeps,
    protectedGoodTests: tests.filter((file) => touched.has(file)),
    deletionPolicy: 'require-mutation-or-fault-parity',
  };
}
