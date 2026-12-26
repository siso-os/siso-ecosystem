#!/usr/bin/env node
// siso-tree-tests: runs the tests that a change reaches through a folder they read (../tree-tests.ts), and the changed tests themselves.
//   siso-tree-tests.ts --base REF      a changed test is traced: red when it reads a folder that tree-tests.json does not give it
//   siso-tree-tests.ts --list --base REF     only names them
//   siso-tree-tests.ts --all           the same judgement of every test, each week: a helper can start to read a folder and no test change
//   siso-tree-tests.ts --write         traces every test and writes tree-tests.json anew (some 5 minutes on 8 cores)
//   siso-tree-tests.ts --write FILE... only the lines of these
// Exit 0 green, 1 red, 2 usage. On Linux the trace sees every program a test starts; elsewhere only node's own reads, so --write refuses.
import { createPrivateKey } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, writeFileWhole } from '../../contract/contract.api.ts';
import { changedPaths, DEFAULT_GLOBS, discover, formatHuman, inputDigester, keygenCiSigner, localProofStore, makeGraph,
  manifestContext, mintManifestV2, readCiSigner, runSuite, signManifestV2, verifyManifestV2, type ManifestV2, type TracedAction } from '../index.ts';
import { closureVolatility, traceShareable } from '../volatility.ts';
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
  const r = await runSuite({ root, files, mode: 'cold',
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

const commit = (ref: string): string => spawnSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'],
  { encoding: 'utf8' }).stdout.trim();
const eligible = (graph: ReturnType<typeof makeGraph>, file: string): boolean =>
  traceShareable(closureVolatility(graph, graph.closure(file)), { complete: true, machines: [], writes: [] }, []);

// Only the successful main push's artifact is trusted by the workflow. The one-use key never enters a test process or the artifact.
async function publishBase(dir: string): Promise<number> {
  const sha = commit('HEAD'), env = process.env;
  if (env['GITHUB_EVENT_NAME'] !== 'push' || env['GITHUB_REF'] !== 'refs/heads/main' || sha !== env['GITHUB_SHA']) {
    throw new Error('only a main push may produce a base manifest');
  }
  const clean = (): boolean => {
    const changes = changedPaths(root, sha);
    return 'paths' in changes && !changes.paths.length && commit('HEAD') === sha;
  };
  if (!clean()) throw new Error('base checkout differs from the push');
  const graph = makeGraph(root), map = readMap(), actions = new Map<string, TracedAction>();
  const files = discover(root, DEFAULT_GLOBS).filter(f => Object.hasOwn(map, f) && eligible(graph, f));
  if (!files.length) return 0;
  const ctx = manifestContext(root, sha, new Date().toISOString().slice(0, 10));
  const r = await runSuite({ root, files, mode: 'cold', trace: 'on', isolation: 'process', concurrency: availableParallelism(),
    changed: false, base: 'HEAD', timeoutMs: 600_000, collectTrace: (f, a) => actions.set(f, a) });
  process.stdout.write(formatHuman(r, Math.round(process.uptime() * 1000)));
  if (!r.ok || !clean()) return 1;
  const generated = keygenCiSigner();
  const payload = mintManifestV2(ctx, generated.kid, Object.fromEntries(actions), Date.now());
  const raw = signManifestV2(payload, createPrivateKey(generated.privatePem));
  if (!await localProofStore(dir).putManifest?.('trunk', raw)) throw new Error('could not store base manifest');
  writeFileWhole(join(dir, 'signer.json'), generated.signerJson);
  say('siso-tree-tests: signed ' + actions.size + ' of ' + files.length + ' candidates');
  return 0;
}

// Pin the signer before any changed test runs. Re-read all input bytes only after those tests finish.
const signer = readCiSigner(process.env['SISO_CI_SIGNER_PUB_FILE'] ?? '');
async function baseProof(base: string) {
  const dir = process.env['SISO_CI_TRUNK_CAS_DIR'];
  if (!dir || !signer) return null;
  const raw = await localProofStore(dir).getManifest?.('trunk');
  if (!raw) return null;
  const ctx = manifestContext(root, commit(base), new Date().toISOString().slice(0, 10));
  const plan = verifyManifestV2(raw, signer, ctx, Date.now(), inputDigester(root));
  if (!plan) return null;
  // Only inspect input IDs after verification of the entire table, its signature and the exact base commit.
  const manifest = parseJson(raw.toString('utf8')) as ManifestV2;
  return { manifest, hits: new Set(plan.hits) };
}

async function runReached(files: readonly string[], base: string, paths: readonly string[], map: FoldersRead): Promise<boolean> {
  const graph = makeGraph(root), changed = new Set(paths);
  const proof = await baseProof(base).catch(() => { say('siso-tree-tests: base inputs unavailable, running cold'); return null; });
  const misses = { closure: 0, trace: 0, volatility: 0, 'whole-tree': 0, 'missing-manifest': 0 };
  const reason = (file: string): keyof typeof misses | null => {
    const closure = graph.closure(file);
    if (closure.files.some(f => changed.has(f))) return 'closure';
    if (!eligible(graph, file)) return 'volatility';
    const action = proof?.manifest.actions[file];
    if (!proof || !action) return map[file]?.includes('**') ? 'whole-tree' : 'missing-manifest';
    if (!proof.hits.has(file)) return 'trace';
    const inputs = action.inputIds.map(i => proof.manifest.inputs[i]);
    const opened = new Set(inputs.filter(i => i?.kind === 'O' && i.digest !== 'missing').map(i => i?.pathOrKey));
    if (!closure.files.every(f => opened.has(f))) return 'closure';
    if (closure.io && !inputs.some(i => i?.kind === 'D' && i.digest !== 'missing')) return 'trace';
    return null;
  };
  const cold = files.filter(file => {
    const miss = reason(file);
    if (miss === null) return false;
    misses[miss]++;
    return true;
  });
  say('siso-tree-tests: ' + JSON.stringify({ reached: files.length, hits: files.length - cold.length, misses }));
  return !cold.length || (await run(cold, false)).ok;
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
  if (reached.length > 0 && !await runReached(reached, base, ch.paths, map)) ok = false;
  say(`siso-tree-tests: ${ok ? 'PASS' : 'FAIL'}`);
  return ok ? 0 : 1;
}

try {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    base: { type: 'string' }, all: { type: 'boolean', default: false }, write: { type: 'boolean', default: false },
    'publish-base': { type: 'string' }, list: { type: 'boolean', default: false } } });
  if ([v.write, v.all, v['publish-base'] !== undefined, v.base !== undefined].filter(Boolean).length !== 1) {
    throw new Error('usage: siso-tree-tests.ts --base REF [--list] | --all | --write [FILE...] | --publish-base DIR');
  }
  if (v['publish-base'] !== undefined) process.exitCode = await publishBase(v['publish-base']);
  else if (v.all) process.exitCode = await judged(discover(root, DEFAULT_GLOBS), readMap()) ? 0 : 1;
  else process.exitCode = v.base === undefined ? await write(positionals) : await check(v.base, v.list);
} catch (e) {
  process.stderr.write(`siso-tree-tests: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}
