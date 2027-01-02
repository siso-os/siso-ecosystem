// The live-types door: TypeScript's checker kept in memory, asked by a command (`siso types`). It is ts-rust, a Rust port of Microsoft's
// compiler, with our changes (fork.patch) and our own crate (crate/). pin.json names the release that holds the builds and the sha256 of
// each. The program is used only when all of this holds; anything else is a reason in words, and the caller runs the ordinary compiler:
//   - fork.patch, crate/ and build.sh are the ones it was built from (pin.source);
//   - its bytes have the pinned sha256, read again when the file is not the one that its stamp was made for;
//   - it answers. Worktrees of one repo share one program, and each file is held once for equal text. Exit 75 is its own word for "I cannot say".
// It is off unless somebody asks, and it never has the last word: a gate asks Microsoft's compiler.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { field, isRecord, mayAskMemory, parseJson, writeFileWhole } from '../../contract/contract.api.ts';

export interface Pin { readonly release: string; readonly source: string; readonly binaries: Readonly<Record<string, string>> }
export interface Ways {
  readonly home?: string; readonly machine?: string; readonly cache?: string; readonly get?: (url: string) => Promise<Uint8Array>;
}
export type Binary = { readonly bin: string } | { readonly why: string };
export type Said = { readonly status: number } | { readonly why: string };
/** The files that ast-grep has an error for, and one line about the state it looked at when there are none. */
export type Linted = { readonly files: readonly string[]; readonly line: string } | { readonly why: string };

const HERE = fileURLToPath(new URL('.', import.meta.url));
/** What the resident program says when it has no answer. */
const CANNOT = 75;
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** The fingerprint of what the program is built from. */
export function sourceHash(home = HERE): string {
  const crate = readdirSync(join(home, 'crate/src')).filter((f) => f.endsWith('.rs')).toSorted().map((f) => `crate/src/${f}`);
  const h = createHash('sha256');
  for (const f of ['build.sh', 'fork.patch', 'crate/Cargo.toml', ...crate]) h.update(`${f}\0`).update(readFileSync(join(home, f))).update('\0');
  return h.digest('hex');
}

function readPin(home: string): Pin | null {
  const file = join(home, 'pin.json');
  if (!existsSync(file)) return null;
  const v = parseJson(readFileSync(file, 'utf8'));
  if (!isRecord(v) || !isRecord(v['binaries']) || typeof v['release'] !== 'string' || typeof v['source'] !== 'string') return null;
  const sums: Record<string, string> = {};
  for (const [machine, sum] of Object.entries(v['binaries'])) {
    if (typeof sum !== 'string' || !/^[0-9a-f]{64}$/.test(sum)) return null;
    sums[machine] = sum;
  }
  return { release: v['release'], source: v['source'], binaries: sums };
}

const assetUrl = (release: string, machine: string): string =>
  `https://github.com/siso-os/siso-ecosystem/releases/download/${release}/live-types-${machine}`;

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** The pin for the builds in a folder, each a file named live-types-<machine>. */
export function makePin(release: string, dir: string, home = HERE): Pin {
  const builds = readdirSync(dir).filter((f) => f.startsWith('live-types-')).toSorted();
  const sums = builds.map((f) => [f.slice('live-types-'.length), sha(readFileSync(join(dir, f)))]);
  return { release, source: sourceHash(home), binaries: Object.fromEntries(sums) };
}

/** Is this fresh build the pinned one? While the source is ahead of the pin there is nothing to compare. */
export function sameAsPinned(build: Uint8Array, machine: string, home = HERE): { readonly ok: boolean; readonly line: string } {
  const pin = readPin(home);
  if (pin?.source !== sourceHash(home)) return { ok: true, line: 'the source is ahead of the pin: release this build, then pin it' };
  const got = sha(build), want = pin.binaries[machine], ok = want === got;
  if (want === undefined) return { ok: true, line: `there is no pinned ${machine} program yet: release this build (${got}), then pin it` };
  return { ok, line: `the pinned ${machine} program is ${ok ? '' : 'NOT '}a build of this source (${got})` };
}

/** Has this file the pinned bytes? They are read once: the stamp beside it says which file had them, down to its last change (ctime, which
 *  nobody can set back). bin/live-types-fast.sh reads the same stamp. */
function isPinned(bin: string, want: string): boolean {
  if (!existsSync(bin)) return false;
  const s = statSync(bin, { bigint: true }), file = `${bin}.stamp`;
  const [written, changed] = [s.mtimeNs, s.ctimeNs].map((ns) => String(ns).replace(/(\d{9})$/, '.$1'));
  const stamp = `${want} ${String(s.size)} ${String(s.ino)} ${written} ${changed}\n`;
  if (statSync(file, { throwIfNoEntry: false })?.isFile() && readFileSync(file, 'utf8') === stamp) return true;
  const right = sha(readFileSync(bin)) === want;
  try { if (right) writeFileWhole(file, stamp); } catch { return right; }   // no stamp can be kept here: its bytes are read every time
  return right;
}

