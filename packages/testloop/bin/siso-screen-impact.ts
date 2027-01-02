#!/usr/bin/env node
// siso-screen-impact: the test files of one UI suite that a change can reach (../screen-impact.ts), so a pre-merge run can leave
// the rest to main. Run it from the repo root.
//   siso screen-impact --suite DIR [--base REF | --changed FILE...] [--everywhere REGEX] [--alias DIR] [--package NAME=DIR]... [--json]
// --suite      the folder the suite's tests live in
// --base       what changed since REF (staged, unstaged and untracked); --changed names the files instead
// --everywhere a path this matches reaches every test (default: lockfiles, package.json at the root, tsconfig files)
// --alias      the folder `@/x` resolves under; --package a workspace package by import name, e.g. @acme/ui=web/packages/ui
// Prints one test a line, or ALL when nobody can tell (a harness change, a file the suite does not know): run them all.
// Exit 0 with an answer, 2 bad usage.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { changedPaths } from '../changed.ts';
import { surfaceTestsFor, surfaceUses } from '../screen-impact.ts';

const USAGE = 'usage: siso screen-impact --suite DIR [--base REF | --changed FILE...] [--everywhere REGEX] [--alias DIR] '
  + '[--package NAME=DIR]... [--json]\n';
const EVERYWHERE = '(?:^|/)(?:package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|tsconfig[^/]*\\.json)$|^package\\.json$';

/** The repo's files on disk as git sees them (tracked, and untracked but not ignored; a deleted one is gone), repo-relative posix. */
function repoFiles(root: string): Set<string> {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return new Set(r.stdout.split('\0').filter((f) => f !== '' && existsSync(join(root, f))));
}

export function main(argv: readonly string[], root = process.cwd(), write: (text: string) => void = (t) => { process.stdout.write(t); }): number {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        suite: { type: 'string' }, base: { type: 'string' }, changed: { type: 'string', multiple: true }, everywhere: { type: 'string' },
        alias: { type: 'string' }, package: { type: 'string', multiple: true }, json: { type: 'boolean' }, help: { type: 'boolean' },
      },
    });
    if (values.help === true) { write(USAGE); return 0; }
    if (values.suite === undefined || (values.base === undefined) === (values.changed === undefined)) { write(USAGE); return 2; }
    const packages = Object.fromEntries((values.package ?? []).map((p) => {
      const [name = '', dir = ''] = p.split('=');
      if (name === '' || dir === '') throw new Error(`--package ${p} is not NAME=DIR`);
      return [name, dir.replace(/\/$/, '')];
    }));
    const alias = values.alias?.replace(/\/$/, '');
    const cfg = {
      root: `${values.suite.replace(/\/$/, '')}/`, everywhere: new RegExp(values.everywhere ?? EVERYWHERE), packages,
      ...(alias === undefined ? {} : { alias: () => alias }),
    };
    let changed = values.changed ?? [];
    if (values.base !== undefined) {
      const got = changedPaths(root, values.base);
      if ('error' in got) throw new Error(got.error);
      changed = [...got.paths];
    }
    const uses = surfaceUses(cfg, repoFiles(root), (p) => readFileSync(join(root, p), 'utf8'));
    const reached = surfaceTestsFor(cfg, uses, changed);
    if (values.json === true) write(`${JSON.stringify({ suite: cfg.root, changed, all: reached === null, tests: reached ?? uses.tests }, null, 2)}\n`);
    else write(reached === null ? 'ALL\n' : reached.map((t) => `${t}\n`).join(''));
    return 0;
  } catch (e) {
    write(`siso-screen-impact: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
