#!/usr/bin/env node
// siso-mistakes: does this project hold a mistake we have already paid for? Reads JavaScript, TypeScript and Postgres migrations
// in any git repo, needs no install, and says how to fix each one. Exit 0 = none, 1 = found, 2 = could not look.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { knownMistakes } from '../packages/gates/index.ts';

const dir = resolve(process.argv[2] ?? '.');
const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
if (listed.status !== 0) {
  process.stderr.write(`siso-mistakes: ${dir} is not a git project\n`);
  process.exit(2);
}
const files = [...new Set(listed.stdout.split('\0'))].filter((f) => f !== '' && statSync(join(dir, f), { throwIfNoEntry: false })?.isFile());
const found = files.flatMap((f) => (/\.(?:sql|[cm]?[jt]s|[jt]sx)$/.test(f) ? knownMistakes(f, readFileSync(join(dir, f), 'utf8')) : []));
for (const m of found) process.stdout.write(`${m.file}:${m.line} ${m.rule}: ${m.message}\n  fix: ${m.fix}\n`);
process.stdout.write(`siso-mistakes: ${found.length === 0 ? 'none found' : `${found.length} found`}\n`);
process.exitCode = found.length > 0 ? 1 : 0;