/** The pinned program for this machine, fetched once, or why there is none. */
export async function liveBinary(ways: Ways = {}): Promise<Binary> {
  const home = ways.home ?? HERE, pin = readPin(home);
  if (!pin) return { why: 'pin.json is missing or not a pin' };
  if (sourceHash(home) !== pin.source) return { why: 'its source changed since its last release' };
  const machine = ways.machine ?? `${process.platform}-${process.arch}`, want = pin.binaries[machine];
  if (want === undefined) return { why: `there is no build for ${machine}` };
  const dir = join(ways.cache ?? join(process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'live-types'), want), bin = join(dir, 'live-types');
  if (isPinned(bin, want)) return { bin };
  try {
    const bytes = await (ways.get ?? download)(assetUrl(pin.release, machine));
    if (sha(bytes) !== want) return { why: 'the program in the release is not the pinned one' };
    writeFileWhole(bin, bytes, { mode: 0o755 });
  } catch (e) { return { why: `its program could not be fetched (${e instanceof Error ? e.message : String(e)})` }; }
  return { bin };
}

type Heard = { readonly status: 0 | 2; readonly out: string } | { readonly why: string };
async function ask(args: readonly string[], cwd: string, ways: Ways, env: NodeJS.ProcessEnv, out: 'inherit' | 'pipe'): Promise<Heard> {
  if (!mayAskMemory(env)) return { why: 'a test asks, and its pass is kept by the files it opens' };
  const got = await liveBinary(ways);
  if ('why' in got) return got;
  const r = spawnSync(got.bin, args, { cwd, stdio: ['ignore', out, 'pipe'], encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status === 0 || r.status === 2) return { status: r.status, out: out === 'pipe' ? r.stdout : '' };
  const why = r.stderr.trim().replace(/^live-types: /, '');
  return { why: r.status === CANNOT && why ? why : `it failed (${r.error?.message ?? r.signal ?? `exit ${String(r.status)}`})` };
}

/** Asks the resident program in the folder `cwd`: the errors go to stdout as tsc prints them, and the status is tsc's (0 or 2).
 *  Not inside a test (mayAskMemory). */
export async function askLive(args: readonly string[], cwd: string, ways: Ways = {}, env: NodeJS.ProcessEnv = process.env): Promise<Said> {
  const said = await ask(args, cwd, ways, env, 'inherit');
  return 'why' in said ? said : { status: said.status };
}

/** What ast-grep says of the folders in `args`, from verdicts that are kept by rules, path and bytes (crate/src/lint.rs). */
export async function askLint(args: readonly string[], cwd: string, ways: Ways = {}, env: NodeJS.ProcessEnv = process.env): Promise<Linted> {
  const said = await ask(['lint', ...args], cwd, ways, env, 'pipe');
  if ('why' in said) return said;
  const lines = said.out.split('\n').filter(Boolean), [line = ''] = lines;
  if (said.status === 0 && lines.length === 1 && /^\d+ files, state [0-9a-f]{32}$/.test(line)) return { files: [], line };
  if (said.status === 0) return { why: 'it did not say what it read' };
  return lines.length > 0 ? { files: lines, line: '' } : { why: 'it named no file' };
}

/** One finding of oxlint: its file, and its line as `--format unix` prints it. */
export interface Finding { readonly file: string; readonly text: string }
function finding(json: string): Finding | null {
  let d: unknown;
  try { d = parseJson(json); } catch { return null; }
  const labels = field(d, 'labels'), span = field(Array.isArray(labels) ? labels[0] : null, 'span');
  const [file, message, severity, code] = ['filename', 'message', 'severity', 'code'].map((k) => field(d, k));
  const at = ['line', 'column'].map((k) => field(span, k));
  if (typeof file !== 'string' || typeof message !== 'string' || at.some((n) => typeof n !== 'number')) return null;
  const how = severity === 'error' ? 'Error' : severity === 'warning' ? 'Warning' : null;
  if (how === null) return null;
  return { file, text: `${file}:${at.join(':')}: ${message} [${how}${typeof code === 'string' ? `/${code}` : ''}]` };
}

/** What oxlint finds in a worktree, from the resident program: `args` are the live program's own (`oxlint ...` in crate/src/serve.rs). */
export async function askOxlint(args: readonly string[], cwd: string, ways: Ways = {}, env: NodeJS.ProcessEnv = process.env):
  Promise<{ readonly findings: readonly Finding[]; readonly line: string } | { readonly why: string }> {
  const said = await ask(['oxlint', ...args], cwd, ways, env, 'pipe');
  if ('why' in said) return said;
  const [line = '', ...rest] = said.out.split('\n').filter(Boolean), findings = rest.map(finding);
  if (said.status !== 0 || !/^\d+ files, (?:state [0-9a-f]{32}|read just now: .+)$/.test(line)) return { why: 'it did not say what it read' };
  const known = findings.filter((f) => f !== null);
  return known.length === findings.length ? { findings: known, line } : { why: 'it said something that is no finding' };
}
