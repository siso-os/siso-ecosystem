// The verdict cache: one JSON entry per test file under <repo>/.out/test-cache/entries. Only a green run is stored
// (as `go test` does); a red run deletes the entry, so a red verdict always re-runs. A stored green is served only while
// the salt (node version, platform, runner source, isolation, timeout, package manifests, the env names the test
// reads) is the same AND every recorded input still has the state it had when the green was stored.
import { lstatSync, statSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { field, writeFileWhole } from '../contract/contract.api.ts';
import { MANIFESTS } from './changed.ts';
import { listFiles } from './glob.ts';
import type { InputSpec, ManifestContext } from './manifest.ts';
import { childEnv } from './exec.ts';
import { ENTRY_SCHEMA, parseEntry, readJson } from './parse.ts';
import type { Entry } from './parse.ts';
import { TREE_SKIP, inputState, keyOf, sha256 } from './state.ts';
import type { Hashes } from './state.ts';

export interface SaltParts {
  readonly file: string; readonly runner: string; readonly isolation: string; readonly timeoutMs: number;
  readonly root?: string; readonly temp?: string;
  readonly manifests: string; readonly env: readonly string[]; readonly imports?: readonly string[];
}
export interface Platform { readonly node: string; readonly arch: string; readonly os: string; readonly envValues: (name: string) => string | undefined }
/** The env values come from the environment the test child gets (childEnv), not the runner's own. */
export const HOST: Platform = { node: process.version, arch: process.arch, os: process.platform, envValues: (n) => childEnv(process.env)[n] };

// Keep the prefix kind separate from its suffix so literal placeholder strings cannot collide with paths.
function envKey(value: string | undefined, prefixes: readonly (readonly [string, string | undefined])[]) {
  if (value === undefined) return null;
  return value.split(':').map((part) => {
    for (const [kind, prefix] of prefixes) {
      if (prefix && (part === prefix || part.startsWith(`${prefix}/`))) return [kind, part.slice(prefix.length)];
    }
    return part;
  });
}

/** Everything that changes a verdict without changing a file. The node version is first: a new runtime re-runs all. */
export function saltOf(p: SaltParts, host: Platform = HOST): string {
  const paths: [string, string | undefined][] = [['repo', p.root], ['home', host.envValues('HOME')], ['tmp', p.temp ?? tmpdir()]];
  const prefixes = paths.toSorted((a, b) => (b[1]?.length ?? 0) - (a[1]?.length ?? 0));
  return sha256([ENTRY_SCHEMA, `node=${host.node}`, `arch=${host.arch}`, `os=${host.os}`, 'TZ=UTC', `runner=${p.runner}`,
    `isolation=${p.isolation}`, `timeout=${p.timeoutMs}`, `manifests=${p.manifests}`, `imports=${JSON.stringify(p.imports ?? [])}`,
    JSON.stringify(p.env.map((n) => [n, envKey(host.envValues(n), prefixes)])), `file=${p.file}`].join('\n'));
}

/** sha256 over the runner's own source: a change to how verdicts are produced invalidates every stored verdict. */
export function runnerHash(dir: string): string {
  return sha256(readdirSync(dir).filter((f) => f.endsWith('.ts')).toSorted().map((f) => `${f}\n${sha256(readFileSync(join(dir, f)))}`).join('\n'));
}

const entryPath = (cacheDir: string, file: string): string => join(cacheDir, 'entries', `${sha256(file).slice(0, 32)}.json`);

export type Lookup = { readonly hit: true; readonly entry: Entry } | { readonly hit: false; readonly reason: string; readonly entry: Entry | null };

/** A stored green whose salt and every input state still match, or a miss naming the first difference. Runs nothing. */
export function lookup(cacheDir: string, root: string, file: string, salt: string, hashes: Hashes): Lookup {
  const entry = parseEntry(readJson(entryPath(cacheDir, file)));
  if (!entry || entry.file !== file) return { hit: false, reason: 'never passed with this cache', entry: null };
  if (entry.salt !== salt) return { hit: false, reason: 'node, runner, flags, manifests or env changed', entry };
  for (const [i, input] of entry.inputs.entries()) {
    if (inputState(root, input, hashes) !== entry.states[i]) return { hit: false, reason: `${input.path} changed`, entry };
  }
  return { hit: true, entry };
}

/** What the last green run of a file looked at, whether or not it still holds. */
export const inputsOf = (cacheDir: string, file: string): Entry['inputs'] | null => parseEntry(readJson(entryPath(cacheDir, file)))?.inputs ?? null;

type Verdict = Omit<Entry, 'key' | 'states'>;
export function snapshot(root: string, e: Verdict, hashes: Hashes): Entry {
  const states = e.inputs.map((i) => inputState(root, i, hashes));
  return { ...e, states, key: keyOf(e.salt, e.inputs, states) };
}

export function persist(cacheDir: string, entry: Entry): void {
  writeFileWhole(entryPath(cacheDir, entry.file), `${JSON.stringify({ schema: ENTRY_SCHEMA, ...entry })}\n`);
}

export const store = (cacheDir: string, root: string, e: Verdict, hashes: Hashes): void => persist(cacheDir, snapshot(root, e, hashes));
export const drop = (cacheDir: string, file: string): void => rmSync(entryPath(cacheDir, file), { force: true });

/** Match kernel inputs from bytes, never from the checkout's writable stamp cache. */
export function inputDigester(root: string, env = childEnv(process.env)) {
  return ({ kind, pathOrKey }: Pick<InputSpec, 'kind' | 'pathOrKey'>): string => {
    if (kind === 'E') {
      const value = env[pathOrKey];
      return value === undefined ? 'missing' : sha256(value);
    }
    const path = join(root, pathOrKey);
    let current = root;
    for (const part of pathOrKey.split('/')) {
      current = join(current, part);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('symlink in manifest input');
    }
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) return 'missing';
    if (st.isFile()) return sha256((st.mode & 0o111) + ':' + sha256(readFileSync(path)));
    if (!st.isDirectory()) throw new Error('unsupported manifest input');
    if (kind === 'S' || kind === 'X') return sha256('directory');
    const entries = readdirSync(path, { withFileTypes: true }).map(e => [e.name, e.isDirectory(), e.isSymbolicLink()]);
    return sha256(JSON.stringify(entries.toSorted(([a], [b]) => String(a) < String(b) ? -1 : 1)));
  };
}

