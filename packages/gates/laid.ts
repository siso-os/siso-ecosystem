// Files a generator laid into this repo and nobody has changed since. They are not this repo's own code, so the rules about how code
// is written leave them out; the rules that hold for anybody's bytes do not (MAY_LEAVE).
//   The generator writes a list of what it laid, with each file's hash; generators.json names that file and its fields.
//   kit.lock params.laid pins one list by its SHA-256. `init` pins the list it finds. After that only `siso-kit.ts laid . --generator
//   <folder>` pins another, once it has run the generator itself and found every entry in what came out.
// A file is laid only while its list is the pinned one and its own bytes have the listed hash: one changed byte, or a path put on the
// list by hand, and it is judged like any other. Of the root of the repo only source files count, and nothing in a dot folder: the rest
// there is what the kit writes and what decides about the checks.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { field, isRecord, parseJson, readJsonOrNull, sha256, strings } from '../contract/contract.api.ts';
import type { Finding as AnyFinding } from './types.ts';
import { astGrepOwner, oxOwner } from './v2/lint-owners.ts';
import { globTest } from './v2/source.ts';
import type { Finding } from './v2/types.ts';

const LOCK = 'kit.lock', SEE = 'packages/gates/laid.ts', PIN = 'node .agents/siso-kit.ts laid . --generator <folder of the generator>';
/** Families of rules about how code is written. A family missing here, and every one added later, holds for laid files too: security, secrets,
 *  LIVE hosts, personal data, files too large for git, migrations, workflows and the kit's own files. */
const MAY_LEAVE: ReadonlySet<string> = new Set(['ast-grep', 'async', 'dead', 'doc-links', 'docs', 'errors', 'exemptions', 'flaky', 'imports',
  'layers', 'layout', 'lint', 'money', 'react', 'reality', 'role-check', 'roles', 'suppress', 'tests', 'types']);
/** Rules of ast-grep and oxlint about security that no gate reports under a name of its own. */
const SECURITY = /redos|eval|new-func|script-url|danger|target-blank|iframe/;
const familyOf = (rule: string): string => rule.split('/')[0] ?? '';
/** May this rule leave a laid file out? ast-grep and oxlint report some rules a gate has too: then the gate's name decides as well. */
export const mayLeave = (rule: string): boolean => {
  const code = rule.slice(familyOf(rule).length + 1), twin = astGrepOwner(code) ?? oxOwner(code) ?? rule;
  return MAY_LEAVE.has(familyOf(rule)) && MAY_LEAVE.has(familyOf(twin)) && !SECURITY.test(rule);
};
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
  const whole = typeof version === 'string' && typeof files === 'number' && Number.isSafeInteger(files)
    && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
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
  sha256: sha256(JSON.stringify([list.version, [...list.entries.keys()].toSorted().map((path) => [path, list.entries.get(path)])])) });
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
/** Is the file itself there, reached through no link (`root` is the repo's real path), with the listed bytes? */
const asLaid = (root: string, file: string, hash: string): boolean => {
  const path = join(root, file);
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && realpathSync(path) === path && sha256(readFileSync(path)).startsWith(hash);
};

export function readLaid(repo: string): Laid {
  const pin = field(field(readJsonOrNull(join(repo, LOCK)), 'params'), 'laid');
  const nothing = (line: string): Laid => ({ given: () => false, problems: [], split: (all) => ({ own: all, out: [] }), line: () => line });
  if (!validLaidPin(pin)) { // a malformed pin is kit/lock-invalid
    const g = generators().find((x) => existsSync(join(repo, x.list)));
    if (g === undefined || pin !== undefined) return nothing('');
    return nothing(`not ours: nothing left out. ${g.by} made this repo, but ${LOCK} does not pin ${g.list}: ${PIN}`);
  }
  const g = generators().find((x) => x.list === pin.list);
  if (g === undefined) return nothing('');
  const list = readList(repo, g), now = typeof list === 'string' ? list : pinOf(g, list), problems: Finding[] = [];
  if (typeof now === 'string' || now.sha256 !== pin.sha256) {
    const what = typeof now === 'string' ? now
      : `${g.list} is not the list ${LOCK} pins: ${pin.version} with ${pin.files} files, now ${now.version} with ${now.files}`;
    problems.push({ gate: 'laid', rule: 'laid/not-the-pinned-list', file: g.list, line: 1, see: SEE, severity: 'error', kind: 'safety',
      message: `${what}. Only ${g.by} itself may change what is on it.`, fix: `restore it from git. If an update by ${g.by} wrote it, prove that: ${PIN}.` });
  }
  const entries = typeof list === 'string' ? [] : [...list.entries];
  const root = realpathSync(repo), files = new Set(entries.filter(([p, hash]) => asLaid(root, p, hash)).map(([p]) => p));
  const changed = entries.filter(([p]) => !files.has(p) && existsSync(join(repo, p))).length;
  const entry = g.entries.map(globTest), given = (file: string): boolean => files.has(file) || entry.some((t) => t(file));
  return {
    given, problems,
    split: (all) => {
      const out = new Set(all.filter((f) => (PLACE.has(f.rule) ? given(f.file) : files.has(f.file) && mayLeave(f.rule))));
      return { own: all.filter((f) => !out.has(f)), out: [...out] };
    },
    line: (out) => {
      if (problems.length) return `not ours: ${out.length} finding(s) set aside on a list nobody has proven, so this run is red`;
      return `not ours: ${out.length} finding(s) left out, on what ${g.by} ${pin.version} laid here and nobody changed: ${files.size} files`
        + (changed ? `; ${changed} more were changed here and are checked like your own` : '');
    },
  };
}

