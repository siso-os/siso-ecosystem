// The one-pass door: six walls (ast-grep's scan, mock-ratchet, shape, cache-lint, wiring-audit, gitleaks) in one native program that
// reads and parses the tree once. The program is Blood source in ./blood; pin.json names the release that holds its build for each
// machine and the sha256 of every file in it. The door hands out a binary only when all of this holds:
//   - the Blood source and gitleaks.toml are the ones the binary was built from (pin.source);
//   - the TypeScript twins it copies, today's six commands and ast-grep's version are the ones it was compared with (pin.twins);
//   - its bytes have the pinned sha256, checked on every run, and it starts on this machine.
// Anything else is a reason in words: the caller then runs today's six tools. A missing binary is never a green one.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts';

export { classifyChange, computeSemanticHash, shouldInvalidateDependents, shouldRunDirectTests } from './dice-semhash.ts';
export type { DependentOptions, SemanticChange, SemanticHash } from './dice-semhash.ts';
export { buildImpactIndex, mergeImpactIndex, parseV8CoverageDir, selectImpactedTests } from './v8-impact.ts';
export type { ImpactIndex, Interval, ParseOptions, Selection, SelectOptions, TestCoverage } from './v8-impact.ts';

export interface OnePassStep { readonly name: string; readonly cmd: readonly string[] }
export interface Pin { readonly release: string; readonly source: string; readonly twins: string; readonly binaries: Readonly<Record<string, string>> }
/** `stale`: the source or a twin changed since the binary was made. Otherwise it could not be got. */
export type OnePass = { readonly bin: string } | { readonly why: string; readonly stale: boolean };

/** The steps of siso-check it answers for, by the word its findings start with. */
export const ANSWERS: Readonly<Record<string, string>> = {
  'ast-grep': 'ast-grep-scan', parse: 'ast-grep-scan', 'mock-ratchet': 'mock-ratchet', shape: 'shape', 'cache-lint': 'cache-lint',
  'wiring-audit': 'wiring-audit', gitleaks: 'gitleaks',
};
export const SIX: ReadonlySet<string> = new Set(Object.values(ANSWERS));
const HOME = 'packages/engine', RULES = `${HOME}/gitleaks.toml`;
export const PIN_FILE = `${HOME}/pin.json`;
/** What a change to today's tools can touch; the ast-grep rules and the budgets are read from the tree on every run. */
const TWINS = ['packages/lint/mock-ratchet.ts', 'bin/siso-format-check.ts', 'bin/siso-cache-lint.ts', 'packages/fleet/bin/wiring-audit.ts',
  'packages/fleet/bin/wiring-audit-modules.ts', 'packages/lint/ast-grep/ast-grep-bin.ts', 'packages/lint/ast-grep/opt-in/sgconfig.yml', 'sgconfig.yml'];

/** The files of a folder; a build leaves a folder named .blood among them. */
function under(repo: string, dir: string, want: RegExp): string[] {
  if (!existsSync(join(repo, dir))) return [];
  const files = readdirSync(join(repo, dir), { withFileTypes: true }).filter((f) => f.isFile() && want.test(f.name));
  return files.map((f) => `${dir}/${f.name}`).toSorted();
}

function hashOf(repo: string, files: readonly string[], more: readonly string[] = []): string {
  const h = createHash('sha256');
  for (const f of files) {
    const p = join(repo, f);
    h.update(`${f}\0`).update(existsSync(p) ? readFileSync(p) : 'gone').update('\0');
  }
  for (const m of more) h.update(m).update('\0');
  return h.digest('hex');
}

/** Files that only one kind of machine compiles wait in on/<platform>/ (Blood reads every folder below its
 * package, so not in blood/) and are put beside the others for a build. */
const BLOOD = `${HOME}/blood`, PLATFORMS = ['darwin', 'linux'], STAMP = 'version.blood';
const ofPlatform = (repo: string, on: string): string[] => under(repo, `${HOME}/on/${on}`, /\.blood$/);

/** The fingerprint of what the binaries are built from: every machine's files, and nothing that `ready` makes. */
export function sourceHash(repo: string): string {
  const own = PLATFORMS.flatMap((on) => ofPlatform(repo, on)), made = new Set([STAMP, ...own.map((f) => basename(f))]);
  return hashOf(repo, [...under(repo, BLOOD, /\.(?:blood|lock)$/).filter((f) => !made.has(basename(f))), ...own, RULES]);
}

/** Before a build: this machine's own files in their place, and the fingerprint as a constant, so a program can say what it is. */
export function ready(repo: string, machine: string): string {
  const on = machine.split('-', 1)[0] ?? '', name = `${sourceHash(repo)}-${on}`;
  for (const f of ofPlatform(repo, on)) writeFileWhole(join(repo, BLOOD, basename(f)), readFileSync(join(repo, f)));
  writeFileWhole(join(repo, BLOOD, STAMP), `namespace op\n\n/// Made by siso-one-pass.ts ready.\npub const PROGRAM: str = "${name}"\n`);
  return name;
}

