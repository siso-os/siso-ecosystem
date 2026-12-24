// Files a generator laid into this repo and nobody has changed since. They are not this repo's own code, so the rules about how code
// is written leave them out; the rules that hold for anybody's bytes do not (MAY_LEAVE).
//   The generator writes a list of what it laid, with each file's hash; generators.json names that file and its fields.
//   kit.lock params.laid pins one list by its SHA-256. `init` pins the list it finds. After that only `siso-kit.ts laid . --generator
//   <folder>` pins another, once it has run the generator itself and found every entry in what came out.
// A file is laid only while its list is the pinned one and its own bytes have the listed hash: one changed byte, or a path put on the
// list by hand, and it is judged like any other. Of the root of the repo only source files count, and nothing in a dot folder: the rest
// there is what the kit writes and what decides about the checks.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { field, isRecord, parseJson, readJsonOrNull, sha256, strings } from '../contract/contract.api.ts';
import type { Finding as AnyFinding } from './types.ts';
import { globTest } from './v2/source.ts';
import type { Finding } from './v2/types.ts';

const LOCK = 'kit.lock', SEE = 'packages/gates/laid.ts', PIN = 'node .agents/siso-kit.ts laid . --generator <folder of the generator>';
/** Families of rules about how code is written. A family missing here, and every one added later, holds for laid files too: secrets,
 *  LIVE hosts, personal data, files too large for git, migrations, workflows and the kit's own files. */
const MAY_LEAVE: ReadonlySet<string> = new Set(['ast-grep', 'async', 'dead', 'doc-links', 'docs', 'errors', 'exemptions', 'flaky', 'imports',
  'layers', 'layout', 'lint', 'money', 'react', 'reality', 'role-check', 'roles', 'security', 'suppress', 'tests', 'types']);
/** What a file is told because of where it stands and who imports it: for an entry, that is the generator's doing. */
const PLACE: ReadonlySet<string> = new Set(['dead/unused-export', 'layout/outside-slice']);

interface Generator {
  readonly by: string; readonly list: string; readonly version: string; readonly files: string; readonly make: string; readonly args: readonly string[];
  /** The app's own files that the generator's code starts by their name, as globs: nothing imports them, and where they stand is its choice. */
  readonly entries: readonly string[];
}
function generators(): Generator[] {
  const rows = field(parseJson(readFileSync(new URL('generators.json', import.meta.url), 'utf8')), 'generators');
  return (Array.isArray(rows) ? rows : []).map((row): Generator => {
    const text = (key: string): string => {
      const v = field(row, key);
      if (typeof v !== 'string' || v === '') throw new Error(`packages/gates/generators.json: a generator needs "${key}"`);
      return v;
    };
    return { by: text('by'), list: text('list'), version: text('version'), files: text('files'), make: text('make'),
      args: strings(field(row, 'args')), entries: strings(field(row, 'entries')) };
  });
}

/** What kit.lock params.laid holds: which list, and exactly which one. */
export interface LaidPin { readonly list: string; readonly version: string; readonly files: number; readonly sha256: string }
export function laidPinProblem(v: unknown): string | null {
  const list = field(v, 'list'), version = field(v, 'version'), files = field(v, 'files'), hash = field(v, 'sha256');
  if (!generators().some((g) => g.list === list)) return 'params.laid.list is no list packages/gates/generators.json knows';
  const whole = typeof version === 'string' && typeof files === 'number' && Number.isSafeInteger(files) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
  return whole ? null : 'params.laid needs list, version, files and sha256, as `siso-kit.ts laid` writes them';
}
export const validLaidPin = (v: unknown): v is LaidPin => laidPinProblem(v) === null;

interface List { readonly version: string; readonly entries: ReadonlyMap<string, string> }
const counts = (path: string): boolean => /^[^./\\][^/\\]*(?:\/|\.[cm]?[jt]sx?$)/.test(path) && posix.normalize(path) === path;
function readList(repo: string, g: Generator): List | string {
  const raw = readJsonOrNull(join(repo, g.list)), version = field(raw, g.version), files = field(raw, g.files);
  if (typeof version !== 'string' || version === '' || !isRecord(files)) return `${g.list} is missing, or has no "${g.version}" and "${g.files}"`;
  const entries = new Map<string, string>();
  for (const [path, hash] of Object.entries(files)) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{24,64}$/.test(hash)) return `${g.list}: ${path} needs 24 or more hex letters of its SHA-256`;
    if (counts(path)) entries.set(path, hash);
  }
  return { version, entries };
}
const pinOf = (g: Generator, list: List): LaidPin => ({ list: g.list, version: list.version, files: list.entries.size,
  sha256: sha256(JSON.stringify([list.version, [...list.entries].toSorted(([a], [b]) => (a < b ? -1 : 1))])) });
/** The list a repo arrives with, for `init` to pin; undefined when no known generator made it. */
export function laidAtInit(repo: string): LaidPin | undefined {
  const g = generators().find((x) => existsSync(join(repo, x.list)));
  if (g === undefined) return undefined;
  const list = readList(repo, g);
  if (typeof list === 'string') throw new Error(list);
  return pinOf(g, list);
}
/** Who laid it, for the line in AGENTS.md. */
export const laidBy = (pin: LaidPin): string => generators().find((g) => g.list === pin.list)?.by ?? pin.list;

