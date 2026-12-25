// A new git repository without starting git: the files that `git init` writes, written from this process.
// What git asks the file system (does it tell upper from lower case, does it keep the exec bit) is asked here too, once for each disk.
// The user's own git settings and templates are never read, so a repository made here is the same on every machine.
// fast-git-template.test.ts holds it to the real `git init`, byte for byte. What cannot be made exactly as git makes it throws.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FastInitOptions {
  /** The branch that HEAD names. */
  readonly branch?: string;
  /** The repository is `dir` itself, with no work tree, as `git init --bare` makes it. */
  readonly bare?: boolean;
  /** Settings to write into the new config, such as user.name: each one saves a `git config` process. */
  readonly config?: Readonly<Record<string, string>>;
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
