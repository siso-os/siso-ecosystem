// A new git repository without starting git: the files that `git init` writes, written from this process.
// What git asks the file system (does it tell upper from lower case, does it keep the exec bit) is asked here too, once for each disk.
// The user's own git settings and templates are never read, so a repository made here is the same on every machine.
// fast-git-template.test.ts holds it to the real `git init`, byte for byte. What cannot be made exactly as git makes it throws.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface FastInitOptions {
  /** The branch that HEAD names. */
  readonly branch?: string;
  /** The repository is `dir` itself, with no work tree, as `git init --bare` makes it. */
  readonly bare?: boolean;
  /** Settings to write into the new config, such as user.name: each one saves a `git config` process. */
  readonly config?: Readonly<Record<string, string>>;
}

export interface FastImportOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface FastCloneOptions {
  /** Branch to check out; defaults to the bare repo's HEAD branch (or 'main'). */
  readonly branch?: string;
  /** Extra fetch refspecs for [remote "origin"] (e.g. '+refs/pull/*:refs/remotes/origin/pull/*'). */
  readonly fetchRefspecs?: readonly string[];
  /** Additional local git config entries (same validation as fastInitGitRepo). */
  readonly config?: Readonly<Record<string, string>>;
  /** Populate working tree and index from HEAD when the branch has commits (default true). */
  readonly checkout?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

const DESCRIPTION = "Unnamed repository; edit this file 'description' to name the repository.\n";
const EXCLUDE = `# git ls-files --others --exclude-from=.git/info/exclude
# Lines that start with '#' are comments.
# For a project mostly in C, the following would be a good set of
# exclude patterns (uncomment them if you want to use them):
# *.[oa]
# *~
`;
const FOLDERS = ['hooks', 'info', 'objects/info', 'objects/pack', 'refs/heads', 'refs/tags'] as const;
/** Written by this module from what the disk answers; a caller that sets one would describe another repository than the one that is made. */
const OWN = new Set(['core', 'extensions']);

const BRANCH = /^(?!.*(?:\.\.|\/\/|\.lock(?:\/|$)|\/\.|\.(?:\/|$)|\/$))[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SETTING = /^([a-z][a-z0-9-]*)\.([A-Za-z][A-Za-z0-9-]*)$/;
/** What git would write between the lines as it is: no quotes, escapes, comments or outer spaces. */
const PLAIN = /^(?!\s)[^"\\;#\p{Cc}]*(?<!\s)$/u;

/** The lines of [core] that git takes from the disk itself. */
const probed = new Map<number, string>();
function diskLines(dir: string): string {
  const disk = statSync(dir).dev, known = probed.get(disk);
  if (known !== undefined) return known;
  const at = mkdtempSync(join(dir, '.git-disk-'));
  try {
    const file = join(at, 'probe');
    writeFileSync(file, '');
    chmodSync(file, 0o744);
    if ((statSync(file).mode & 0o777) !== 0o744) throw new Error(`${dir}: this disk does not keep the exec bit; use git init`);
    const lines = existsSync(join(at, 'PrObE')) ? ['ignorecase = true'] : [];
    if (process.platform === 'darwin') {
      writeFileSync(join(at, '\u00e4'), '');
      lines.push(`precomposeunicode = ${String(existsSync(join(at, 'a\u0308')))}`);
    }
    const text = lines.map((l) => `\t${l}\n`).join('');
    probed.set(disk, text);
    return text;
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

/** The sections of `config` after [core], in the order they are given. */
function sections(config: Readonly<Record<string, string>>): string {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(config)) {
    const [, section, key] = SETTING.exec(name) ?? [];
    if (section === undefined || key === undefined || OWN.has(section)) throw new Error(`not a setting for a new repository: ${name}`);
    if (!PLAIN.test(value)) throw new Error(`${name}: a value that git would have to quote; use git config`);
    out.set(section, `${out.get(section) ?? `[${section}]\n`}\t${key} = ${value}\n`);
  }
  return [...out.values()].join('');
}

/** Makes an empty git repository in `dir` (made too when it is not there), as `git init` would. Throws where there is one already. */
export function fastInitGitRepo(dir: string, { branch = 'main', bare = false, config = {} }: FastInitOptions = {}): void {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error(`fastInitGitRepo is not measured on ${process.platform}; use git init`);
  if (!BRANCH.test(branch)) throw new Error(`not a branch name: ${branch}`);
  const own = sections(config), git = bare ? dir : join(dir, '.git');
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, '.git')) || existsSync(join(git, 'HEAD'))) throw new Error(`${dir} is a git repository already`);
  const disk = diskLines(dir);
  for (const folder of FOLDERS) mkdirSync(join(git, folder), { recursive: true });
  writeFileSync(join(git, 'description'), DESCRIPTION);
  writeFileSync(join(git, 'info', 'exclude'), EXCLUDE);
  writeFileSync(join(git, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = ${String(bare)}\n${bare ? '' : '\tlogallrefupdates = true\n'}${disk}${own}`);
  writeFileSync(join(git, 'HEAD'), `ref: refs/heads/${branch}\n`); // last: without it git sees no repository here
}

const MARK_LINE = /^:(\d+)\s+([0-9a-f]{40,64})$/;
const HEAD_REF = /^ref:\s+refs\/heads\/([^\r\n]+)\r?\n?$/;
const GLOB_REFSPEC = /^\+?([^:*\s]+)\/\*:([^:*\s]+)\/\*$/;

/** Run one `git fast-import --quiet --export-marks` and parse its mark->SHA map directly in Node. */
export function fastImportRefs(repoDir: string, stream: string, opts: FastImportOptions = {}): Map<number, string> {
  const scratch = mkdtempSync(join(tmpdir(), 'fast-git-marks-'));
  const marksPath = join(scratch, 'marks.txt');
  try {
    const r = spawnSync('git', ['fast-import', '--quiet', `--export-marks=${marksPath}`], {
      cwd: repoDir,
      input: stream,
      encoding: 'utf8',
      env: opts.env,
      timeout: opts.timeoutMs ?? 30_000,
    });
    if (r.status !== 0) {
      const detail = (r.stderr || r.error?.message || `exit ${String(r.status)}`).trim();
      throw new Error(`git fast-import failed in ${repoDir}: ${detail}`);
    }
    const marks = new Map<number, string>();
    const raw = existsSync(marksPath) ? readFileSync(marksPath, 'utf8') : '';
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const m = MARK_LINE.exec(trimmed);
      if (m === null) throw new Error(`malformed fast-import mark line: ${trimmed}`);
      marks.set(Number(m[1]), m[2] ?? '');
    }
    return marks;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Recursively copy git objects without ever creating or copying objects/info/alternates. */
function copyObjectsDir(src: string, dst: string, rel = ''): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const nextRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (nextRel === 'info/alternates') continue;
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyObjectsDir(from, to, nextRel);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

function collectLooseRefs(root: string, prefix: string, out: Map<string, string>): void {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = join(root, entry.name);
    const ref = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) collectLooseRefs(abs, ref, out);
    else if (entry.isFile()) {
      const val = readFileSync(abs, 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/.test(val)) out.set(ref, val);
    }
  }
}

function readBareRefs(bareDir: string): Map<string, string> {
  const refs = new Map<string, string>();
  const packed = join(bareDir, 'packed-refs');
  if (existsSync(packed)) {
    for (const line of readFileSync(packed, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
      const [sha = '', ref = ''] = trimmed.split(/\s+/);
      if (/^[0-9a-f]{40,64}$/.test(sha) && ref.startsWith('refs/')) refs.set(ref, sha);
    }
  }
  collectLooseRefs(join(bareDir, 'refs'), 'refs', refs);
  return refs;
}

function writeRefFile(gitDir: string, ref: string, value: string): void {
  const file = join(gitDir, ...ref.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${value}\n`);
}

/** Clone a local bare repo into `workDir` directly in Node by copying `objects/` (never `objects/info/alternates`). */
export function fastCloneLocal(bareDir: string, workDir: string, opts: FastCloneOptions = {}): void {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error(`fastCloneLocal is not measured on ${process.platform}; use git clone`);
  }
  const bareAbs = resolve(bareDir);
  if (/[\r\n]/.test(bareAbs)) throw new Error(`invalid bare repository path: ${bareDir}`);
  const bareHead = join(bareAbs, 'HEAD');
  const bareObjects = join(bareAbs, 'objects');
  if (!existsSync(bareHead) || !existsSync(bareObjects)) throw new Error(`${bareDir} is not a bare git repository`);
  const headMatch = HEAD_REF.exec(readFileSync(bareHead, 'utf8'));
  const branch = opts.branch ?? headMatch?.[1] ?? 'main';
  if (!BRANCH.test(branch)) throw new Error(`not a branch name: ${branch}`);
  const own = sections(opts.config ?? {});
  const extraSpecs = opts.fetchRefspecs ?? [];
  for (const spec of extraSpecs) {
    if (!PLAIN.test(spec)) throw new Error(`invalid fetch refspec: ${spec}`);
  }

  mkdirSync(workDir, { recursive: true });
  const gitDir = join(workDir, '.git');
  if (existsSync(gitDir) || existsSync(join(workDir, 'HEAD'))) throw new Error(`${workDir} is a git repository already`);

  const disk = diskLines(workDir);
  for (const folder of FOLDERS) mkdirSync(join(gitDir, folder), { recursive: true });
  mkdirSync(join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true });
  copyObjectsDir(bareObjects, join(gitDir, 'objects'));