/** The fingerprint of what it stands in for: the tools' own code, how they are called, and which ast-grep. */
export function twinsHash(repo: string, today: readonly OnePassStep[]): string {
  const pkg = parseJson(readFileSync(join(repo, 'package.json'), 'utf8'));
  const dev = isRecord(pkg) && isRecord(pkg['devDependencies']) ? pkg['devDependencies'] : {};
  const calls = today.filter((s) => SIX.has(s.name) && s.name !== 'gitleaks').map((s) => `${s.name} ${basename(s.cmd[0] ?? '')} ${s.cmd.slice(1).join(' ')}`);
  return hashOf(
    repo,
    [...TWINS, ...under(repo, 'packages/bench/cachelint', /(?<!\.test)\.ts$/)],
    [`ast-grep ${String(dev['@ast-grep/cli'])}`, ...calls.toSorted()],
  );
}

export function readPin(repo: string): Pin | null {
  const p = join(repo, PIN_FILE);
  if (!existsSync(p)) return null;
  const v = parseJson(readFileSync(p, 'utf8'));
  if (!isRecord(v) || !isRecord(v['binaries'])) return null;
  const { release, source, twins } = v, binaries = Object.entries(v['binaries']);
  if (typeof release !== 'string' || typeof source !== 'string' || typeof twins !== 'string') return null;
  const sums: Record<string, string> = {};
  for (const [k, sum] of binaries) { if (typeof sum !== 'string' || !/^[0-9a-f]{64}$/.test(sum)) return null; sums[k] = sum; }
  return { release, source, twins, binaries: sums };
}

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
export const assetUrl = (release: string, machine: string): string =>
  `https://github.com/siso-os/siso-ecosystem/releases/download/${release}/onepass-${machine}`;

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** The pin for the builds in a folder, each a file named onepass-<machine>. */
export function makePin(repo: string, release: string, dir: string, today: readonly OnePassStep[]): Pin {
  const builds = readdirSync(dir).filter((f) => f.startsWith('onepass-')).toSorted();
  return { release, source: sourceHash(repo), twins: twinsHash(repo, today),
    binaries: Object.fromEntries(builds.map((f) => [f.slice('onepass-'.length), sha(readFileSync(join(dir, f)))])) };
}

/** Is this fresh build the pinned one? While the source is ahead of the pin there is nothing to compare: today's tools run. */
export function sameAsPinned(repo: string, build: Uint8Array, machine: string): { ok: boolean; line: string } {
  const pin = readPin(repo);
  if (pin?.source !== sourceHash(repo)) return { ok: true, line: 'the source is ahead of the pin: release this build, then pin it' };
  const got = sha(build), ok = pin.binaries[machine] === got;
  return { ok, line: `the pinned ${machine} binary is ${ok ? '' : 'NOT '}a build of this source (${got})` };
}

export interface Ways {
  readonly machine?: string; readonly cache?: string; readonly get?: (url: string) => Promise<Uint8Array>;
  readonly env?: NodeJS.ProcessEnv;
}

const hasBytes = (bin: string, want: string): boolean => existsSync(bin) && sha(readFileSync(bin)) === want;
/** Where the kit carries its own copy, so whoever has the kit installed needs no network for it. */
const inKit = (repo: string, want: string): string => join(repo, 'node_modules/.cache/siso-one-pass', want, 'onepass');

/**
 * The binary for this tree on this machine, or why there is none. `today` is what `check` stands in for; a caller that asks for another of
 * its words (`try`, `live`) passes null, because a change to those tools says nothing about them.
 */
