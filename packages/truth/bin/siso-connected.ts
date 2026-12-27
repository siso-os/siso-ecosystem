#!/usr/bin/env node
// siso-connected: which files reach a program that really runs, and which are finished, tested and connected to nothing.
//   siso-connected.ts [--repo DIR] [--program PATH].. [--since REF] [--all] [--json]
// The programs are every --program, or `prodEntrypoints` in the repo's gates.config.json. Nothing is written.
// It lists the files a program loads and uses nothing of (loaded-only); --all adds those no program loads (tools, scripts and types too).
// With --since REF it judges only the code files added since that commit, and one that is loaded-only fails the run.
// Exit 0 = listed, or nothing new is unconnected; 1 = new code that no program uses; 2 = usage, or a program does not build.
import { spawnSync } from 'node:child_process';
import { lstatSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { declaredPrograms, unconnected, weighPrograms } from '../connected.ts';
import type { Weight } from '../connected.ts';
import { walk } from '../lib/inputs.ts';
import { canEmpty } from '../take-out.ts';

const fail = (m: string): never => { console.error(`siso-connected: ${m}`); process.exit(2); };
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function options(): { repo: string; program: string[]; since: string | undefined; all: boolean; json: boolean } {
  try {
    const { values: v } = parseArgs({ options: {
      repo: { type: 'string', default: '.' }, program: { type: 'string', multiple: true, default: [] }, since: { type: 'string' },
      all: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
    } });
    return { repo: resolve(v.repo), program: v.program, since: v.since, all: v.all, json: v.json };
  } catch (e) { return fail(said(e)); }
}

/** A moved file is not new; a copy of an old one is, whatever the reader's own Git settings call it. */
function addedSince(repo: string, ref: string): Set<string> {
  const r = spawnSync('git', ['-C', repo, 'diff', '--name-only', '--find-renames', '--diff-filter=A', '-z', '--end-of-options', ref, '--'],
    { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) return fail(`--since ${ref} is no commit here: ${r.stderr.trim()}`);
  return new Set(r.stdout.split('\0').filter(Boolean));
}

const SKIP = new Set(['.git', 'node_modules']);
/** Matches `walk()` for one git-reported path without scanning the whole repo: no skipped segments, no symlinked dirs or files. */
function isWalkedFile(root: string, rel: string): boolean {
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || SKIP.has(part))) return false;
  let cur = root;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i] ?? '');
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined || !(i < parts.length - 1 ? st.isDirectory() : st.isFile())) return false;
  }
  return true;
}

const o = options(), programs = o.program.length > 0 ? o.program : declaredPrograms(o.repo);
if (programs.length === 0) fail('name the programs: --program PATH, or "prodEntrypoints" in gates.config.json');
const fresh = o.since === undefined ? null : addedSince(o.repo, o.since);
const judged = fresh === null
  ? walk(o.repo).filter(canEmpty)
  : [...fresh].filter((p) => canEmpty(p) && isWalkedFile(o.repo, p)).toSorted();
let weights: Map<string, Weight> = new Map();
try { weights = await weighPrograms(o.repo, programs, fresh === null ? undefined : new Set(judged)); } catch (e) {
  fail(`the programs do not build, so nothing was judged:\n${said(e)}`);
}

const found = unconnected(judged, weights, (p) => statSync(join(o.repo, p)).size);
const loadedOnly = found.filter((f) => f.reach === 'loaded-only'), notLoaded = found.length - loadedOnly.length;
const shown = o.all ? found : loadedOnly;
const ofNew = fresh === null ? '' : ' new';
console.log(o.json ? JSON.stringify({ schema: 'siso.connected/1', programs, files: weights.size, unconnected: shown, notLoaded }, null, 2) : [
  ...shown.map((f) => `${f.reach.padEnd(12)} ${String(f.bytes).padStart(7)} bytes  ${f.file}`),
  `connected: ${programs.length} program(s) load ${weights.size} files; they use nothing of ${loadedOnly.length}${ofNew}, `
    + `and ${notLoaded} more${ofNew} are loaded by none`,
].join('\n'));
process.exitCode = fresh !== null && loadedOnly.length > 0 ? 1 : 0;
