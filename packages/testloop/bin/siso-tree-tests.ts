#!/usr/bin/env node
// siso-tree-tests: runs the tests that a change reaches through a folder they read (../tree-tests.ts), and the changed tests themselves.
//   siso-tree-tests.ts --base REF      a changed test is traced: red when it reads a folder that tree-tests.json does not give it
//   siso-tree-tests.ts --list --base REF     only names them
//   siso-tree-tests.ts --all           the same judgement of every test, each week: a helper can start to read a folder and no test change
//   siso-tree-tests.ts --write         traces every test and writes tree-tests.json anew (some 5 minutes on 8 cores)
//   siso-tree-tests.ts --write FILE... only the lines of these
// Exit 0 green, 1 red, 2 usage. On Linux the trace sees every program a test starts; elsewhere only node's own reads, so --write refuses.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, writeFileWhole } from '../../contract/contract.api.ts';
import { changedPaths, DEFAULT_GLOBS, discover, formatHuman, makeGraph, runSuite } from '../index.ts';
import { foldersRead, reachedBy, unsaid, type FoldersRead } from '../tree-tests.ts';

const MAP = 'packages/testloop/tree-tests.json', root = process.cwd();
const say = (s: string): void => { process.stdout.write(`${s}\n`); };

function readMap(): FoldersRead {
  const v = existsSync(join(root, MAP)) ? parseJson(readFileSync(join(root, MAP), 'utf8')) : {};
  if (!isRecord(v)) throw new Error(`${MAP} is no object`);
  return Object.fromEntries(Object.entries(v).map(([t, p]) => [t, Array.isArray(p) ? p.map(String) : []]));
}
const tracked = (): string[] => {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ls-files: ${r.stderr}`);
  return r.stdout.split('\0').filter((f) => f !== '');
};
type Folders = ReadonlyMap<string, readonly string[]>;
/** Runs these tests; traced, also the folders each green one reads. */
async function run(files: readonly string[], traced: boolean): Promise<{ readonly ok: boolean; readonly found: Folders }> {
  const all = tracked(), graph = makeGraph(root), found = new Map<string, string[]>();
  const r = await runSuite({ root, files, mode: traced ? 'cold' : 'cached',
    trace: !traced ? 'off' : process.platform === 'linux' ? 'on' : 'auto', ftraceSrc: join(import.meta.dirname, '../../deploy/ftrace.c'),
    isolation: traced ? 'process' : 'none', concurrency: availableParallelism(), changed: false, base: 'HEAD', timeoutMs: 600_000,
    saw: (t, seen) => { found.set(t, foldersRead(seen, new Set(graph.closure(t).files), all)); } });
  process.stdout.write(formatHuman(r, Math.round(process.uptime() * 1000)));
  const unseen = traced ? r.files.filter((f) => f.status === 'pass' && !found.has(f.file)).map((f) => f.file) : [];
  if (unseen.length > 0) say(`siso-tree-tests: not seen, for a test that starts the tracer itself cannot be traced: ${unseen.join(', ')}`);
  return { ok: r.ok, found };
}

async function write(only: readonly string[]): Promise<number> {
  if (process.platform !== 'linux') throw new Error('--write needs Linux: here the trace misses what the programs a test starts read');
  const all = discover(root, DEFAULT_GLOBS), was = readMap(), next: Record<string, readonly string[]> = {};
  const { ok, found } = await run(only.length > 0 ? only : all, true);
  for (const t of all) { const p = found.get(t) ?? was[t] ?? []; if (p.length > 0) next[t] = p; }
  writeFileWhole(join(root, MAP), `{\n${Object.keys(next).toSorted().map((t) => `${JSON.stringify(t)}: ${JSON.stringify(next[t])}`).join(',\n')}\n}\n`);
  say(`siso-tree-tests: ${String(Object.keys(next).length)} of ${String(all.length)} tests read a folder: ${MAP}`);
  return ok ? 0 : 1;
}

/** These tests traced: green, and none reads a folder that the map does not give it. */
async function judged(tests: readonly string[], map: FoldersRead): Promise<boolean> {
  const { ok, found } = await run(tests, true), files = tracked();
  let said = true;
  for (const [t, seen] of found) {
    const more = unsaid(map, t, seen, files);
    if (more.length === 0) continue;
    said = false;
    // RED: the weekly issue shows a log from the first such line, and 300 characters of each.
    say(`RED ${t} reads ${more.join(', ')}\n    ${MAP} does not say so, and a change there would not run it. Its line is now:\n`
      + `${JSON.stringify(t)}: ${JSON.stringify(seen)}`);
  }
  return ok && said;
}

async function check(base: string, list: boolean): Promise<number> {
  const ch = changedPaths(root, base);
  if ('error' in ch) throw new Error(ch.error);
  const map = readMap(), all = new Set(discover(root, DEFAULT_GLOBS)), own = ch.paths.filter((f) => all.has(f));
  const reached = reachedBy(map, ch.paths).filter((t) => all.has(t) && !own.includes(t));
  say(`siso-tree-tests: ${String(ch.paths.length)} files changed since ${base}: ${String(own.length)} changed tests,`
    + ` ${String(reached.length)} reached through a folder`);
  if (list) { for (const t of [...own, ...reached]) say(t); return 0; }
  let ok = own.length === 0 || await judged(own, map);
  if (reached.length > 0 && !(await run(reached, false)).ok) ok = false;
  say(`siso-tree-tests: ${ok ? 'PASS' : 'FAIL'}`);
  return ok ? 0 : 1;
}

try {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    base: { type: 'string' }, all: { type: 'boolean', default: false }, write: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false } } });
  if ([v.write, v.all, v.base !== undefined].filter(Boolean).length !== 1) {
    throw new Error('usage: siso-tree-tests.ts --base REF [--list] | --all | --write [FILE...]');
  }
  if (v.all) process.exitCode = await judged(discover(root, DEFAULT_GLOBS), readMap()) ? 0 : 1;
  else process.exitCode = v.base === undefined ? await write(positionals) : await check(v.base, v.list);
} catch (e) {
  process.stderr.write(`siso-tree-tests: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}