export async function onePass(repo: string, today: readonly OnePassStep[] | null, ways: Ways = {}): Promise<OnePass> {
  const no = (why: string, stale = false): OnePass => ({ why, stale });
  const pin = readPin(repo);
  if (!pin) return no(`${PIN_FILE} is missing or not a pin`, true);
  if (sourceHash(repo) !== pin.source) return no('its Blood source changed since its last release', true);
  if (today && twinsHash(repo, today) !== pin.twins) return no('a tool it stands in for changed since it was last compared with it', true);
  const machine = ways.machine ?? `${process.platform}-${process.arch}`, want = pin.binaries[machine];
  if (want === undefined) return no(`there is no build for ${machine}`, true);
  const dir = join(ways.cache ?? join(process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'siso-one-pass'), want), own = inKit(repo, want);
  const bin = hasBytes(own, want) ? own : join(dir, 'onepass');
  if (bin !== own && !hasBytes(bin, want)) {
    const url = assetUrl(pin.release, machine);
    let bytes: Uint8Array | null = null, why = '';
    for (let i = 0; i < 3 && bytes === null; i++) {
      try { bytes = await (ways.get ?? download)(url); } catch (e) { why = e instanceof Error ? e.message : String(e); }
    }
    if (bytes === null) return no(`its binary could not be fetched (${why})`);
    if (sha(bytes) !== want) return no('the binary in the release is not the pinned one');
    try { writeFileWhole(bin, bytes, { mode: 0o755 }); } catch (e) {
      return no(`its binary could not be kept (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const hello = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 10_000 });
  if (hello.status === 0 && hello.stdout.startsWith('one-pass ')) return { bin };
  return no(`its binary does not start on this machine (${hello.error?.message ?? `exit ${String(hello.status)}`})`);
}

/** Part of putting a kit on a machine: gets the binary now and leaves it in the kit. A kit without packages is not installed yet. */
export async function fetchOnePass(repo: string, ways: Ways = {}): Promise<OnePass> {
  const got = await onePass(repo, null, ways);
  if (!('bin' in got) || !existsSync(join(repo, 'node_modules'))) return got;
  const own = inKit(repo, basename(dirname(got.bin)));
  // Packages may be read-only (behind the wall of siso-diff-mutants they are): the cache of the machine holds the same bytes.
  try { if (own !== got.bin) writeFileWhole(own, readFileSync(got.bin), { mode: 0o755 }); } catch { return got; }
  return { bin: own };
}

/** `live`: ask the memory of this machine first (LIVE.md). Without one the program does the work itself, and says the same. */
export const onePassStep = (bin: string, live = false): OnePassStep =>
  ({ name: 'one-pass', cmd: [bin, ...(live ? ['live'] : []), 'check', `--secrets=${RULES}`] });

export interface Told { readonly name: string; readonly ok: boolean; readonly tail: string }
/** The steps the findings of a red run belong to. Its lines are short; today's tool for that step says the same at length. */
const pointed = (tail: string): Set<string | undefined> => new Set(tail.split('\n').map((l) => ANSWERS[l.trim().split(' ', 1)[0] ?? '']));
export const pointsAt = (tail: string): Set<string> => new Set([...SIX].filter((n) => pointed(tail).has(n)));

/** Where both ran and only one of them objects: a line for each such check. The run is red already, by the one that does. */
export function differences(results: readonly Told[]): string[] {
  const own = results.find((r) => r.name === 'one-pass');
  if (!own || own.tail.split('\n').length >= 25) return []; // a tail that was cut names too few
  const said = pointsAt(own.tail);
  return results.filter((r) => SIX.has(r.name) && r.ok === said.has(r.name))
    .map((r) => `one-pass and ${r.name} DIFFER: only ${r.ok ? 'one-pass' : r.name} objects. One of the two is wrong: mend it.`);
}

/**
 * Is there a memory to ask? One is started when there is none; it ends itself after half an hour without a question. It gets none of this
 * process's git variables (a hook sets some, and they speak of one checkout), and stands in no checkout.
 */
export async function wake(bin: string, all: NodeJS.ProcessEnv): Promise<boolean> {
  const env = Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'LANG', 'XDG_CONFIG_HOME', 'SISO_LIVE_DIR'].flatMap((k) => {
    const v = all[k];
    return v === undefined ? [] : [[k, v]];
  }));
  const child = spawn(bin, ['live', 'serve'], { cwd: homedir(), detached: true, env, stdio: ['ignore', 'ignore', 'pipe'] });
  // Its first line is "ready" or "already running"; without one within a second the work is done without it.
  const said = await new Promise<boolean>((done) => {
    const late = setTimeout(() => { done(false); }, 1000);
    const end = (yes: boolean): void => { clearTimeout(late); done(yes); };
    child.once('error', () => { end(false); });
    child.once('exit', (code) => { end(code === 0); });
    child.stderr.once('data', () => { end(true); });
  });
  child.stderr.destroy();
  child.unref();
  return said;
}

export type Place = 'instead' | 'beside';
/**
 * `instead`: One Pass in place of the six, and the six when there is no binary to trust.
 * `beside`: a second opinion. Both run, so where they differ one of them is red; a binary that should be there and is not is red too.
 */
export async function withOnePass<S extends OnePassStep>(
  repo: string, list: readonly S[], today: readonly OnePassStep[], place: Place, ways: Ways = {},
): Promise<{ list: (S | OnePassStep)[]; line: string | null }> {
  if (!existsSync(join(repo, HOME))) return { list: [...list], line: null }; // another repo, which never had it
  const got = await onePass(repo, today, ways);
  // Never in CI, whose machines are new each time, and never as a second opinion, which has to be worked out.
  const env = ways.env ?? process.env;
  const live = place === 'instead' && 'bin' in got && !env['CI'] && env['SISO_LIVE'] !== '0' && await wake(got.bin, env);
  if ('bin' in got) return { list: [onePassStep(got.bin, live), ...(place === 'instead' ? list.filter((s) => !SIX.has(s.name)) : list)], line: null };
  if (place === 'instead' || got.stale) return { list: [...list], line: `one-pass is not used: ${got.why}. Today's tools run instead.` };
  const red = `process.stderr.write(${JSON.stringify(`one-pass is MISSING: ${got.why}\n`)}); process.exitCode = 1;`;
  return { list: [{ name: 'one-pass', cmd: [process.execPath, '-e', red] }, ...list], line: null };
}