export interface Laid {
  /** Is this file there because of the generator: one it laid that nobody changed, or one its code starts by name? */
  readonly given: (file: string) => boolean;
  readonly problems: readonly Finding[];
  /** Splits findings into this repo's own and those left out. */
  readonly split: <T extends AnyFinding>(findings: readonly T[]) => { readonly own: readonly T[]; readonly out: readonly T[] };
  /** One line for doctor and verify: how much was left out, and whose it is. Empty when no generator made this repo. */
  readonly line: (out: readonly AnyFinding[]) => string;
}
const asLaid = (path: string, hash: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && sha256(readFileSync(path)).startsWith(hash);

export function readLaid(repo: string): Laid {
  const pin = field(field(readJsonOrNull(join(repo, LOCK)), 'params'), 'laid');
  const nothing = (line: string): Laid => ({ given: () => false, problems: [], split: (all) => ({ own: all, out: [] }), line: () => line });
  if (!validLaidPin(pin)) { // a malformed pin is kit/lock-invalid
    const g = generators().find((x) => existsSync(join(repo, x.list)));
    return nothing(g === undefined || pin !== undefined ? '' : `not ours: nothing left out. ${g.by} made this repo, but ${LOCK} does not pin ${g.list}: ${PIN}`);
  }
  const g = generators().find((x) => x.list === pin.list);
  if (g === undefined) return nothing('');
  const list = readList(repo, g), now = typeof list === 'string' ? null : pinOf(g, list), problems: Finding[] = [];
  if (now === null || now.sha256 !== pin.sha256) {
    const what = now === null ? String(list) : `${g.list} is not the list ${LOCK} pins: ${pin.version} with ${pin.files} files, now ${now.version} with ${now.files}`;
    problems.push({ gate: 'laid', rule: 'laid/not-the-pinned-list', file: g.list, line: 1, see: SEE, severity: 'error', kind: 'safety',
      message: `${what}. Only ${g.by} itself may change what is on it.`, fix: `restore it from git. If an update by ${g.by} wrote it, prove that: ${PIN}.` });
  }
  const entries = typeof list === 'string' ? [] : [...list.entries], files = new Set(entries.filter(([p, hash]) => asLaid(join(repo, p), hash)).map(([p]) => p));
  const changed = entries.filter(([p]) => !files.has(p) && existsSync(join(repo, p))).length;
  const entry = g.entries.map(globTest), given = (file: string): boolean => files.has(file) || entry.some((t) => t(file));
  return {
    given, problems,
    split: (all) => {
      const out = new Set(all.filter((f) => (PLACE.has(f.rule) ? given(f.file) : files.has(f.file) && MAY_LEAVE.has(f.rule.split('/')[0] ?? ''))));
      return { own: all.filter((f) => !out.has(f)), out: [...out] };
    },
    line: (out) => {
      const unsafe = out.filter((f) => f.rule.startsWith('security/')).length;
      return `not ours: ${out.length} finding(s)${unsafe ? ` (${unsafe} of them security/*)` : ''} left out, on what ${g.by} ${pin.version} laid here and nobody changed: ${files.size} files`
        + (changed ? `; ${changed} more were changed here and are checked like your own` : '');
    },
  };
}

/** Lay the same version again with the generator itself, and pin the repo's list only if every entry on it comes out the same. */
export function provenLaid(repo: string, generator: string): LaidPin | string {
  const g = generators().find((x) => existsSync(join(repo, x.list)));
  if (g === undefined) return `no list of a known generator here (${generators().map((x) => x.list).join(', ')})`;
  const mine = readList(repo, g), make = join(generator, g.make);
  if (typeof mine === 'string') return mine;
  if (!existsSync(make)) return `${make} is not there: --generator is the folder of ${g.by} that holds ${g.make}`;
  // A generator with edits of its own still calls itself by the version of its last commit.
  const git = spawnSync('git', ['-C', generator, 'status', '--porcelain', '--', '.'], { encoding: 'utf8' });
  if (git.status !== 0 || git.stdout !== '') return `${generator} is no clean git checkout, so nothing shows which version it really is`;
  const beside = mkdtempSync(join(tmpdir(), 'siso-laid-')), app = join(beside, 'app');
  try {
    const r = spawnSync(process.execPath, [make, app, ...g.args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    const fresh = r.status === 0 ? readList(app, g) : `${g.make} failed: ${r.stderr.trim().split('\n')[0] ?? ''}`;
    if (typeof fresh === 'string') return fresh;
    if (fresh.version !== mine.version) return `this repo is on ${g.by} ${mine.version} and that folder lays ${fresh.version}: check that version out there, or update the repo with it first`;
    const wrong = [...mine.entries].filter(([path, hash]) => fresh.entries.get(path) !== hash).map(([path]) => path);
    if (wrong.length) return `${g.by} ${mine.version} does not lay ${wrong.slice(0, 5).join(', ')}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ''} like that: restore ${g.list}`;
    return pinOf(g, mine);
  } finally { rmSync(beside, { recursive: true, force: true }); }
}