/** The id git gives a folder with this content, whether or not it is in git: a generator is handed out as an archive too. */
function treeOf(folder: string): string {
  const own = mkdtempSync(join(tmpdir(), 'siso-tree-')); // git's index for this one question; nothing in the folder is touched
  const git = (input: string, ...args: string[]): string => execFileSync('git', args,
    { cwd: folder, input, encoding: 'utf8', env: { ...process.env, GIT_DIR: own, GIT_WORK_TREE: folder }, maxBuffer: 64 * 1024 * 1024 }).trim();
  try {
    git('', 'init', '-q');
    const all = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => !f.isDirectory())
      .map((f) => ({ link: f.isSymbolicLink(), path: relative(folder, join(f.parentPath, f.name)).split(sep).join('/') }))
      .filter((f) => !f.path.startsWith('.git/'));
    const files = all.filter((f) => !f.link).map((f) => f.path), ids = git(`${files.join('\n')}\n`, 'hash-object', '--no-filters', '--stdin-paths').split('\n');
    const rows = [...files.map((f, i) => `${lstatSync(join(folder, f)).mode & 0o100 ? '100755' : '100644'} ${ids[i] ?? ''}\t${f}`),
      ...all.filter((f) => f.link).map((f) => `120000 ${git(readlinkSync(join(folder, f.path)), 'hash-object', '--stdin')}\t${f.path}`)];
    git(`${rows.join('\n')}\n`, 'update-index', '--add', '--index-info');
    return git('', 'write-tree', '--missing-ok');
  } finally { rmSync(own, { recursive: true, force: true }); }
}
/** The version a generator's folder really is. In a clean checkout git knows it, whatever ignored files lie about. */
function versionIn(folder: string): string {
  const git = (...args: string[]): string | null => {
    const r = spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  return (git('status', '--porcelain', '--', '.') === '' ? git('rev-parse', '-q', '--verify', 'HEAD:./') : null) ?? treeOf(folder);
}

/** Lay the same version again with the generator itself, and pin the repo's list only if every entry on it comes out the same. */
export function provenLaid(repo: string, generator: string): LaidPin | string {
  const g = generators().find((x) => existsSync(join(repo, x.list)));
  if (g === undefined) return `no list of a known generator here (${generators().map((x) => x.list).join(', ')})`;
  const mine = readList(repo, g), make = join(generator, g.make);
  if (typeof mine === 'string') return mine;
  if (!existsSync(make)) return `${make} is not there: --generator is the folder of ${g.by} that holds ${g.make}`;
  // What the folder holds decides, not what it calls itself: one with a file edited by hand is another version.
  const is = versionIn(generator);
  if (!/^[0-9a-f]{12,40}$/.test(mine.version) || !is.startsWith(mine.version)) {
    return `this repo is on ${g.by} ${mine.version} and ${generator} is ${is.slice(0, 16)}: get that version, or update the repo with this one first`;
  }
  const beside = mkdtempSync(join(tmpdir(), 'siso-laid-')), app = join(beside, 'app');
  try {
    const r = spawnSync(process.execPath, [make, app, ...g.args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    const fresh = r.status === 0 ? readList(app, g) : `${g.make} failed: ${r.stderr.trim().split('\n')[0] ?? ''}`;
    if (typeof fresh === 'string') return fresh;
    const wrong = [...mine.entries].filter(([path, hash]) => fresh.entries.get(path) !== hash).map(([path]) => path);
    if (wrong.length) {
      const names = wrong.slice(0, 5).join(', ') + (wrong.length > 5 ? ` and ${wrong.length - 5} more` : '');
      return `${g.by} ${mine.version} does not lay ${names} like that: restore ${g.list}`;
    }
    return pinOf(g, mine);
  } finally { rmSync(beside, { recursive: true, force: true }); }
}