  const refs = readBareRefs(bareAbs);
  const headSha = refs.get(`refs/heads/${branch}`);
  for (const [ref, sha] of refs) {
    if (ref.startsWith('refs/heads/')) writeRefFile(gitDir, `refs/remotes/origin/${ref.slice('refs/heads/'.length)}`, sha);
    else if (ref.startsWith('refs/tags/')) writeRefFile(gitDir, ref, sha);
  }
  if (headSha !== undefined) {
    writeRefFile(gitDir, `refs/heads/${branch}`, headSha);
    writeRefFile(gitDir, 'refs/remotes/origin/HEAD', `ref: refs/remotes/origin/${branch}`);
  }
  for (const spec of extraSpecs) {
    const m = GLOB_REFSPEC.exec(spec);
    if (m === null) continue;
    const srcPrefix = `${m[1] ?? ''}/`;
    const dstPrefix = `${m[2] ?? ''}/`;
    for (const [ref, sha] of refs) {
      if (ref.startsWith(srcPrefix)) writeRefFile(gitDir, `${dstPrefix}${ref.slice(srcPrefix.length)}`, sha);
    }
  }

  const fetchLines = ['+refs/heads/*:refs/remotes/origin/*', ...extraSpecs].map((s) => `\tfetch = ${s}\n`).join('');
  writeFileSync(join(gitDir, 'description'), DESCRIPTION);
  writeFileSync(join(gitDir, 'info', 'exclude'), EXCLUDE);
  writeFileSync(
    join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${disk}`
      + `[remote "origin"]\n\turl = ${bareAbs}\n${fetchLines}`
      + `[branch "${branch}"]\n\tremote = origin\n\tmerge = refs/heads/${branch}\n${own}`,
  );
  writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);

  if (opts.checkout !== false && headSha !== undefined) {
    const r = spawnSync('git', ['checkout', '-q', '--force', 'HEAD'], {
      cwd: workDir,
      encoding: 'utf8',
      env: opts.env,
      timeout: opts.timeoutMs ?? 30_000,
    });
    if (r.status !== 0) {
      const detail = (r.stderr || r.error?.message || `exit ${String(r.status)}`).trim();
      throw new Error(`git checkout failed after fastCloneLocal in ${workDir}: ${detail}`);
    }
  }
}
