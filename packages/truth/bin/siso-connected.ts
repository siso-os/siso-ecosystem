#!/usr/bin/env node
// siso-connected: which files reach a program that really runs, and which are finished, tested and connected to nothing.
//   siso-connected.ts [--repo DIR] [--program PATH].. [--since REF] [--all] [--json]
// The programs are every --program, or `prodEntrypoints` in the repo's gates.config.json. Nothing is written.
// It lists the files a program loads and uses nothing of (loaded-only); --all adds those no program loads (tools, scripts and types too).
// With --since REF it judges only the code files added since that commit, and one that is loaded-only fails the run.
// Exit 0 = listed, or nothing new is unconnected; 1 = new code that no program uses; 2 = usage, or a program does not build.
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gitRead, revParseCommit } from '../../host/index.ts';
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
  const base = revParseCommit(repo, ref);
  if (base === null) return fail(`--since ${ref} is no commit here`);
  const r = gitRead(repo, ['diff', '--name-only', '--find-renames', '--diff-filter=A', '-z', base, '--']);
  if (r.status !== 0) return fail(r.err.trim());
  return new Set(r.out.toString('utf8').split('\0').filter(Boolean));
}

const o = options(), programs = o.program.length > 0 ? o.program : declaredPrograms(o.repo);
if (programs.length === 0) fail('name the programs: --program PATH, or "prodEntrypoints" in gates.config.json');
const source = walk(o.repo).filter(canEmpty), fresh = o.since === undefined ? null : addedSince(o.repo, o.since);
let weights: Map<string, Weight> = new Map();
try { weights = await weighPrograms(o.repo, programs); } catch (e) { fail(`the programs do not build, so nothing was judged:\n${said(e)}`); }

const found = unconnected(fresh === null ? source : source.filter((p) => fresh.has(p)), weights, (p) => statSync(join(o.repo, p)).size);
const loadedOnly = found.filter((f) => f.reach === 'loaded-only'), notLoaded = found.length - loadedOnly.length;
const shown = o.all ? found : loadedOnly;
if (o.json) console.log(JSON.stringify({ schema: 'siso.connected/1', programs, files: weights.size, unconnected: shown, notLoaded }, null, 2));
else {
  for (const f of shown) console.log(`${f.reach.padEnd(12)} ${String(f.bytes).padStart(7)} bytes  ${f.file}`);
  console.log(`connected: ${programs.length} program(s) load ${weights.size} files; they use nothing of ${loadedOnly.length}${fresh === null ? '' : ' new'}`
    + `, and ${notLoaded} more${fresh === null ? '' : ' new'} are loaded by none`);
}
process.exitCode = fresh !== null && loadedOnly.length > 0 ? 1 : 0;
