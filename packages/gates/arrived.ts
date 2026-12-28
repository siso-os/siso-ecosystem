// Code that arrived from a published release and is kept here as source to be changed (laid.ts is its sibling: files a
// generator laid). The folder is named by the release's own list (blocks/RELEASE.json: the SHA-256 of every file as
// released), and that list counts only when generators.json here holds its SHA-256, so nobody can edit it to fit.
//   equal to the release   not judged again. Secrets, personal data, LIVE hosts and the kit's own rules stay on.
//   changed                judged by what the change adds: a finding the released file already has, on a statement that
//                          reads the same, is not counted. Secrets, personal data and LIVE hosts are never forgiven.
//   not on the list        this repo's own code, judged like the rest.
// The released text of a changed file is read from git history, or from <folder>/.base/<sha256>.txt; its hash proves it
// either way. Without it the file is judged like this repo's own.
import { spawnSync } from 'node:child_process';
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import type * as TS from 'typescript';
import { field, isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { mayLeave } from './laid.ts';
import type { Finding as AnyFinding } from './types.ts';
import type { Finding } from './v2/types.ts';

const SEE = 'packages/gates/arrived.ts', KEEP = 'node .agents/siso-kit.ts arrived . [--from <the unpacked release>]';
/** Families that are about how released code is written, on top of those laid.ts leaves out: it was judged where it was made. */
const JUDGED_THERE: ReadonlySet<string> = new Set(['security', 'migrations', 'determinism', 'gold', 'typecheck', 'ast-grep', 'lint', 'react']);
const judgedThere = (rule: string): boolean => mayLeave(rule) || JUDGED_THERE.has(rule.split('/')[0] ?? '');
const SAFETY = /^security\/|^(?:ast-grep|lint)\/.*(?:sql|injection|eval|new-func|redos|random|hash|http|danger)/;
const aboutSafety = (rule: string): boolean => SAFETY.test(rule);

export interface Vetted { readonly file: string; readonly sha256: string; readonly line: number; readonly rule: string }
export interface Release {
  readonly tag: string; readonly sha256: string; readonly tsconfig: Readonly<Record<string, unknown>>; readonly vetted: readonly Vetted[];
}
export interface Releases { readonly by: string; readonly list: string; readonly releases: readonly Release[] }

export function publishedReleases(): readonly Releases[] {
  const rows = field(parseJson(readFileSync(new URL('generators.json', import.meta.url), 'utf8')), 'released');
  return (Array.isArray(rows) ? rows : []).map((row): Releases => {
    const by = field(row, 'by'), list = field(row, 'list'), releases = field(row, 'releases');
    const short = (what: string): Error => new Error(`packages/gates/generators.json: ${what}`);
    if (typeof by !== 'string' || typeof list !== 'string' || !Array.isArray(releases)) throw short('a released row needs by, list and releases');
    return { by, list, releases: releases.map((r): Release => {
      const tag = field(r, 'tag'), hash = field(r, 'sha256'), tsconfig = field(r, 'tsconfig'), vetted = field(r, 'vetted');
      if (typeof tag !== 'string' || typeof hash !== 'string' || !isRecord(tsconfig)) throw short(`a release of ${by} needs tag, sha256 and tsconfig`);
      return { tag, sha256: hash, tsconfig, vetted: (Array.isArray(vetted) ? vetted : []).map((v): Vetted => ({
        file: String(field(v, 'file')), sha256: String(field(v, 'sha256')), line: Number(field(v, 'line')), rule: String(field(v, 'rule')),
      })) };
    }) };
  });
}

export type Status = 'released' | 'edited' | 'own';
export interface Arrived {
  /** The folder with its slash ("blocks/"), or '' when no release list is here. */
  readonly folder: string;
  readonly release: Release | null;
  readonly problems: readonly Finding[];
  readonly statusOf: (file: string) => Status;
  /** Is this file the release's own, byte for byte? */
  readonly given: (file: string) => boolean;
  readonly edited: readonly string[];
  /** Listed files that were here once and are gone. */
  readonly removed: readonly string[];
  /** Lays the release as published (the files this repo holds or held) into a scratch repo; null when nothing changed. */
  readonly lay: () => { readonly dir: string; readonly done: () => void } | null;
  /** Splits findings into this repo's own and those left out. `base` is what the same checks say about `lay()`'s repo. */
  readonly split: <T extends AnyFinding>(findings: readonly T[], base?: { readonly dir: string; readonly findings: readonly AnyFinding[] }) =>
  { readonly own: readonly T[]; readonly out: readonly T[] };
  /** Writes the released text of every changed file into <folder>/.base, so it survives a merge or a shallow clone. */
  readonly keep: (from?: string) => { readonly kept: readonly string[]; readonly lost: readonly string[] };
  readonly line: (out: readonly AnyFinding[]) => string;
}

const nothing = (problems: readonly Finding[] = []): Arrived => ({
  folder: '', release: null, problems, statusOf: () => 'own', given: () => false, edited: [], removed: [], lay: () => null,
  split: (all) => ({ own: all, out: [] }), keep: () => ({ kept: [], lost: [] }), line: () => '',
});
const problem = (rule: string, file: string, message: string, fix: string): Finding =>
  ({ gate: 'arrived', rule, file, line: 1, message, fix, see: SEE, severity: 'error', kind: 'safety' });

/** The bytes of a file that is really there, reached through no link. */
function bytes(root: string, file: string): Buffer | null {
  const path = join(root, file);
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && realpathSync(path) === path ? readFileSync(path) : null;
}

function git(repo: string, args: readonly string[]): Buffer | null {
  const r = spawnSync('git', ['-C', repo, ...args], { maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}
/** Every blob git has ever held at each path under the folder. */
function history(repo: string, folder: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (path: string, blob: string): void => { if (!/^0+$/.test(blob)) (out.get(path) ?? out.set(path, new Set()).get(path))?.add(blob); };
  const log = git(repo, ['log', '--all', '-m', '--no-renames', '--raw', '--no-abbrev', '--relative', '--format=', '-z', '--', folder])?.toString('utf8') ?? '';
  const parts = log.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const blob = (parts[i] ?? '').trim().split(' ')[3], path = parts[i + 1];
    if (blob !== undefined && path !== undefined) add(path, blob);
  }
  for (const row of (git(repo, ['ls-files', '-s', '-z', '--', folder])?.toString('utf8') ?? '').split('\0')) {
    const m = /^\d+ ([0-9a-f]+) \d\t([\s\S]+)$/.exec(row);
    if (m?.[1] !== undefined && m[2] !== undefined) add(m[2], m[1]);
  }
  return out;
}

let parser: typeof TS | null = null;
/** For each line of a source file, the whole statement or member it belongs to, with the names around it: a finding is the
 *  same one only while that reads the same. A safety finding asks for more, the whole function around it, so a changed
 *  parameter or an earlier line that feeds it counts too. Other files: the line itself. */
function statements(toolRoot: string, file: string, text: string): (line: number, wide: boolean) => string {
  const lines = text.split('\n'), only = (line: number): string => (lines[line - 1] ?? '').trim();
  if (!/\.[cm]?[jt]sx?$/.test(file)) return only;
  parser ??= createRequire(join(toolRoot, 'package.json'))('typescript') as typeof TS;
  const ts = parser, src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const spans: { readonly from: number; readonly to: number; readonly names: string; readonly fn: boolean }[] = [];
  const walk = (node: TS.Node, names: string): void => {
    const fn = ts.isFunctionLike(node);
    const unit = fn || (ts.isStatement(node) && !ts.isBlock(node)) || ts.isClassElement(node) || ts.isTypeElement(node);
    if (unit) {
      const at = (pos: number): number => src.getLineAndCharacterOfPosition(pos).line + 1;
      spans.push({ from: at(node.getStart(src)), to: at(node.getEnd()), names, fn });
    }
    const name = (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node) || ts.isVariableDeclaration(node))
      && node.name !== undefined ? `${names}${node.name.getText(src)}.` : names;
    ts.forEachChild(node, (child) => walk(child, name));
  };
  walk(src, '');
  return (line, wide) => {
    const around = spans.filter((s) => s.from <= line && line <= s.to).toSorted((a, b) => a.to - a.from - (b.to - b.from));
    const best = (wide ? around.find((s) => s.fn) : undefined) ?? around.find((s) => !s.fn) ?? around[0];
    if (best === undefined) return only(line);
    return `${best.names}\n${lines.slice(best.from - 1, best.to).map((l) => l.trim()).join('\n')}`;
  };
}

export function readArrived(repo: string, opts: { readonly releases?: readonly Releases[]; readonly toolRoot: string }): Arrived {
  const known = (opts.releases ?? publishedReleases()).find((r) => existsSync(join(repo, r.list)));
  if (known === undefined || !existsSync(repo)) return nothing();
  const root = realpathSync(repo), folder = `${posix.dirname(known.list)}/`;
  const listText = bytes(root, known.list), release = listText === null ? undefined : known.releases.find((r) => r.sha256 === sha256(listText));
  if (listText === null || release === undefined) {
    return nothing([problem('arrived/unknown-release', known.list,
      `${known.list} is not the list of any release of ${known.by} that Bedrock knows, so everything in ${folder} is judged like this repo's own.`,
      `restore it from git. It is written by ${known.by}'s own tool only; a new release needs its row in packages/gates/generators.json.`)]);
  }
  const files = field(parseJson(listText.toString('utf8')), 'files');
  const listed = new Map<string, string>(Object.entries(isRecord(files) ? files : {}).map(([p, h]) => [`${folder}${p}`, String(h)]));
  listed.set(known.list, release.sha256);
  /** Read once: what each file asked about is now. */
  const seen = new Map<string, Status>();
  const statusOf = (file: string): Status => {
    const had = seen.get(file);
    if (had !== undefined) return had;
    const want = listed.get(file), now = want === undefined && !file.startsWith(`${folder}.base/`) ? null : bytes(root, file);
    const hash = now === null ? '' : sha256(now);
    const is: Status = file.startsWith(`${folder}.base/`) ? (file === `${folder}.base/${hash}.txt` && [...listed.values()].includes(hash) ? 'released' : 'own')
      : want === undefined || now === null ? 'own' : hash === want ? 'released' : 'edited';
    seen.set(file, is);
    return is;
  };
  // Only the folders of the release this repo took are looked at: the list names every block, a repo holds some.
  const tops = new Set([...listed.keys()].map((f) => f.slice(folder.length).split('/')[0] ?? '')
    .filter((top) => lstatSync(join(root, folder, top), { throwIfNoEntry: false }) !== undefined));
  const mine = [...listed.keys()].filter((f) => tops.has(f.slice(folder.length).split('/')[0] ?? ''));
  const edited = mine.filter((f) => statusOf(f) === 'edited');
  let past: Map<string, Set<string>> | null = null;
  const gone = mine.filter((f) => !existsSync(join(root, f)));
  const removed = gone.length ? gone.filter((f) => (past ??= history(root, folder)).has(f)) : [];
  const texts = new Map<string, Buffer | null>();
  const released = (file: string, from?: string): Buffer | null => {
    const want = listed.get(file) ?? '', right = (b: Buffer | null): Buffer | null => (b !== null && sha256(b) === want ? b : null);
    const had = texts.get(file);
    if (had !== undefined && (had !== null || from === undefined)) return had;
    let found = right(bytes(root, file)) ?? right(bytes(root, `${folder}.base/${want}.txt`));
    if (found === null && from !== undefined) found = right(bytes(realpathSync(from), file.slice(folder.length)));
    for (const blob of found === null ? (past ??= history(root, folder)).get(file) ?? [] : []) {
      found = right(git(root, ['cat-file', 'blob', blob]));
      if (found !== null) break;
    }
    texts.set(file, found);
    return found;
  };
  const lost = [...edited, ...removed].filter((f) => released(f) === null);
  const problems = lost.map((f) => problem('arrived/no-base', f,
    `${f} was changed, and its text as released in ${release.tag} is nowhere here, so the whole file is judged like this repo's own.`,
    `fetch the full git history (git fetch --unshallow), or ask for the released text to be kept: ${KEEP}.`));
  const judged = new Set(edited.filter((f) => !lost.includes(f)));
  const bases = `${folder}.base/`;
  for (const name of lstatSync(join(root, bases), { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(join(root, bases)) : []) {
    if (statusOf(`${bases}${name}`) !== 'released') problems.push(problem('arrived/stray-base', `${bases}${name}`,
      `${bases} holds released texts only, each named by its own hash, and this is none.`, 'remove it; checks do not read a dot folder.'));
  }
  const changed = edited.length > 0 || removed.length > 0;

  const lay = (): { dir: string; done: () => void } | null => {
    if (!changed) return null;
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-arrived-')));
    const put = (file: string, body: Buffer): void => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), body);
    };
    // The same repo around it, so both sides are asked the same question; only the folder is as published.
    for (const f of (git(root, ['ls-files', '-z', '-co', '--exclude-standard'])?.toString('utf8') ?? '').split('\0')) {
      const at = f === '' || f.startsWith(folder) ? undefined : lstatSync(join(root, f), { throwIfNoEntry: false });
      if (at === undefined || !(at.isFile() || at.isSymbolicLink())) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      if (at.isSymbolicLink()) symlinkSync(readlinkSync(join(root, f)), join(dir, f));
      else copyFileSync(join(root, f), join(dir, f), constants.COPYFILE_FICLONE);
    }
    for (const f of mine) {
      const body = released(f);
      if (body !== null) put(f, body);
    }
    if (existsSync(join(root, 'node_modules'))) symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A']]) git(dir, args);
    return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
  };

  const read = new Map<string, ReturnType<typeof statements>>();
  const keyOf = (base: string, f: AnyFinding): string => {
    const path = join(base, f.file);
    let at = read.get(path);
    if (at === undefined) {
      at = statements(opts.toolRoot, f.file, bytes(base, f.file)?.toString('utf8') ?? '');
      read.set(path, at);
    }
    return `${f.file}\0${f.rule}\0${at(f.line, aboutSafety(f.rule))}`;
  };
  const vetted = (f: AnyFinding, line: number): Vetted | undefined =>
    release.vetted.find((v) => `${folder}${v.file}` === f.file && v.rule === f.rule && v.line === line && listed.get(f.file) === v.sha256);

  const split: Arrived['split'] = (all, base) => {
    // One report of a finding per place on each side, however many engines said it.
    const once = (xs: readonly AnyFinding[]): AnyFinding[] => [...new Map(xs.map((f) => [`${f.file}\0${f.line}\0${f.rule}`, f])).values()];
    const had = new Map<string, number>();
    for (const f of once(base?.findings.filter((old) => judged.has(old.file)) ?? [])) {
      if (base === undefined || (!judgedThere(f.rule) && vetted(f, f.line) === undefined)) continue;
      const k = keyOf(base.dir, f);
      had.set(k, (had.get(k) ?? 0) + 1);
    }
    const out = new Set<AnyFinding>(), places = new Map<string, boolean>();
    for (const f of all) {
      if (!f.file.startsWith(folder)) continue;
      const is = statusOf(f.file);
      if (is === 'released') {
        if (judgedThere(f.rule) || vetted(f, f.line) !== undefined) out.add(f);
      } else if (judged.has(f.file)) {
        const place = `${f.file}\0${f.line}\0${f.rule}`;
        let old = places.get(place);
        if (old === undefined) {
          const k = keyOf(root, f), n = had.get(k) ?? 0;
          old = n > 0;
          if (old) had.set(k, n - 1);
          places.set(place, old);
        }
        if (old) out.add(f);
      }
    }
    return { own: all.filter((f) => !out.has(f)), out: all.filter((f) => out.has(f)) };
  };

  return {
    folder, release, problems, statusOf, edited, removed, lay, split,
    given: (file) => file.startsWith(folder) && statusOf(file) === 'released',
    keep: (from) => {
      const kept: string[] = [], missing: string[] = [];
      for (const f of [...edited, ...removed]) {
        const body = released(f, from);
        if (body === null) { missing.push(f); continue; }
        mkdirSync(join(root, folder, '.base'), { recursive: true });
        writeFileSync(join(root, folder, '.base', `${sha256(body)}.txt`), body);
        kept.push(f);
      }
      return { kept, lost: missing };
    },
    line: (out) => `arrived: ${folder} is ${known.by} ${release.tag}; ${edited.length} file(s) changed, ${removed.length} removed;`
      + ` ${out.length} finding(s) the release already had are not counted`,
  };
}