export function manifestContext(root: string, trunkSha: string, todayUtc: string, serviceDigest?: string, id = 'trunk'): ManifestContext {
  if (serviceDigest !== undefined && !/^[a-f0-9]{64}$/.test(serviceDigest)) throw new Error('expected SHA-256 service digest');
  const digest = inputDigester(root);
  const lock = readJson(join(root, 'kit.lock'));
  const runner = runnerHash(import.meta.dirname);
  const ref = field(lock, 'bedrockRef');
  const policy = ['kit.lock', 'rules.json', 'gates.config.json', 'tsconfig.json', '.siso/ci-daemon.json', ...MANIFESTS];
  const ambient = listFiles(root, name => TREE_SKIP.has(name)).filter(p => p.endsWith('.d.ts'));
  const policyHash = sha256(JSON.stringify([runner, [...policy, ...ambient].map(pathOrKey => [pathOrKey, digest({ kind: 'O', pathOrKey })])]));
  const libc = process.platform === 'linux' ? (/musl/.test(readFileSync('/proc/self/maps', 'utf8')) ? 'musl' : 'glibc') : 'system';
  const platform = { os: process.platform, arch: process.arch, libc, caseSensitiveFs: caseSensitive(root) };
  return { id, trunkSha, todayUtc, platform, nodeVersion: process.version, bedrockRef: typeof ref === 'string' ? ref : runner,
    policyHash, ...(serviceDigest ? { serviceDigest } : {}) };
}

// A verifier may have a read-only checkout. Compare two spellings without creating a probe in it.
function caseSensitive(root: string): boolean {
  const names = new Set(readdirSync(root));
  for (const name of names) {
    const alias = name.replace(/[a-zA-Z]/, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
    if (alias !== name) return names.has(alias) || !lstatSync(join(root, alias), { throwIfNoEntry: false });
  }
  const alias = root.replace(/[a-zA-Z](?=[^/]*$)/, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
  if (alias === root) throw new Error('cannot determine filesystem case sensitivity');
  return lstatSync(alias, { throwIfNoEntry: false })?.ino !== lstatSync(root).ino;
}
