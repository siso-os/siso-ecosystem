#!/usr/bin/env node
// siso-observed-test: runs test files through the strict observed-input cache (../observed-cas.ts). A file whose receipt still
// holds (every byte, folder listing and env value its process tree read digests the same now) is skipped; every other file runs
// under the recorder, and a pass the recorder can vouch for leaves a receipt for next time. Pure node:fs: Linux and macOS alike.
//   siso observed-test [--store DIR] [--trunk DIR] [--no-record] [--shadow SEED] [--shadow-bps N] FILE...
// FILE         repo-relative test files, each run as `node FILE` from the current directory (the repo root)
// --store      where receipts are read first and written (default .out/observed-cas); --trunk a store only read, after it
// --shadow     the commit-seeded shadow audit: SEED (the head commit) picks --shadow-bps basis points of the cached files (default
//              500, 5%) and runs them fresh anyway. A sampled file that fails fresh turns the run red: the observer missed an input.
// Exit 0 all green, 1 a test or the shadow audit failed, 2 bad usage.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { aggregate, lookupReceipt, OBSERVE_HOOK, observerEnv, prekeyOf, readObsLogs, recordReceipt } from '../observed-cas.api.ts';
import { DEFAULT_SHADOW_BPS, judgeShadow, shadowSample } from '../selection-audit.ts';
import type { ShadowRun } from '../selection-audit.ts';
import { sha256 } from '../observed-digest.ts';

const USAGE = 'usage: siso observed-test [--store DIR] [--trunk DIR] [--no-record] [--shadow SEED] [--shadow-bps N] FILE...\n';
/** The bytes every verdict depends on: the recorder and the code that reads its logs. A change to any of them voids every receipt. */
const HARNESS = [OBSERVE_HOOK, join(import.meta.dirname, '../observed-cas.ts'), join(import.meta.dirname, '../observed-digest.ts')];

interface Ran { readonly ok: boolean; readonly why: string }

const envMap = (env: NodeJS.ProcessEnv): Map<string, string> =>
  new Map(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));

/** One test file run under the recorder; a pass the recorder vouches for is recorded in `store` unless `store` is null. */
function runObserved(root: string, file: string, prekey: string, store: string | null, say: (s: string) => void): Ran {
  const obsDir = mkdtempSync(join(tmpdir(), 'siso-obs-'));
  try {
    const env = observerEnv({ obsDir });
    const r = spawnSync(process.execPath, [file], { cwd: root, env, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) {
      say(`${r.stdout}${r.stderr}`);
      return { ok: false, why: `exit ${String(r.status ?? r.signal)}` };
    }
    if (store === null) return { ok: true, why: 'pass' };
    const { logs, unreadable } = readObsLogs(obsDir);
    if (unreadable.length > 0) return { ok: true, why: `pass, no receipt: unreadable log ${unreadable.join(', ')}` };
    const got = aggregate(logs, { root, file, env: envMap(env) });
    if (!got.ok) return { ok: true, why: `pass, no receipt: ${got.reason}` };
    return { ok: true, why: `pass, receipt ${recordReceipt(store, prekey, got.manifest).slice(0, 12)}` };
  } finally {
    rmSync(obsDir, { recursive: true, force: true });
  }
}

export function main(argv: readonly string[], root = process.cwd(), say: (s: string) => void = (s) => { process.stdout.write(`${s}\n`); }): number {
  try {
    return run(argv, root, say);
  } catch (e) { // bad flags: usage, never a verdict
    say(`siso-observed-test: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
}

function run(argv: readonly string[], root: string, say: (s: string) => void): number {
  const { values, positionals: files } = parseArgs({
    args: [...argv], allowPositionals: true,
    options: {
      store: { type: 'string' }, trunk: { type: 'string' }, 'no-record': { type: 'boolean' }, shadow: { type: 'string' },
      'shadow-bps': { type: 'string' }, help: { type: 'boolean' },
    },
  });
  if (values.help === true) { say(USAGE); return 0; }
  const bps = values['shadow-bps'] === undefined ? DEFAULT_SHADOW_BPS : Number(values['shadow-bps']);
  if (files.length === 0 || values.shadow === '' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) { say(USAGE); return 2; }
  const store = resolve(root, values.store ?? '.out/observed-cas'), dirs = [store, ...(values.trunk === undefined ? [] : [resolve(root, values.trunk)])];
  const harness = sha256(HARNESS.map((f) => sha256(readFileSync(f))).join('\n'));
  // Looked up against the environment a run would have: the recorder's NODE_OPTIONS included, so a test that reads it can hit.
  const env = envMap(observerEnv({ obsDir: '' }));
  const cur = new Map<string, string>(), prekeys = new Map(files.map((f) => [f, prekeyOf({ file: f, harness, flags: [] })]));
  const cached: string[] = [];
  let red = 0;
  for (const file of files) {
    const prekey = prekeys.get(file) ?? '';
    const hit = lookupReceipt(dirs, prekey, file, { root, env, cur });
    if (hit !== null) { cached.push(file); say(`cached ${file} (receipt ${hit.slice(0, 12)})`); continue; }
    const ran = runObserved(root, file, prekey, values['no-record'] === true ? null : store, say);
    if (!ran.ok) red++;
    say(`${ran.ok ? 'ok' : 'FAIL'} ${file}: ${ran.why}`);
  }
  if (values.shadow !== undefined) {
    // The whole sample runs fresh, cache off: each is a canary, and a red one is an input the observer never recorded.
    const sample = shadowSample(cached, values.shadow, bps);
    const runs: ShadowRun[] = sample.map((file) => ({ file, ok: runObserved(root, file, '', null, say).ok, fromCache: false, hadReceipt: true }));
    const verdict = judgeShadow({ canary: sample, cached: [] }, runs);
    for (const line of verdict.lines) say(line);
    say(`shadow: ${String(sample.length)} of ${String(cached.length)} cached files ran fresh, ${verdict.ok ? 'all green' : 'RED'}`);
    if (!verdict.ok) red++;
  }
  say(`observed-test: ${String(files.length - cached.length)} ran, ${String(cached.length)} cached, ${red === 0 ? 'green' : 'red'}`);
  return red === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
