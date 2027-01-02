// Each .sh entry selects its guards independently of the untrusted payload. The four Bash checks share one shell parse.
// Exit 0 allows, exit 2 blocks with each guard's diagnostic in settings order. A parse failure or crash blocks in a wall
// (live-and-secret-guard, tamper-guard) and passes with a ledger row in generated-file-guard and worktree-guard.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CARRIERS, normalize, scriptOf, type Cmd, type Lang, type Normalized } from './shell-normalize.ts';

const BASH = ['live-and-secret-guard', 'generated-file-guard', 'worktree-guard', 'tamper-guard'] as const;
export const GUARDS = [...BASH, 'bash-guard', 'stop-verify'] as const;
export type Guard = (typeof GUARDS)[number];
const isGuard = (s: string): s is Guard => GUARDS.some((g) => g === s);

type Rule = Exclude<Guard, 'bash-guard'>;
const expand = (guard: Guard): readonly Rule[] => guard === 'bash-guard' ? BASH : [guard];
const read = ['live-and-secret-guard'] as const;
const write = ['generated-file-guard'] as const;
/** Shell entries wired in .claude/settings.json, checked by locks and the hook tests. */
export const PLANE: Readonly<Record<string, readonly Guard[]>> = {
  Bash: ['bash-guard'], Read: read, Grep: read, Glob: read, Write: write, Edit: write, MultiEdit: write, NotebookEdit: write,
};

export interface Verdict { readonly guard: Guard; readonly what: string; readonly fix: string; readonly see: string; readonly detail: string }
export interface Payload {
  readonly event: string;
  readonly tool: string;
  readonly command: string | null;
  readonly paths: readonly string[];
  readonly filter?: { readonly glob: string; readonly path: string };
  readonly cwd: string;
  readonly stopHookActive: boolean;
  /** The chat that asks. Every program its shell starts carries this id as CLAUDE_CODE_SESSION_ID. */
  readonly session?: string;
}
type Env = Readonly<Record<string, string | undefined>>;
export interface Context {
  readonly root: string;
  readonly cwd: string;
  readonly home: string;
  readonly liveHosts: readonly string[];
  /** ~/.ssh/config Host aliases whose HostName is a LIVE host. */
  readonly liveAliases: readonly string[];
  readonly trunks: readonly string[];
  readonly configError: string | null;
  readonly env: Env;
  /** process.platform, injectable so a test can stand in for macOS (no bwrap exists there). */
  readonly platform: string;
  readonly session?: string;
  /** What a program prints, injectable so a test on Linux can stand in for the ps and lsof of macOS. */
  readonly look?: (program: string, args: readonly string[]) => string;
}

// ---- small helpers ---------------------------------------------------------------------------------------------------
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const uniq = (xs: readonly string[]): string[] => [...new Set(xs)];
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const show = (c: Cmd): string => {
  const s = c.argv.join(' ');
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
};
const verdict = (guard: Guard, what: string, fix: string, see: string, detail = ''): Verdict => ({ guard, what, fix, see, detail });
const format = (v: Verdict): string => `BLOCKED (${v.guard}): ${v.what}\nFix: ${v.fix}\nSee: ${v.see}\n${v.detail ? `${v.detail}\n` : ''}`;

/** Parsed JSON, or null when the file is missing; a file that is not JSON is reported, not ignored. */
function readJson(path: string): { value: unknown; error: string | null } {
  if (!existsSync(path)) return { value: null, error: null };
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return { value, error: null };
  } catch (error) {
    if (error instanceof SyntaxError) return { value: null, error: `${path}: ${error.message}` };
    throw error;
  }
}

/** Options that take a value, so the positional arguments can be found. */
function positional(args: readonly string[], withValue: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  let ended = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (!ended && a === '--') { ended = true; continue; }
    if (!ended && a.startsWith('-') && a !== '-') { if (withValue.has(a)) k++; continue; }
    out.push(a);
  }
  return out;
}
const hasFlag = (args: readonly string[], long: readonly string[], short: string): boolean =>
  args.some((a) => long.includes(a) || long.some((l) => a.startsWith(`${l}=`)) || (short !== '' && new RegExp(`^-[a-zA-Z]*[${short}][a-zA-Z]*$`).test(a)));

// ---- input -----------------------------------------------------------------------------------------------------------
export function parsePayload(text: string): Payload {
  const v: unknown = JSON.parse(text);
  if (!isRecord(v)) throw new TypeError('hook input is not a JSON object');
  const input = isRecord(v['tool_input']) ? v['tool_input'] : {};
  const s = (x: unknown): string => (typeof x === 'string' ? x : '');
  const command = input['command'];
  const tool = s(v['tool_name']);
  const glob = tool === 'Glob' ? s(input['pattern']) : tool === 'Grep' ? s(input['glob']) : '';
  return {
    event: s(v['hook_event_name']),
    tool,
    command: typeof command === 'string' ? command : null,
    paths: [s(input['file_path']), s(input['notebook_path']), s(input['path'])].filter(Boolean),
    ...(glob === '' ? {} : { filter: { glob, path: s(input['path']) } }),
    cwd: s(v['cwd']),
    session: s(v['session_id']),
    stopHookActive: v['stop_hook_active'] === true,
  };
}

const MAX_DEPTH = 256;
function findRoot(start: string): string {
  let dir = start;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'gates.config.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) return start;
    dir = up;
  }
  return start;
}

function sshAliases(home: string, live: readonly string[]): string[] {
  const path = join(home, '.ssh', 'config');
  if (live.length === 0 || !existsSync(path)) return [];
  const liveNames = new Set(live.map((h) => h.replace(/:\d+$/, '')));
  const out: string[] = [];
  let names: string[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(host|hostname)\s*[=\s]\s*(.+?)\s*$/i.exec(line);
    if (!m) continue;
    if ((m[1] ?? '').toLowerCase() === 'host') names = (m[2] ?? '').split(/\s+/).filter((n) => n !== '' && !/[*?!]/.test(n)).map((n) => n.toLowerCase());
    else if (liveNames.has((m[2] ?? '').toLowerCase())) out.push(...names);
  }
  return uniq(out);
}

const DEFAULT_TRUNKS = ['main', 'master', 'trunk', 'develop', 'production', 'release'];
const split = (v: string | undefined): string[] => (v ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter((x) => x !== '');

export function loadContext(p: Payload, env: Env = process.env, platform: string = process.platform): Context {
  const cwd = resolve(p.cwd || process.cwd());
  const root = resolve(env['CLAUDE_PROJECT_DIR'] || findRoot(cwd));
  const cfg = readJson(join(root, 'gates.config.json'));
  const home = env['HOME'] || homedir();
  const liveHosts = uniq([...strs(isRecord(cfg.value) ? cfg.value['liveHosts'] : undefined), ...split(env['SISO_LIVE_HOSTS'])].map((h) => h.toLowerCase()));
  const trunks = uniq([...DEFAULT_TRUNKS, ...strs(isRecord(cfg.value) ? cfg.value['trunks'] : undefined), ...split(env['SISO_TRUNKS'])]);
  const session = p.session || env['CLAUDE_CODE_SESSION_ID'] || '';
  return { root, cwd, home, liveHosts, liveAliases: sshAliases(home, liveHosts), trunks, configError: cfg.error, env, platform, session };
}

/** The reader shell-normalize uses for `sh file`, `source file` and `./file.sh`: small regular files only. */
function scriptReader(ctx: Context): (file: string, cwd: string, viaShell: boolean) => string | null {
  return (file, cwd, viaShell) => {
    const abs = absPath(file, cwd, ctx);
    if (abs.startsWith('?') || !existsSync(abs)) return null;
    const st = statSync(abs);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    const text = readFileSync(abs, 'utf8');
    if (viaShell || /\.(sh|bash|zsh)$/.test(abs) || /^#!.*\b(sh|bash|zsh|dash|ksh)\b/.test(text)) return text;
    return null;
  };
}

// ---- paths -----------------------------------------------------------------------------------------------------------
function expandHome(p: string, home: string): string {
  if (p === '~' || p.startsWith('~/')) return home + p.slice(1);
  return p.replace(/^(?:\$HOME|\$\{HOME\})(?=\/|$)/, home);
}

/** Absolute path of `target` for a command whose logical cwd is `cwd`; '?/...' when the base cannot be known. */
function absPath(target: string, cwd: string, ctx: Context): string {
  const t = expandHome(target, ctx.home);
  if (isAbsolute(t)) return posix.normalize(t);
  if (cwd.startsWith('?')) return posix.normalize(`${cwd}/${t}`);
  const base = cwd.startsWith('~') ? expandHome(cwd, ctx.home) : resolve(ctx.cwd, cwd);
  return resolve(base, t);
}

/** Root-relative form, or the path itself when it is outside the repo or unknown. */
function repoRel(abs: string, ctx: Context): string {
  if (abs.startsWith('?')) return abs;
  const rel = relative(ctx.root, abs);
  return rel.startsWith('..') || isAbsolute(rel) ? abs : rel || '.';
}

type WriteKind = 'write' | 'delete' | 'mode';
interface Target { readonly path: string; readonly kind: WriteKind; readonly how: string }

const EDITORS = new Set(['vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'ex', 'micro', 'hx', 'helix', 'kak', 'pico', 'joe', 'mcedit']);
const NOT_FILES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** Every path a command writes, deletes or re-modes, as written (relative to the command's cwd). */
function writeTargets(c: Cmd): Target[] {
  const out: Target[] = [];
  const add = (paths: readonly string[], kind: WriteKind, how: string): void => {
    for (const p of paths) if (p !== '' && p !== '-' && !NOT_FILES.test(p)) out.push({ path: p, kind, how });
  };
  for (const r of c.redirs) {
    if (['>', '>>', '>|', '&>', '&>>', '<>'].includes(r.op)) add([r.target], 'write', `redirect ${r.op}`);
    else if (r.op === '>&' && !/^(\d+|-)$/.test(r.target)) add([r.target], 'write', 'redirect >&');
  }
  const [name = '', ...args] = c.cmd;
  const targetDir = (): string | null => {
    for (let k = 0; k < args.length; k++) {
      const a = args[k] ?? '';
      if (a === '-t' || a === '--target-directory') return args[k + 1] ?? null;
      if (a.startsWith('--target-directory=')) return a.slice(19);
    }
    return null;
  };
  switch (name) {
    case 'tee': case 'sponge': add(positional(args), 'write', name); break;
    case 'cp': case 'install': case 'ln': case 'rsync': case 'scp': case 'cpio': {
      const dir = targetDir();
      const pos = positional(args, new Set(['-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group', '-e', '--rsh', '--exclude', '--include', '--filter', '-f']));
      if (dir) add([dir], 'write', name);
      else if (name === 'install' && args.includes('-d')) add(pos, 'write', name);
      else if (pos.length >= 2) add([pos.at(-1) ?? ''], 'write', name);
      else if (name === 'ln' && pos.length === 1) add([posix.basename(pos[0] ?? '')], 'write', name);
      break;
    }
    case 'mv': {
      const dir = targetDir();
      const pos = positional(args, new Set(['-S', '--suffix']));
      if (dir) { add([dir], 'write', 'mv'); add(pos, 'delete', 'mv'); }
      else if (pos.length >= 2) { add([pos.at(-1) ?? ''], 'write', 'mv'); add(pos.slice(0, -1), 'delete', 'mv'); }
      break;
    }
    case 'rm': case 'unlink': case 'rmdir': case 'shred': case 'srm': case 'trash': case 'trash-put': add(positional(args), 'delete', name); break;
    case 'sed': case 'gsed': {
      if (!args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) break;
      const pos = positional(args, new Set(['-e', '-f', '--expression', '--file', '-l', '--line-length']));
      const scripted = args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'));
      add(scripted ? pos : pos.slice(1), 'write', 'sed -i');
      break;
    }
    case 'perl': case 'ruby': {
      if (!args.some((a) => /^-[a-zA-Z]*i/.test(a))) break;
      const pos = positional(args, new Set(['-e', '-E', '-M', '-I', '-m', '-r']));
      const scripted = args.some((a) => /^-[a-zA-Z]*[eE]$/.test(a));
      add(scripted ? pos : pos.slice(1), 'write', `${name} -i`);
      break;
    }
    case 'awk': case 'gawk': {
      const at = args.indexOf('-i');
      if (at < 0 || args[at + 1] !== 'inplace') break;
      add(positional(args.filter((_, k) => k !== at && k !== at + 1), new Set(['-F', '-v', '-f'])).slice(1), 'write', 'awk -i inplace');
      break;
    }
    case 'truncate': case 'touch': case 'fallocate': case 'mkfifo': case 'mknod':
      add(positional(args, new Set(['-s', '--size', '-r', '--reference', '-d', '--date', '-t', '-l', '--length', '-m', '--mode'])), 'write', name);
      break;
    case 'dd': add(args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)), 'write', 'dd'); break;
    case 'chmod': case 'chown': case 'chgrp': case 'chattr': case 'chflags': {
      // The mode itself may start with '-' (chmod -x, chattr -i), so only the real options are dropped.
      const opts = name === 'chattr' ? /^-[RVf]+$/ : /^-[RvcfhHLP]+$/;
      const rest = args.filter((a) => !opts.test(a) && !a.startsWith('--'));
      add(args.some((a) => a.startsWith('--reference')) ? rest : rest.slice(1), 'mode', name);
      break;
    }
    case 'setfacl': add(positional(args, new Set(['-m', '-x', '-M', '-X', '--modify', '--remove'])), 'mode', name); break;
    case 'curl': case 'wget': {
      for (let k = 0; k < args.length; k++) {
        const a = args[k] ?? '';
        if (['-o', '--output', '-D', '--dump-header', '-c', '--cookie-jar', '--output-dir', '-O', '--output-document', '-P', '--directory-prefix'].includes(a)) {
          if (name === 'curl' && a === '-O') continue;
          add([args[k + 1] ?? ''], 'write', name);
        } else {
          const m = /^--(output|output-document|directory-prefix|output-dir)=(.+)$/.exec(a);
          if (m) add([m[2] ?? ''], 'write', name);
        }
      }
      break;
    }
    case 'tar': case 'bsdtar': case 'unzip': case '7z': case '7za': {
      const extract = name === 'unzip' || args[0] === 'x' || args.some((a) => /^-[a-zA-Z]*x/.test(a) || a === '--extract' || a === '--get' || /^[a-wyz]*x[a-z]*$/.test(a));
      if (!extract) break;
      let dir = '.';
      for (let k = 0; k < args.length; k++) {
        const a = args[k] ?? '';
        if (a === '-C' || a === '--directory' || (name === 'unzip' && a === '-d')) dir = args[k + 1] ?? '.';
        else if (a.startsWith('--directory=')) dir = a.slice(12);
        else if (a.startsWith('-o') && name.startsWith('7z')) dir = a.slice(2);
      }
      add([dir], 'write', name);
      break;
    }
    case 'sort': {
      for (let k = 0; k < args.length; k++) {
        if (args[k] === '-o' || args[k] === '--output') add([args[k + 1] ?? ''], 'write', 'sort -o');
        else if ((args[k] ?? '').startsWith('--output=')) add([(args[k] ?? '').slice(9)], 'write', 'sort -o');
      }
      break;
    }
    case 'patch': {
      const o = args.indexOf('-o');
      if (o >= 0) add([args[o + 1] ?? ''], 'write', 'patch');
      else add(positional(args, new Set(['-p', '-i', '--input', '-d', '--directory', '-F', '-r'])).slice(0, 1), 'write', 'patch');
      break;
    }
    case 'find': {
      if (!args.includes('-delete')) break;
      const roots: string[] = [];
      for (const a of args) { if (a.startsWith('-') || a === '(' || a === '!') break; roots.push(a); }
      add(roots.length ? roots : ['.'], 'delete', 'find -delete');
      break;
    }
    case 'git': {
      const g = gitArgs(c);
      if (g.sub === 'checkout' || g.sub === 'restore') {
        const dd = g.args.indexOf('--');
        const pos = positional(g.args, new Set(['-b', '-B', '--orphan', '-s', '--source', '--conflict', '--pathspec-from-file']));
        const paths = dd >= 0 ? g.args.slice(dd + 1) : g.sub === 'restore' ? pos : pos.slice(1);
        add(paths, 'write', `git ${g.sub}`);
      } else if (g.sub === 'rm') add(positional(g.args), 'delete', 'git rm');
      else if (g.sub === 'mv') { const pos = positional(g.args); add(pos.slice(-1), 'write', 'git mv'); add(pos.slice(0, -1), 'delete', 'git mv'); }
      else if (g.sub === 'update-index' && g.args.some((a) => /^--(no-)?(assume-unchanged|skip-worktree)$|^--chmod=/.test(a))) add(positional(g.args), 'mode', 'git update-index');
      break;
    }
    default:
      if (EDITORS.has(name)) add(positional(args, new Set(['-c', '-u', '-S', '--cmd'])).filter((a) => !a.startsWith('+')), 'write', name);
  }
  return out;
}

/** git's subcommand and its arguments, past global options (-C dir, -c k=v, --git-dir=...). The normaliser already moved
 *  c.cwd into each -C directory. */
function gitArgs(c: Cmd): { sub: string; args: string[]; config: string[] } {
  const a = c.cmd.slice(1);
  const config: string[] = [];
  let k = 0;
  for (; k < a.length; k++) {
    const x = a[k] ?? '';
    if (x === '-C' || x === '--git-dir' || x === '--work-tree' || x === '--namespace' || x === '--super-prefix' || x === '--config-env') { k++; continue; }
    if (x === '-c') { config.push(a[k + 1] ?? ''); k++; continue; }
    if (x.startsWith('-')) continue;
    break;
  }
  return { sub: a[k] ?? '', args: a.slice(k + 1), config };
}

// ---- string literals inside one-liners -------------------------------------------------------------------------------
/** String literals in code, with 'a' + 'b', implicit 'a' 'b', join('a','b') and Path('a') / 'b' folded into one. */
function codeStrings(code: string): string[] {
  let folded = code;
  for (let k = 0; k < 8; k++) {
    const next = folded.replace(/(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*\+?\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g, (_m, q: string, a: string, _q2: string, b: string) => `${q}${a}${b}${q}`);
    if (next === folded) break;
    folded = next;
  }
  const out: string[] = [];
  for (const m of folded.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) out.push((m[2] ?? '').replace(/\\(.)/g, '$1'));
  for (const m of folded.matchAll(/\b(?:join|resolve)\s*\(([^()]*)\)/g)) {
    const lits = [...(m[1] ?? '').matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((x) => x[2] ?? '');
    if (lits.length > 1) out.push(lits.join('/'));
  }
  for (const m of folded.matchAll(/((?:(['"])(?:\\.|(?!\2)[^\\])*\2\s*\)?\s*\/\s*)+(['"])(?:\\.|(?!\3)[^\\])*\3)/g)) {
    out.push([...(m[1] ?? '').matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)].map((x) => x[2] ?? '').join('/'));
  }
  return out;
}
const CODE_WRITES = /\b(write\w*|append\w*|createWriteStream|copy\w*|cpSync|cp|rename\w*|move|replace|rm|rmSync|rmtree|unlink\w*|remove|truncate\w*|symlink\w*|chmod\w*|touch|file_put_contents|fopen|FileUtils|outputFile\w*)\b|\bopen\s*\([^)]*,\s*['"][wax]|\bopen\s*\(?\s*\w*\s*,?\s*['"]\s*\+?>|print\s*>|\bsystem\s*\(/;

// ---- live-and-secret-guard -------------------------------------------------------------------------------------------
const SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ugrep']);
/** Commands that only list, count or describe files: a bulk glob (`*.json`) they are given prints no file's content. */
const LISTERS = new Set(['ls', 'wc', 'du', 'stat', 'file', 'tree']);
/** Per search family: the short and long options that print only file names, counts or an exit status (never a matching line),
 *  and the short options that take a value, which is the rest of their cluster or else the next argument. */
const NAMES_ONLY: Readonly<Record<string, { short: RegExp; long: RegExp; valued: RegExp }>> = {
  grep: { short: /[lLcq]/, long: /^--(files-with(out)?-matches?|name-only|count|quiet|silent)$/, valued: /[efmABCdDO]/ },
  rg: { short: /[lcq]/, long: /^--(files|files-with(out)?-matches?|count|count-matches|quiet)$/, valued: /[efmABCgtTjMrEd]/ },
};
/** Output options that can print matching lines whatever else is asked: they cancel a names-only mode. git grep's -O and
 *  --open-files-in-pager (any `--op` prefix) open each matching file in a pager. */
const CONTENT_OUT = /^--((json|passthr(u|ough)|vimgrep)$|op)/;
/** Names-only long options: `--no-` and any prefix of one (git takes `--no-cou`) turns it back off. */
const UNNAMED = ['files-with-matches', 'files-without-match', 'files', 'name-only', 'count', 'count-matches', 'quiet', 'silent'];
const SSH_FAMILY = new Set(['ssh', 'scp', 'sftp', 'rsync', 'mosh', 'sshpass', 'autossh']);
const SECRET_NAME = /TOKEN|SECRET|PASSW(OR)?D|(^|_)PASS(_|$)|(^|_)PAT(_|$)|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY|CREDENTIAL|(^|_)AUTH(_|$)|COOKIE|(^|_)DSN$|DATABASE_URL|CONN(ECTION)?_?STR|WEBHOOK|(^|_)JWT(_|$)|BEARER|_KEY$/i;
const PRINTERS = new Set(['echo', 'printf', 'print', 'cat', 'tee', 'logger', 'wall', 'xxd', 'od', 'hexdump', 'base64', 'base32', 'basenc', 'rev', 'tr', 'sed', 'awk',
  'gawk', 'head', 'tail', 'cut', 'fold', 'nl', 'column', 'jq', 'yq', 'say', 'espeak', 'pbcopy', 'xclip', 'xsel', 'wl-copy', 'printenv', 'declare', 'typeset']);
const NO_READ = new Set(['echo', 'printf', 'test', '[', '[[', 'ls', 'stat', 'chmod', 'chown', 'touch', 'rm', 'mkdir', 'realpath', 'readlink', 'basename', 'dirname',
  'du', 'source', '.', 'true', ':']);
const SAFE_ENV = /^\.env\.(example|sample|template|dist|defaults|schema|tmpl|tpl)$/i;
const SECRET_DIRS = /(^|\/)(\.aws\/credentials|\.npmrc|\.netrc|_netrc|\.pgpass|\.pypirc|\.git-credentials|\.docker\/config\.json|\.kube\/config|\.config\/gh\/hosts\.yml|\.vault-token|\.boto|\.s3cfg|\.my\.cnf|\.htpasswd|\.credentials\.json|\.?codex[\w-]*\/auth\.json|\$\{?CODEX_HOME\}?\/auth\.json|(\.pi|\.siso)\/agent\/(profile\/)?auth\.json|opencode\/auth\.json|\.gemini\/oauth_creds\.json|\.config\/gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials)|\.azure|\.gnupg|\.password-store|\.terraform\.d\/credentials\.tfrc\.json)(\/|$)/;
const TOKEN_PRINTERS: readonly RegExp[] = [
  /^gh auth token\b/, /^gh auth status\b.*(\s-t\b|--show-token)/, /^glab auth status\b.*(\s-t\b|--show-token)/,
  /^gcloud auth (application-default )?print-(access|identity)-token\b/, /^gcloud secrets versions access\b/,
  /^aws (secretsmanager get-secret-value|ssm get-parameters?\b.*--with-decryption|configure (get|export-credentials)\b|sts get-session-token|ecr get-login-password)/,
  /^az (account get-access-token|keyvault secret show)\b/, /^git credential(-[\w-]+)? (fill|get)\b/, /^op (read|item get|inject)\b/,
  /^pass (?!(ls|find|search|grep|init|generate|insert|edit|rm|mv|cp|git)\b)\S/, /^security find-(generic|internet)-password\b/, /^secret-tool lookup\b/,
  /^sops\b.*(\s-d\b|--decrypt|exec-env)/, /^vault (read|kv get)\b/, /^kubectl get secrets?\b.*(\s-o|--output)/, /^doppler secrets\b/, /^infisical (secrets|export)\b/,
  /^heroku (auth:token|config(:get)?)(\s|$)/, /^wrangler secret (list|get)\b/, /^bw get (password|item|notes)\b/, /^lpass show\b/, /^keyring get\b/,
  /^npm config get\b.*_auth/, /^gpg\b.*(\s-d\b|--decrypt|--export-secret)/, /^age\b.*(\s-d\b|--decrypt)/,
];
const ENV_DUMP_CODE: Readonly<Record<Lang, RegExp | null>> = {
  node: /process\.env(?!\s*(\.|\[|\?\.))|Deno\.env\.toObject|Bun\.env(?!\s*(\.|\[))/,
  python: /os\.environ(?!\s*(\[|\.get\b|\.setdefault\b|\.pop\b))|os\.getenv\(\s*\)|environ\.copy\(/,
  perl: /%ENV\b/,
  ruby: /\bENV(?!\s*(\[|\.fetch\b|\.key\?))/,
  php: /\$_ENV\b(?!\s*\[)|\$_SERVER\b(?!\s*\[)|getenv\(\s*\)/,
  lua: null,
  awk: /\bENVIRON\b(?!\s*\[)/,
  osascript: null,
};
/** The environment handed to a child as its env option (`env: {...process.env, X: 1}`, `env=os.environ.copy()`): nothing prints it. */
const CHILD_ENV = new RegExp([
  String.raw`\benv\s*[:=]\s*(?:\{\s*(?:\.\.\.\s*process\.env|\*\*\s*os\.environ)(?=\s*[,}])`, String.raw`process\.env(?=\s*[,})])`,
  String.raw`os\.environ(?:\.copy\(\))?(?=\s*[,)])`, String.raw`dict\(\s*os\.environ\s*\)(?=\s*[,)]))`,
].join('|'), 'g');
const ENV_NAMED_CODE = /(?:process\.env|Bun\.env|os\.environ|\bENV|\bENVIRON|\$_ENV|\$_SERVER|\$ENV)\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*['"]([A-Za-z_]\w*)['"]\s*\]|\{\s*['"]?([A-Za-z_]\w*)['"]?\s*\})|(?:getenv|environ\.get|Deno\.env\.get|ENV\.fetch)\s*\(\s*['"]([A-Za-z_]\w*)['"]/g;
const LIVE_FIX = 'use DEV or a sandbox; LIVE moves only on an order through the release queue. Hosts come from gates.config.json liveHosts and $SISO_LIVE_HOSTS.';
const SECRET_FIX = 'never read or print it; test that it is set with [ -n "$NAME" ] && echo set (or grep -q "^NAME=" file), reference files by path in config, or ask the user through request_secret.';
const LIVE_SEE = 'AGENTS.md';

/** The first LIVE host `text` names (host or host:port, case-insensitive, whole host only), or null. */
function hostIn(text: string, hosts: readonly string[]): string | null {
  const t = text.toLowerCase();
  for (const h of hosts) if (h !== '' && new RegExp(`(^|[^a-z0-9.-])${escapeRe(h)}($|[^a-z0-9-])`).test(t)) return h;
  return null;
}

/** Basenames a glob must not be able to reach: one sample of each secret family secretPath knows. */
const SECRET_SAMPLES = ['.env', '.env.local', '.env.production', 'app.env', '.dev.vars', '.dev.vars.production', 'id_rsa', 'id_ed25519', 'server.pem', 'tls.key', 'credentials.json', 'secrets.yaml', 'client_secret.json', 'service-account.json', '.bash_history', '.zsh_history', '.netrc', '.pgpass', '.git-credentials'];
const globChar = /[*?[{]/;
/** A string in code that is a regex, not a path glob: it holds a group, an alternation, an escape or a leading anchor (an
 *  extglob opener such as @( or !( stays a glob, and a brace form is always a glob). Only code strings are read this way:
 *  a command argument is a path whatever it looks like. `[^s,()]*d` and `(a|b).*` are regexes; `.e*` and `{.env,x}` are globs. */
const regexy = (t: string): boolean => /[()|\\]|^\^/.test(t) && !/[@!?*+]\(/.test(t) && !t.includes('{');
/** Alternatives that only select by a generic data extension (`*.json`, `*.*`): they name no secret family, so the disk decides. */
const bulkAlt = (alt: string): boolean => /^\*+\.(\*+|json|ya?ml|toml|txt|csv|xml|ini|conf|cfg|log)\*?$/i.test(alt);
/** A bracket expression of plain letters, digits and rising ranges of them (`[0-9]`, `[a-cX]`): it reads the same as a regex. */
const plainSet = (m: string): boolean => /^\[(?:[0-9a-z]-[0-9a-z]|[0-9a-z])+\]$/i.test(m)
  && [...m.matchAll(/(.)-(.)/g)].every(([, a = '', b = '']) => a <= b && [/\d/, /[a-z]/, /[A-Z]/].some((k) => k.test(a) && k.test(b)));
/** A glob as a regex that matches at least what the shell matches: a bracket expression that is no plainSet stands for any one
 *  character. */
const globRe = (glob: string): RegExp => new RegExp(`^${glob.replace(/\[[!^]?\]?(?:\[:\w+:\]|\[([=.]).*?\1\]|[^\]])*\]|\*+|[?.+^$()|\\{}[\]]/g,
  (m) => m.startsWith('*') ? '.*' : m === '?' ? '.' : m.length === 1 ? `\\${m}` : plainSet(m) ? m : '.')}$`, 'i');
/** A glob (`**\/.env*`, `.e*`, `*.pem`, `{.env,x}`) that can match a secret file's name: the secret it would reach. */
function secretGlob(pattern: string, bulkOk = false): string | null {
  const base = posix.basename(pattern.replace(/\/+$/, ''));
  if (!globChar.test(base)) return null;
  const alts = /^\{([^{}]*)\}$/.exec(base)?.[1]?.split(',') ?? [base];
  for (const alt of alts) {
    // Pure directory-listing wildcards (`dir/*`, `.agents/**`, `*/proc/*`) do not name secret files;
    // secret directories (`.credentials/*`, `.ssh/*`, `/run/secrets/*`) are caught by secretPath below.
    if (/^\*+$/.test(alt) || (bulkOk && bulkAlt(alt))) continue;
    const matchDot = alt.startsWith('.') || alt.startsWith('[') || alt.startsWith('{');
    const re = globRe(alt);
    const hit = SECRET_SAMPLES.find((x) => (matchDot || !x.startsWith('.')) && re.test(x));
    if (hit !== undefined) return `files like ${hit} (the glob ${pattern})`;
  }
  return null;
}

const GLOB_CAP = 10_000;
/** The paths an absolute glob matches on disk, reading at most GLOB_CAP directory entries; null when it cannot be
 *  expanded. Shell rules: only a leading dot in the pattern matches a leading dot, and `**` also descends (zsh, globstar). */
function expandGlob(abs: string): string[] | null {
  let left = GLOB_CAP;
  const walk = (dir: string, segs: readonly string[]): string[] => {
    const [seg, ...rest] = segs;
    if (seg === undefined) return existsSync(dir) ? [dir] : [];
    if (!/[*?[]/.test(seg)) return walk(join(dir, seg), rest);
    let names: Dirent[];
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return []; } // not a readable directory: no match
    if ((left -= names.length) < 0) throw new RangeError(`more than ${GLOB_CAP} entries`);
    const re = globRe(seg), deep = seg === '**' && rest.length > 0;
    return [...(deep ? walk(dir, rest) : []), ...names.filter((d) => !d.name.startsWith('.') || seg.startsWith('.'))
      .flatMap((d) => deep ? (d.isDirectory() ? walk(join(dir, d.name), segs) : []) : re.test(d.name) ? walk(join(dir, d.name), rest) : [])];
  };
  try { return abs.startsWith('/') ? walk('/', abs.split('/').filter(Boolean)) : null; } catch { return null; }
}

/** The secret a command argument reaches. A top-level unquoted glob that matches is judged by the paths it matches;
 *  with no match, or when it cannot be expanded, the shell passes the pattern on as written, so the pattern is judged. A
 *  data glob that matches nothing has no file to print.
 *  `bulkOk`: the command only lists or counts, or this argument only narrows a search, so a generic data glob (`*.json`)
 *  prints no file that the rest of the command would not. */
function secretArg(t: string, c: Cmd, ctx: Context, bulkOk: boolean, all: readonly Cmd[]): string | null {
  const hits = c.depth === 0 && c.globs.includes(t) ? expandGlob(absPath(t, c.cwd, ctx)) : null;
  if (hits?.length) return hits.map((h) => secretPath(h)).find((why) => why !== null) ?? null;
  const why = secretPath(t, bulkOk || hits !== null) ?? substituted(t);
  return why !== null && dataGlob(t) && dataClean(t, c, ctx, all) ? null : why;
}

/** Programs that read the paths they are given on this machine, from the folder they run in. Any other name (a function, a
 *  launcher such as `box`) may read another disk, so nothing here can vouch for its arguments. */
const LOCAL_READERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'git', 'find', 'sed', 'gsed', 'awk', 'gawk', 'cat', 'head', 'tail', 'wc', 'jq', 'yq', 'sort']);
/** Wrappers that leave the folder, the disk and the words as they are (`sudo`, `env -C`, `xargs` and `nsenter` may not). */
const SAME_PLACE = new Set(['timeout', 'nice', 'ionice', 'nohup', 'time', 'command', 'exec', 'caffeinate', 'nocorrect']);
/** Options that move where git or find reads. */
const MOVED = /^(--(git-dir|work-tree|namespace)(=|$)|-files0-from$)/;
const LINKS = /^(--?follow|--dereference(-recursive)?|-[a-zA-Z]*[LRH][a-zA-Z]*)$/;

/** Whether the disk shows that a data glob (`*.json`) reaches no secret file: every folder it can select from is read, at any
 *  depth and by name, and none of the names it matches is a secret. False whenever that cannot be known: another machine, a path
 *  with an unresolved part, a link to a folder, a folder that cannot be read, more than GLOB_CAP entries. The name decides then. */
function dataClean(t: string, c: Cmd, ctx: Context, all: readonly Cmd[]): boolean {
  if (c.remote || c.cwd.startsWith('?') || !LOCAL_READERS.has(c.name)) return false;
  const args = c.cmd.slice(1);
  if (all.some((x) => CARRIERS.has(x.name)) || !c.wrappers.every((w) => SAME_PLACE.has(w))) return false;
  if (args.some((a) => MOVED.test(a)) || [...c.assigns.keys()].some((k) => k.startsWith('GIT_'))) return false;
  // find's roots, or the folders a search walks when t is its filter (`-g '*.json'`), are operands of their own.
  const picks = c.name === 'find' || (SEARCH.has(c.name) && args.some((a, k) => a === t && /^(-[a-zA-Z]*g|--i?glob|--include)$/.test(args[k - 1] ?? '')));
  if (/[:$`\\]/.test(t) || t.split('/').includes('..') || (picks && args.some((a) => LINKS.test(a)))) return false;
  const segs = t.split('/');
  const roots = c.name === 'find' ? [] : [segs.slice(0, segs.findIndex((s) => globChar.test(s))).join('/') || (t.startsWith('/') ? '/' : '.')];
  if (picks) {
    const end = c.name === 'find' ? args.findIndex((a) => /^[-(!]/.test(a)) : -1;
    const operands = (end < 0 ? args : args.slice(0, end)).filter((a) => !a.startsWith('-') && a !== t);
    if (operands.some((a) => /\$[\w{(]|`/.test(a) || (globChar.test(a) && (c.name === 'find' || a.includes('/')) && !dataGlob(a)))) return false;
    const there = operands.filter((a) => a !== '' && existsSync(absPath(a, c.cwd, ctx)));
    roots.push(...(there.length ? there : ['.']));
  }
  const depth = Number(args[args.indexOf('-maxdepth') + 1]);
  const names = (/^\{([^{}]*)\}$/.exec(posix.basename(t))?.[1]?.split(',') ?? [posix.basename(t)]).map(globRe);
  let left = GLOB_CAP;
  const walk = (dir: string, deep: number): boolean => readdirSync(dir, { withFileTypes: true }).every((d) => {
    if (left-- <= 0) return false;
    if (d.name === '.git' || d.name === 'node_modules') return true;
    const file = join(dir, d.name);
    // A link is what it points at: a file is judged by its own name too, and a folder leads out of what was read here. Only find
    // never enters one (LINKS above), so there it counts just when its own name is picked and handed on.
    if (d.isSymbolicLink() && statSync(file, { throwIfNoEntry: false })?.isDirectory() === true) return c.name === 'find' && !names.some((re) => re.test(d.name));
    if (d.isDirectory()) return deep <= 1 || walk(file, deep - 1);
    const real = d.isSymbolicLink() && existsSync(file) ? realpathSync(file) : file;
    return !names.some((re) => re.test(d.name)) || (secretPath(file) === null && secretPath(real) === null);
  });
  try {
    return roots.map((x) => absPath(x, c.cwd, ctx)).every((dir) => {
      const st = statSync(dir, { throwIfNoEntry: false });
      if (st === undefined) return true;
      const real = realpathSync(dir);
      return st.isDirectory() ? walk(real, args.includes('-maxdepth') && depth >= 1 ? depth : MAX_DEPTH) : secretPath(dir) === null && secretPath(real) === null;
    });
  } catch { return false; }
}

/** The arguments that only narrow a search: git's pathspecs, and the values of ripgrep's -g and grep's --include. The same
 *  search without them reads more files and passes, so stopping the narrower one would only teach an agent to drop its filter.
 *  A secret family (`-g '.env*'`) is still judged by name. A search that lists names is judged by who gets them (listOnly). */
function narrowing(c: Cmd, args: readonly string[]): Set<string> {
  const git = c.name === 'git' ? gitArgs(c) : null;
  const family = git ? 'grep' : FLAG_FAMILY[c.name] ?? c.name;
  if (!(git ?? /^(rg|[ef]?grep)$/.test(c.name)) || ((!git || git.sub === 'grep') && namesMode(git ? git.args : args, family, git !== null))) return new Set();
  return new Set(git ? git.args : args.filter((_, k) => /^(-[a-zA-Z]*g|--i?glob|--include)$/.test(args[k - 1] ?? '')));
}

/** `cat $(ls .env | head -1)`: the file's name comes out of the substitution, so a secret named inside it is judged. Its
 *  globs are not: `$(grep -o '[0-9a-f]*' f)` holds a pattern, and a listing in there is judged as its own command. A whole
 *  script given as one argument is no file name either. */
const substituted = (t: string): string | null => !/^\S*\$\(/.test(t) ? null
  : t.split(/[\s()|;&<>`'"]+/).filter((w) => !/[*?[]/.test(w)).map((w) => secretPath(w)).find((why) => why !== null) ?? null;

/** A glob whose name part only selects generic data files (`*.json`, `cfg/**\/*.yaml`, `{*.json,*.toml}`): it names no
 *  secret family, so the files it reaches decide. A secret family (`.env*`, `*.pem`) is judged by name wherever it goes. */
function dataGlob(t: string): boolean {
  const base = posix.basename(t);
  return (/^\{([^{}]*)\}$/.exec(base)?.[1]?.split(',') ?? [base]).every(bulkAlt);
}

/** git grep's options that take the next word as their value. */
const GIT_GREP_VALUED = new Set(['-A', '-B', '-C', '-m', '-e', '-f', '--max-count', '--context', '--after-context', '--before-context', '--threads', '--max-depth']);

/** Why a path names secret material, or null. Checks the token, every `a:b` half and every `k=v` value. A command argument
 *  is judged with its backslashes and quotes removed (`.\env`, `{.env,a\|b}`); only a string in `code` may read as a regex. */
function secretPath(token: string, bulkOk = false, code = false): string | null {
  // A positive pathspec magic prefix (`:(top)`, `:(icase)`, `:/`) still names the file after it; an exclude names none.
  const t = code ? token : token.replace(/\\(.)/gs, '$1').replace(/['"]/g, '').replace(/^:(?:\((?![^)]*exclude)[^)]*\)|\/)+/, '');
  const glob = code && regexy(t) ? null : secretGlob(t, bulkOk);
  if (glob) return glob;
  const cands = new Set([t, ...t.split(':').slice(1), ...t.split('=').slice(1)]);
  for (const raw of cands) {
    const p = raw.replace(/\/+$/, '');
    if (p === '') continue;
    const base = posix.basename(p);
    if (code && /[()|\\]/.test(base)) continue; // `process\.env` or `a|b.env` in code is a regex, not the name of a file
    if (/(^|\/)\.credentials(\/|$)/.test(p)) return 'a .credentials store';
    if ((base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) && !SAFE_ENV.test(base) && base !== '.envrc.example') return `the env file ${base}`;
    if (base === 'siso-cache-key') return 'the gate-cache signing key';
    if (/^\.dev\.vars(\.[\w-]+)?$/.test(base) && !/\.(example|sample|template)$/i.test(base)) return `the Wrangler secrets file ${base}`;
    if (/^\.(?:bash|zsh|sh|ksh|fish|python|node_repl|psql|mysql|sqlite|lesshst|rediscli)_history$|^\.history$|^fish_history$/.test(base)) return `the shell history ${base}`;
    const sshFile = /(^|\/)\.ssh\/(?!.*\.pub$)(?!known_hosts)(?![\w.-]*known_hosts$)(?!config(\.d(\/|$)|$))(?!authorized_keys)[^/]+$/;
    if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(base) || sshFile.test(p)) return 'an SSH private key';
    if (/\.(pem|p12|pfx|key|keystore|jks|kdbx|ppk)$/i.test(base)) return `the key file ${base}`;
    if (SECRET_DIRS.test(p)) return `the credential file ${p}`;
    if (/^(credentials|client_secrets?[\w-]*|service[-_]?account[\w-]*|secrets?)\.(json|ya?ml|toml|env|txt)$/i.test(base)) return `the secrets file ${base}`;
    if (/^\/proc\/[^/]+\/environ$/.test(p) || p.startsWith('/run/secrets/') || /^\/etc\/(g?shadow|sudoers)/.test(p)) return p;
  }
  return null;
}

/** Value-taking flags, per tool, so the first positional (the pattern or script) can be found. */
const PATTERN_FLAGS: Readonly<Record<string, readonly string[]>> = {
  grep: ['-A', '-B', '-C', '-m', '-d', '-D', '--max-count', '--context', '--after-context', '--before-context', '--include', '--exclude',
    '--exclude-dir', '--label'],
  rg: ['-A', '-B', '-C', '-m', '-g', '-t', '-T', '-j', '-M', '-r', '-E', '--glob', '--type', '--type-not', '--max-count', '--context', '--replace',
    '--threads', '--max-depth', '--color'],
  awk: ['-F', '-v'], sed: ['-l'], jq: [],
};
/** Flags that take two values (`--rawfile NAME FILE`): the second can be a file the tool reads, and neither is the filter. */
const PAIR_FLAGS: Readonly<Record<string, readonly string[]>> = { jq: ['--arg', '--argjson', '--slurpfile', '--rawfile', '--argfile'] };
const FLAG_FAMILY: Readonly<Record<string, string>> = { egrep: 'grep', fgrep: 'grep', ag: 'rg', ack: 'rg', ugrep: 'grep', gawk: 'awk', gsed: 'sed', yq: 'jq' };
/** An option whose value drops files from a search or listing: it names no file to read. */
const EXCLUDERS = new Set(['--exclude', '--exclude-dir', '--ignore-pattern']);
const NEGATED = /^(!|:!|:\^|:\(exclude\))/;
/** find and fd actions that read, run or write what they match: with one, the command is no listing. */
const FIND_ACTS = /^-(exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;
const FD_ACTS = /^(-x|-X|--exec|--exec-batch)(=|$)/;

/** A sed script of s///, y///, print, delete, branch, label, text and quit commands only: no r, R, w, W or e command and no
 *  s///e or s///w flag, so it reads no file and runs nothing. A script this cannot parse is not pure. */
function sedPure(s: string): boolean {
  let i = 0;
  const until = (d: string): boolean => { // past the next unescaped d
    for (; i < s.length; i++) {
      if (s[i] === '\\') i++;
      else if (s[i] === d) { i++; return true; }
    }
    return false;
  };
  const address = (): boolean => {
    const ch = s[i] ?? '';
    if (ch === '/' || ch === '\\') {
      if (ch === '\\') i++;
      const d = s[i++] ?? '';
      if (d === '' || d === '\n' || !until(d)) return false;
    } else if (/[\d$+~]/.test(ch)) while (/[\d$+~]/.test(s[i] ?? '')) i++;
    while (/[IM]/.test(s[i] ?? '')) i++;
    return true;
  };
  for (let pass = 0; pass <= s.length; pass++) { // every pass consumes at least one character
    while (/[\s;}]/.test(s[i] ?? '')) i++;
    if (i >= s.length) return true;
    if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (!address() || (s[i] === ',' && (++i, !address()))) return false;
    while (/[\s!]/.test(s[i] ?? '')) i++;
    const cmd = s[i++] ?? '';
    if (cmd === '{') continue;
    if (cmd === 's' || cmd === 'y') {
      const d = s[i++] ?? '';
      if (d === '' || d === '\\' || d === '\n' || !until(d) || !until(d)) return false;
      if (cmd === 's') while (/[gpiImM\d]/.test(s[i] ?? '')) i++;
    } else if (cmd !== '' && 'pPdDnNgGhHxzlqQ=F'.includes(cmd)) while (/\d/.test(s[i] ?? '')) i++;
    else if (cmd !== '' && 'btT:'.includes(cmd)) while (i < s.length && !/[;\n}]/.test(s[i] ?? '')) i++;
    else if (cmd !== '' && 'aic'.includes(cmd)) while (i < s.length && s[i] !== '\n') i += s[i] === '\\' ? 2 : 1;
    else return false;
  }
  return false;
}
/** An awk program that opens no file and runs no command: no getline, system(), pipe, ARGV edit, @include or @load. */
const awkPure = (s: string): boolean => !/\bgetline\b|\bsystem\s*\(|(?<!\|)\|(?!\|)|\bARGV\b|@(include|load)\b/.test(s);
const anyScript = (): boolean => true;

/** Whether every sed or awk program x runs is pure; a program read from a file (-f, @include) cannot be checked. */
function scriptPure(x: Cmd): boolean {
  const family = FLAG_FAMILY[x.name] ?? x.name;
  const args = x.cmd.slice(1);
  if (family === 'sed') {
    if (args.some((a) => /^(-[a-zA-Z]*f|--file(=|$))/.test(a))) return false;
    const es = args.flatMap((a, k) => /^(-[a-zA-Z]*e|--expression)$/.test(a) ? [args[k + 1] ?? ''] : a.startsWith('--expression=') ? [a.slice(13)] : []);
    if (es.length > 0) return es.every(sedPure);
  } else if (args.some((a) => /^(-[a-zA-Z]*[fiEel]|--(file|include|exec|source|load))/.test(a))) return false;
  const first = firstOperand(args, new Set(PATTERN_FLAGS[family] ?? []));
  return first >= 0 && (family === 'sed' ? sedPure : awkPure)(args[first] ?? '');
}

/** Every later stage of c's pipeline only counts, trims or filters the names it is sent (a sed or awk program that opens no
 *  file and runs nothing), and nothing keeps the list for later: no xargs reader, no loop body, no `$(...)`, no file. */
function namesOnly(c: Cmd, all: readonly Cmd[]): boolean {
  if (c.depth > 0) return false; // `cat $(find ...)`, `for f in $(find ...)`: the names become another command's operands
  const later = all.filter((x) => x.pipe === c.pipe && x.stage > c.stage);
  const plain = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'grep', 'egrep', 'fgrep', 'column', 'ls', 'stat', 'du', 'file']);
  const kept = (x: Cmd): boolean => x.redirs.some((r) => r.op.includes('>') && !/^(\/dev\/null|&?[0-9]|-)$/.test(r.target));
  const filters = (x: Cmd): boolean => plain.has(x.name) || (['sed', 'awk'].includes(FLAG_FAMILY[x.name] ?? x.name) && scriptPure(x));
  // An option that reads a list or a magic file (`xargs file -f`, `wc --files0-from`) prints each line it cannot open: the content.
  const readsList = (x: Cmd): boolean => x.cmd.slice(1).some((a) => /^--(files0?-from|magic-file|exclude-from)/.test(a)
    || (x.name === 'file' && /^-[a-zA-Z]*[fm]$/.test(a)) || (x.name === 'du' && /^-[a-zA-Z]*X$/.test(a)));
  return ![c, ...later].some(kept) && later.every((x) => filters(x) && !readsList(x)
    && (x.wrappers.length === 0 || (x.wrappers.every((w) => w === 'xargs') && ['wc', 'ls', 'stat', 'du', 'file'].includes(x.name))));
}

/** Whether c prints only names, counts or sizes, so a generic data glob it is given (`*.json`) puts no file's content in
 *  the transcript: a lister, a find or fd that only lists (namesOnly), or a search in a names-only mode (`-l`, `-c`, `--files`). */
function listOnly(c: Cmd, all: readonly Cmd[]): boolean {
  if (!namesOnly(c, all)) return false; // `rg --files | xargs cat`, `tree -fi | xargs cat`: the names reach a reader
  if (LISTERS.has(c.name)) return true;
  const args = c.cmd.slice(1);
  if (c.name === 'find') return !args.some((a) => FIND_ACTS.test(a));
  if (c.name === 'fd' || c.name === 'fdfind') return !args.some((a) => FD_ACTS.test(a));
  const git = c.name === 'git' ? gitArgs(c) : null;
  if (git ? git.sub !== 'grep' : !SEARCH.has(c.name)) return false;
  return namesMode(git ? git.args : args, git ? 'grep' : FLAG_FAMILY[c.name] ?? c.name, git !== null);
}

/** A search or `wc` that puts nothing of the files it reads in the transcript: `grep -q` prints nothing wherever it runs; one that
 *  prints names or counts must keep them from a reader (listOnly). A list or pattern file (`-f`) can be quoted in an error, and
 *  ripgrep's `--pre` runs a program, so neither is silent. */
function printsNone(c: Cmd, all: readonly Cmd[]): boolean {
  const git = c.name === 'git' ? gitArgs(c) : null;
  const opts = git ? git.args : c.cmd.slice(1);
  if (c.name === 'wc') return listOnly(c, all) && !opts.some((a) => a.startsWith('--f'));
  if (git ? git.sub !== 'grep' : !/^(rg|[ef]?grep)$/.test(c.name)) return false;
  if (opts.some((a) => /^(-[a-zA-Z]*f|--(file|pre|debug|trace))/.test(a))) return false;
  if (!namesMode(opts, git ? 'grep' : FLAG_FAMILY[c.name] ?? c.name, git !== null)) return false;
  return opts.some((a) => /^(-[EFGPiswxrhHnzaI]*q[EFGPiswxrhHnzaI]*|--quiet)$/.test(a)) || listOnly(c, all);
}

/** Whether a search's options ask for names, counts or an exit status only. A short cluster sets its letters through the first
 *  that takes a value, which is the rest of the cluster or else the next argument: `-ec` and `-e -l` search for c and -l, and
 *  `-Ocat` pages each matching file in cat. Options end at `--`, and git grep's at its first operand. */
function namesMode(opts: readonly string[], family: string, git: boolean): boolean {
  const modes = NAMES_ONLY[family];
  if (modes === undefined) return false;
  const valued = new Set(['--regexp', '--file', ...(git ? GIT_GREP_VALUED : PATTERN_FLAGS[family] ?? [])]);
  let names = false;
  let value = false; // the argument before takes this one as its value
  for (const a of opts) {
    if (value) { value = false; continue; }
    if (a === '--' || (git && !a.startsWith('-'))) break;
    if (CONTENT_OUT.test(a)) return false;
    if (a.startsWith('--')) {
      if (a.startsWith('--no-') && UNNAMED.some((u) => u.startsWith(a.slice(5).replace(/=.*/s, '')))) return false;
      names ||= modes.long.test(a);
      value = valued.has(a);
    } else if (/^-[a-zA-Z]/.test(a)) {
      const v = a.slice(1).search(modes.valued);
      const set = v === -1 ? a.slice(1) : a.slice(1, v + 2);
      if (set.includes('O')) return false;
      names ||= modes.short.test(set);
      value = v === a.length - 2;
    }
  }
  return names;
}

/** Index of the first operand (past options, the values of `valued` flags and both values of `pairs` flags), or -1. */
function firstOperand(args: readonly string[], valued: ReadonlySet<string>, pairs: ReadonlySet<string> = new Set()): number {
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a === '--') return k + 1 < args.length ? k + 1 : -1;
    if (a.startsWith('-') && a !== '-') { k += pairs.has(a) ? 2 : valued.has(a) ? 1 : 0; continue; }
    return k;
  }
  return -1;
}

/** git listings whose operands name a remote or a pattern of refs, never a file (`git ls-remote <url> 'fix/server*'`). */
const GIT_REF_LISTS = new Set(['ls-remote', 'for-each-ref', 'show-ref']);

const FIND_NAMES = /^-(i?name|i?path|i?wholename|i?regex)$/;
/** rsync's -e value: ssh with plain options, where -i names the key it signs in with. A ProxyCommand would run a program. */
const SSH_WITH_KEY = /^ssh(\s+-[46CTqx]+|\s+-[ipl]\s+[^\s'"`;|&]+|\s+-o\s*(?!proxycommand|localcommand|knownhostscommand)[^\s'"`;|&]+)*\s*$/i;

/** Indexes of `args` that hold no path: a shell's -c script (its commands are judged on their own), the pattern or script of a
 *  search tool (unless -e/-f/--regexp gives it), the values of -e, exclusion options and negated globs, git's ref patterns,
 *  what a commit or pull request says, and an ssh identity file (ssh reads a key, it never prints one). */
function nonPathArgs(c: Cmd, args: readonly string[], all: readonly Cmd[]): Set<number> {
  const out = new Set([args.indexOf(scriptOf(c) ?? '\0')]);
  const is = (a: string | undefined, long: RegExp, short: string): boolean => a !== undefined && (long.test(a) || new RegExp(`^-[a-zA-Z]*[${short}]$`).test(a));
  const git = c.name === 'git' ? gitArgs(c) : null;
  const family = FLAG_FAMILY[c.name] ?? c.name;
  const body = git ? (git.sub === 'grep' ? git.args : null) : family in PATTERN_FLAGS || SEARCH.has(c.name) ? args : null;
  if (body) {
    const at = args.length - body.length;
    const valued = new Set(PATTERN_FLAGS[git ? 'grep' : family] ?? []);
    // A sed or awk program that can read a file or run a command (`r .env`, `s/^/cat /e`, getline) is judged like a path.
    const pure = family === 'sed' ? sedPure : family === 'awk' ? awkPure : anyScript;
    const given = body.some((a) => is(a, /^--(regexp|expression|file|from-file)(=|$)/, 'ef') || (/^-[a-zA-Z]*[ef]./.test(a) && !a.startsWith('--')));
    for (const [k, a] of body.entries()) {
      if (is(a, /^--(regexp|expression)$/, 'e') && pure(body[k + 1] ?? '')) out.add(at + k + 1);
      else if (/^--(regexp|expression)=/.test(a) && pure(a.replace(/^[^=]*=/, ''))) out.add(at + k);
    }
    // `sed -i '' 's/a/b/' f` on a Mac: the empty word is -i's suffix and the program comes after it.
    const suffix = family === 'sed' ? body.findIndex((a, k) => a === '' && body[k - 1] === '-i') : -1;
    const at0 = firstOperand(body.slice(suffix + 1), valued, new Set(PAIR_FLAGS[family] ?? []));
    const first = given || at0 < 0 ? -1 : suffix + 1 + at0;
    if (first >= 0 && pure(body[first] ?? '')) out.add(at + first);
  }
  if (git && GIT_REF_LISTS.has(git.sub)) {
    for (const [k, a] of git.args.entries()) if (!a.startsWith('-')) out.add(args.length - git.args.length + k);
  }
  const says = git ? (/^(commit|tag|merge)$/.test(git.sub) ? /^(--message|-[a-zA-Z]*m)$/ : null)
    : c.name === 'gh' && /^(pr|issue|release)$/.test(args[0] ?? '') ? /^(--(title|body|subject|notes)|-[tb])$/ : null;
  const lists = c.name === 'find' && !args.some((a) => FIND_ACTS.test(a)) && namesOnly(c, all);
  // `find -not -path '*/.git*'` drops what it names. A second negation (`! ! -name x`, `! \\( ... \\)`) would select it again.
  const not = (a: string | undefined): boolean => a === '!' || a === '-not';
  const drops = c.name === 'find' && !args.some((a, k) => not(a) && (not(args[k + 1]) || args[k + 1] === '('));
  for (const [k, a] of args.entries()) {
    if (drops && not(args[k - 1]) && FIND_NAMES.test(a)) out.add(k + 1);
    if (c.name === 'openssl' && /^-(keyout|out)$/.test(a)) out.add(k + 1); // the file it writes
    if (c.name === 'rsync' && /^(-[a-zA-Z]*e|--rsh)$/.test(a) && SSH_WITH_KEY.test(args[k + 1] ?? '')) out.add(k + 1);
    if (lists && FIND_NAMES.test(a)) out.add(k + 1);
    if (EXCLUDERS.has(a) || (c.name.startsWith('fd') && a === '-E') || (/^(-g|--glob)$/.test(a) && NEGATED.test(args[k + 1] ?? ''))) out.add(k + 1);
    if (/^--(exclude|exclude-dir|ignore-pattern)=/.test(a) || NEGATED.test(a) || (SSH_FAMILY.has(c.name) && /^IdentityFile=/i.test(a))) out.add(k);
    if ((SSH_FAMILY.has(c.name) && a === '-i') || says?.test(a)) out.add(k + 1);
    if (/^--\w+=/.test(a) && says?.test(a.replace(/=[^]*$/, ''))) out.add(k);
  }
  return out;
}

/** ps words that are BSD option clusters (`ps eww`): not the value of -C, -p, -o, -u ... (`ps -C node`). */
function psOperands(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a.startsWith('-')) { if (/^-[a-zA-Z]*[CpPuUoOtgGsqNdD]$/.test(a)) k++; } else out.push(a);
  }
  return out;
}

/** A bare environment dump whose pipe narrows it to named non-secret variables (`env | grep '^GIT_'`) or only counts them. */
function narrowed(c: Cmd, all: readonly Cmd[]): boolean {
  const rest = all.filter((x) => x.pipe === c.pipe && x.stage > c.stage && x.depth === c.depth);
  const next = rest.find((x) => x.stage === c.stage + 1);
  if (next?.name !== 'grep' && next?.name !== 'egrep') return false;
  const args = next.cmd.slice(1);
  if (args.some((a) => /^-[a-zA-Z]*[cqlL]$/.test(a)) && !args.some((a) => /^-[a-zA-Z]*[ofe]/.test(a))) return true;
  const pats = positional(args, new Set(['-e', '--regexp']));
  const bare = rest.some((x) => (x.name === 'cut' && x.cmd.some((a) => /^-f1$|^-f 1$/.test(a)) && x.cmd.some((a) => /^-d ?=$/.test(a)))
    || (x.name === 'sed' && x.cmd.some((a) => /^s\/=\.\*\/\/g?$/.test(a))));
  const named = (pat: string): boolean => /^\^[A-Za-z0-9_]+=?$/.test(pat) && !SECRET_NAME.test(pat) && (bare || pat.endsWith('='));
  return args.every((a) => !/^-[a-zA-Z]*[vf]|^--(invert|file)/.test(a)) && pats.length === 1 && (pats[0] ?? '').split(/\\\||\|/).every(named);
}

function envDump(c: Cmd, all: readonly Cmd[] = []): string | null {
  const args = c.cmd.slice(1);
  const names = args.filter((a) => !a.startsWith('-'));
  switch (c.name) {
    case 'env': case 'genv': return names.length === 0 && !narrowed(c, all) ? `\`${show(c)}\` prints the whole environment` : null;
    case 'printenv': {
      if (names.length === 0) return `\`${show(c)}\` prints the whole environment`;
      const secret = names.find((n) => SECRET_NAME.test(n));
      return secret ? `\`${show(c)}\` prints the secret-named variable ${secret}` : null;
    }
    case 'export': return names.length === 0 ? `\`${show(c)}\` prints every exported variable` : null;
    case 'declare': case 'typeset': {
      if (args.length === 0 || (names.length === 0 && args.some((a) => /^-[a-zA-Z]*[px]/.test(a)))) return `\`${show(c)}\` prints every variable`;
      const secret = names.find((n) => SECRET_NAME.test(n));
      return secret && args.some((a) => /^-[a-zA-Z]*p/.test(a)) ? `\`${show(c)}\` prints the secret-named variable ${secret}` : null;
    }
    case 'set': return args.length === 0 ? `\`${show(c)}\` prints every variable` : null;
    case 'ps': {
      const shows = psOperands(args).some((a) => /^[a-zA-Z]*e[a-zA-Z]*$/.test(a)) || args.some((a) => a.includes('environ'));
      return shows ? `\`${show(c)}\` prints process environments` : null;
    }
    case 'docker': case 'podman': case 'kubectl': case 'nerdctl':
      return (args[0] === 'exec' || args[0] === 'run') && args.some((a) => a === 'env' || a === 'printenv') ? `\`${show(c)}\` prints a container's environment` : null;
    default: return null;
  }
}

function liveHit(c: Cmd, ctx: Context): string | null {
  if (SEARCH.has(c.name)) return null;
  if (c.name === 'git' && ['grep', 'log'].includes(gitArgs(c).sub)) return null;
  const hosts = SSH_FAMILY.has(c.name) || c.name === 'git' ? [...ctx.liveHosts, ...ctx.liveAliases] : ctx.liveHosts;
  const script = c.argv.indexOf(scriptOf(c) ?? '\0');
  const words = c.argv.filter((_, k) => k !== script);
  const hay = [...words, ...c.redirs.map((r) => r.target), ...c.redirs.map((r) => r.body ?? ''), ...c.assigns.values()];
  for (const h of hay) {
    const hit = hostIn(h, hosts);
    if (hit) return hit;
  }
  return null;
}

/** An ssh-family destination still holding an unresolved expansion: the guard cannot tell whether it is LIVE. */
function dynamicDestination(c: Cmd): string | null {
  if (!SSH_FAMILY.has(c.name)) return null;
  const unresolved = (a: string): boolean => /\$[A-Za-z_{(]/.test(a);
  if (c.name === 'ssh' || c.name === 'mosh' || c.name === 'autossh') {
    const host = positional(c.cmd.slice(1), new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B', '-P']))[0];
    return host !== undefined && unresolved(host) ? host : null;
  }
  return c.cmd.slice(1).find((a) => unresolved(a) && /[:@]/.test(a)) ?? null;
}

/** A bulk glob in code (`glob('data/*.json')`) is judged by the files it matches on disk, as an unquoted shell glob is. */
function bulkCode(s: string, cwd: string, ctx: Context): string | null {
  if (!globChar.test(s) || !bulkAlt(posix.basename(s))) return null;
  return expandGlob(absPath(s, cwd, ctx))?.map((h) => secretPath(h)).find((why) => why !== null) ?? null;
}

/** Grep applies a bare filename filter recursively. Inspect names only, including hidden directories, without following links. */
function grepSecret(root: string, glob: string): string | null {
  const base = posix.basename(glob);
  const names = (/^\{([^{}]*)\}$/.exec(base)?.[1]?.split(',') ?? [base]).map(globRe);
  const dirs = posix.dirname(glob).split('/').filter((s) => s !== '.' && s !== '');
  const walk = (dir: string): string | null => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(file);
        if (hit) return hit;
      } else if (names.some((re) => re.test(entry.name))) {
        const why = secretPath(file);
        if (why && (!glob.includes('/') || globNames(dirs, relative(root, dir).split('/').filter(Boolean)))) return why;
      }
    }
    return null;
  };
  try {
    return statSync(root, { throwIfNoEntry: false })?.isDirectory() ? walk(root) : null;
  } catch { return 'files the guard could not check for secrets'; }
}

function filterSecret(tool: string, pattern: string, root: string): string | null {
  // Normalize ripgrep's extension list to the basename alternatives secretGlob and dataGlob already understand.
  const glob = pattern.replace(/\*\.\{([a-z0-9,]+)\}$/i, (_, extensions: string) =>
    `{${extensions.split(',').map((ext) => `*.${ext}`).join(',')}}`);
  const why = secretPath(glob, true);
  if (why) return why;
  const base = posix.basename(glob);
  if (globChar.test(base) && /credential|secret|token/i.test(base)) return 'secret files';
  return tool === 'Grep' && dataGlob(glob) ? grepSecret(root, glob) : null;
}

function liveAndSecret(p: Payload, n: Normalized | null, ctx: Context): Verdict | null {
  const G: Guard = 'live-and-secret-guard';
  for (const path of p.paths) {
    const why = secretPath(path);
    if (why) return verdict(G, `${p.tool} of ${path} would put ${why} in the transcript.`, SECRET_FIX, LIVE_SEE);
  }
  if (p.filter) {
    const { glob, path } = p.filter;
    const why = filterSecret(p.tool, glob, absPath(path, ctx.cwd, ctx));
    if (why) return verdict(G, `${p.tool} of ${glob} would put ${why} in the transcript.`, SECRET_FIX, LIVE_SEE);
  }
  if (!n) return null;
  if (ctx.configError && ctx.liveHosts.length === 0) return verdict(G, `gates.config.json cannot be read, so the LIVE host list is unknown (${ctx.configError}).`, 'fix the JSON (a human edit: the file is enforcement config).', 'gates.config.json');
  for (const c of n.cmds) {
    const host = liveHit(c, ctx);
    if (host) return verdict(G, `\`${show(c)}\` targets the LIVE host ${host}; LIVE is frozen.`, LIVE_FIX, LIVE_SEE);
    const dyn = dynamicDestination(c);
    if (dyn) return verdict(G, `\`${show(c)}\` sends to ${dyn}, which the guard cannot resolve, so it cannot rule out a LIVE host.`, 'write the destination literally so it can be checked against liveHosts.', LIVE_SEE);
    const dump = envDump(c, n.cmds);
    if (dump) return verdict(G, `${dump}; the environment holds tokens.`, 'print the one non-secret variable you need, for example echo "$HOME".', LIVE_SEE);
    const line = c.cmd.join(' ').toLowerCase();
    const printer = TOKEN_PRINTERS.find((re) => re.test(line));
    if (printer) return verdict(G, `\`${show(c)}\` exists to print a credential.`, SECRET_FIX, LIVE_SEE);
    if (PRINTERS.has(c.name)) {
      const secret = c.envRefs.find((r) => SECRET_NAME.test(r));
      if (secret) return verdict(G, `\`${show(c)}\` prints the secret-named variable ${secret}.`, SECRET_FIX, LIVE_SEE);
    }
    const g = c.name === 'git' ? gitArgs(c).sub : '';
    const reads = !NO_READ.has(c.name) && !(c.name === 'git' && ['check-ignore', 'rm', 'status', 'ls-files'].includes(g));
    const args = c.cmd.slice(1);
    const idle = nonPathArgs(c, args, n.cmds);
    const operands = args.filter((_, k) => !idle.has(k) && args[k - 1] !== '--env-file' && !(args[k] ?? '').startsWith('--env-file='));
    // Each word of a sed program that reads or runs (`r .env.local`, `e cat key.pem`) is a path that program can open.
    const sedWords = (FLAG_FAMILY[c.name] ?? c.name) === 'sed' ? operands.filter((t) => /\s/.test(t)).flatMap((t) => t.split(/[\s;]+/)).filter(Boolean) : [];
    const tokens = [...operands, ...sedWords, ...c.redirs.filter((r) => r.op === '<' || r.op === '<>').map((r) => r.target)];
    const bulk = listOnly(c, n.cmds), silent = printsNone(c, n.cmds);
    const filters = narrowing(c, args);
    for (const t of [...tokens, ...c.redirs.map((r) => r.target)]) {
      const why = secretArg(t, c, ctx, bulk || filters.has(t), n.cmds);
      if (!why) continue;
      if (why === 'a .credentials store' || (reads && !silent && tokens.includes(t))) return verdict(G, `\`${show(c)}\` reads ${why}.`, SECRET_FIX, LIVE_SEE);
    }
  }
  for (const i of n.inline) {
    const host = hostIn(i.code, ctx.liveHosts);
    if (host) return verdict(G, `a ${i.lang} one-liner targets the LIVE host ${host}; LIVE is frozen.`, LIVE_FIX, LIVE_SEE);
    const dump = ENV_DUMP_CODE[i.lang]?.exec(i.code.replace(CHILD_ENV, 'env: null'));
    if (dump) return verdict(G, `a ${i.lang} one-liner reads the whole environment (\`${dump[0]}\`), which holds tokens.`, 'read the one non-secret variable you need, for example process.env.HOME.', LIVE_SEE);
    for (const m of i.code.matchAll(ENV_NAMED_CODE)) {
      const name = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
      if (SECRET_NAME.test(name)) return verdict(G, `a ${i.lang} one-liner reads the secret-named variable ${name}.`, SECRET_FIX, LIVE_SEE);
    }
    for (const s of codeStrings(i.code)) {
      if ((/^[^/]*\s[^/]*$/.test(s) || /^\/*\.\*\??$/.test(s)) && secretGlob(s) !== null) continue; // text or a regex (`.*?`), not a glob of paths
      const why = bulkCode(s, i.cwd, ctx) ?? secretPath(s, true, true);
      if (why) return verdict(G, `a ${i.lang} one-liner reads ${why}.`, SECRET_FIX, LIVE_SEE);
    }
  }
  return null;
}

// ---- generated-file-guard --------------------------------------------------------------------------------------------
const GENERATED = /(^|\/)docs\/(generated|receipts)(\/|$)/;
function generatedSee(path: string): { fix: string; see: string } {
  return /(^|\/)docs\/receipts(\/|$)/.test(path)
    ? { fix: 'change the feature or its verifier, then run npm run prove to rewrite the receipt.', see: 'packages/truth/bin/siso-prove.ts' }
    : { fix: 'edit the generator or its inputs, then run npm run docs; the page is built into .out/docs.', see: 'packages/knowledge/labs-gen/bin/siso-labs-gen.ts' };
}

function generated(p: Payload, n: Normalized | null, ctx: Context): Verdict | null {
  const G: Guard = 'generated-file-guard';
  for (const path of p.paths) {
    const abs = absPath(path, '.', ctx);
    if (GENERATED.test(repoRel(abs, ctx)) || GENERATED.test(abs)) {
      const s = generatedSee(abs);
      return verdict(G, `${repoRel(abs, ctx)} is machine-written (docs/generated is built on demand, docs/receipts only by siso-prove).`, s.fix, s.see);
    }
  }
  if (!n) return null;
  for (const c of n.cmds) {
    if (c.remote) continue;
    for (const t of writeTargets(c)) {
      if (t.kind === 'delete') continue;
      const abs = absPath(t.path, c.cwd, ctx);
      const rel = repoRel(abs, ctx);
      if (GENERATED.test(rel) || GENERATED.test(abs)) {
        const s = generatedSee(abs);
        return verdict(G, `\`${show(c)}\` writes ${rel} (${t.how}); docs/generated and docs/receipts are machine-written.`, s.fix, s.see);
      }
    }
  }
  for (const i of n.inline) {
    if (!CODE_WRITES.test(i.code)) continue;
    const hit = codeStrings(i.code).find((s) => GENERATED.test(absPath(s, i.cwd, ctx)) || GENERATED.test(s));
    if (hit) {
      const s = generatedSee(hit);
      return verdict(G, `a ${i.lang} one-liner writes ${hit}; docs/generated and docs/receipts are machine-written.`, s.fix, s.see);
    }
  }
  return null;
}

// ---- worktree-guard --------------------------------------------------------------------------------------------------
const KILL_BY_NAME = new Set(['pkill', 'killall', 'killall5', 'skill', 'slay', 'pgrep-kill']);
const WT_SEE = 'AGENTS.md';

function currentBranch(dir: string): string | null {
  const r = spawnSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Whether `dir` is a linked git worktree (its git dir sits under <common>/worktrees/): one lane, one session. The primary
 *  checkout is shared, and so is any session that sets SISO_SHARED_CHECKOUT=1. */
function singleSession(dir: string, ctx: Context): boolean {
  if (ctx.env['SISO_SHARED_CHECKOUT'] === '1') return false;
  const r = spawnSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], { cwd: dir, encoding: 'utf8' });
  const [gitDir = '', common = ''] = r.status === 0 ? r.stdout.trim().split('\n') : [];
  return gitDir !== '' && common !== '' && resolve(dir, gitDir) !== resolve(dir, common) && /(^|\/)worktrees\/[^/]+$/.test(resolve(dir, gitDir));
}

/** Up to five changed paths of the checkout at `dir` that name no secret file, as `git add` arguments. */
function changedPaths(dir: string): string {
  const r = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: dir, encoding: 'utf8' });
  const lines = r.status === 0 ? r.stdout.split('\n') : [];
  const paths = lines.map((l) => l.slice(3).replace(/^"|"$/g, '').replace(/^.* -> /, '')).filter((x) => x !== '' && secretPath(x) === null);
  return paths.slice(0, 5).map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(' ');
}

/** pkill's matchers pgrep shares (full command line, exact, ignore case, newest, oldest), and its output-only flags. */
const PKILL_MATCH: Readonly<Record<string, string>> = { f: 'f', x: 'x', i: 'i', n: 'n', o: 'o', e: '', c: '', '--full': 'f', '--exact': 'x', '--ignore-case': 'i', '--newest': 'n', '--oldest': 'o', '--echo': '', '--count': '' };
/** A signal as pkill's first word: a number or an upper-case signal name (`-9`, `-TERM`, `-SIGRTMIN+2`), never an option. */
const PKILL_SIGNAL = /^-(\d+|(SIG)?(HUP|INT|QUIT|ILL|TRAP|ABRT|IOT|BUS|FPE|KILL|USR1|SEGV|USR2|PIPE|ALRM|TERM|STKFLT|CHLD|CONT|STOP|TSTP|TTIN|TTOU|URG|XCPU|XFSZ|VTALRM|PROF|WINCH|IO|POLL|PWR|SYS|RTMIN(\+\d+)?|RTMAX(-\d+)?))$/;

/** Wrappers that leave what pkill matches as it is: no other user (sudo), no repeat (watch), no extra words (xargs). */
const PKILL_WRAPPERS = new Set(['timeout', 'gtimeout', 'nice', 'ionice', 'nohup', 'time', 'command', 'exec', 'env', 'setsid', 'stdbuf', 'chronic', 'unbuffer']);

/** Programs every agent on a machine runs: such a name says nothing about whose process it is, now or a second later. */
const EVERYBODYS = new Set(['node', 'bun', 'deno', 'python', 'ruby', 'java', 'npm', 'npx', 'pnpm', 'yarn', 'tsx', 'tsc', 'vite', 'next', 'sh', 'bash', 'zsh',
  'dash', 'git', 'gh', 'ssh', 'claude', 'codex', 'gemini', 'agy', 't3', 'chrome', 'chromium']);

const printed = (program: string, args: readonly string[]): string =>
  spawnSync(program, [...args], { encoding: 'utf8', timeout: 5_000, maxBuffer: 1 << 26 }).stdout ?? '';

/** The folder each process runs in, from /proc on Linux and lsof on macOS. A process that is gone or another user's is left out. */
function foldersOf(pids: readonly string[], ctx: Context): Map<string, string> {
  const out = new Map<string, string>();
  const real = (dir: string): string => { try { return realpathSync(dir); } catch { return ''; } }; // gone, or another user's
  const put = (pid: string, dir: string): void => { const d = real(dir); if (d !== '') out.set(pid, d); };
  if (ctx.platform === 'linux') for (const pid of pids) put(pid, `/proc/${pid}/cwd`);
  if (ctx.platform !== 'darwin') return out;
  let pid = '';
  for (const line of (ctx.look ?? printed)('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']).split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    else if (line.startsWith('n/')) put(pid, line.slice(1));
  }
  return out;
}

/** The processes this chat's own shell started: their environment names the chat. macOS hides the environment of its own
 *  programs (/bin/zsh, /usr/bin/find), so one of those is never in here. Nothing of an environment is kept or shown. */
function startedHere(pids: readonly string[], ctx: Context): Set<string> {
  if (!/^[\w-]{8,}$/.test(ctx.session ?? '')) return new Set();
  const mark = new RegExp(`(^|[\\0 ])CLAUDE_CODE_SESSION_ID=${ctx.session}([\\0 ]|$)`, 'm');
  const environ = (pid: string): string => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { return ''; } };
  if (ctx.platform === 'linux') return new Set(pids.filter((pid) => mark.test(environ(pid))));
  if (ctx.platform !== 'darwin') return new Set();
  const lines = (ctx.look ?? printed)('/bin/ps', ['-Eww', '-o', 'pid=,command=', '-p', pids.join(',')]).split('\n');
  return new Set(lines.filter((l) => mark.test(l)).map((l) => /^\s*(\d+)/.exec(l)?.[1] ?? ''));
}

/** The processes a `pkill` would signal, or a `pgrep` would hand to kill, that are not this chat's ("PID 123 in /dir"), or
 *  null when none is: each one was started by this chat's shell or runs in the session's linked worktree, or that worktree
 *  asks and nothing matches. pgrep lists what the same matchers select now. Undefined, so the kill stays judged by name, for an option beyond
 *  those matchers, a program everybody runs, more than one pattern, an expansion or glob, a wrapper that changes the match, a nested or repeated
 *  `pkill` (`watch`, `sh -c`), or a pgrep that fails. */
function killReach(c: Cmd, ctx: Context): string | null | undefined {
  const search = c.name === 'pgrep';
  if (!search && (c.name !== 'pkill' || c.depth > 0)) return undefined;
  if (c.dynamicArgs || c.globs.length > 0 || !c.wrappers.every((w) => PKILL_WRAPPERS.has(w))) return undefined;
  const args = c.cmd.slice(1);
  const flags = new Set<string>();
  const words: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a === '--') { words.push(...args.slice(k + 1)); break; }
    if (!search && k === 0 && PKILL_SIGNAL.test(a)) continue;
    if (!search && a === '--signal') { k++; continue; }
    if (!search && a.startsWith('--signal=')) continue;
    const letters = a.startsWith('--') ? [a] : a.startsWith('-') && a !== '-' ? a.slice(1).split('') : null;
    if (letters === null) { words.push(a); continue; }
    for (const l of letters) {
      const m = PKILL_MATCH[l];
      if (m === undefined) return undefined;
      if (m !== '') flags.add(m);
    }
  }
  const [pattern] = words;
  if (pattern === undefined || words.length !== 1 || EVERYBODYS.has(pattern.toLowerCase().replace(/^(python)[\d.]+$/, '$1'))) return undefined;
  const found = spawnSync('pgrep', [...[...flags].map((f) => `-${f}`), '--', pattern], { encoding: 'utf8', timeout: 5_000 });
  if (found.status === 1) return singleSession(ctx.cwd, ctx) ? null : 'nothing that runs now, so there is nothing to end';
  if (found.status !== 0) return undefined;
  const pids = found.stdout.split('\n').filter((x) => /^\d+$/.test(x) && Number(x) !== process.pid);
  const mine = startedHere(pids, ctx);
  const rest = pids.filter((pid) => !mine.has(pid));
  if (rest.length === 0) return null;
  // A directory under the lane can be a checkout of its own (a nested worktree or clone): its git top level decides.
  const tops = new Map<string, string>();
  const topOf = (d: string): string => {
    const r = tops.get(d) ?? (spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: d, encoding: 'utf8', timeout: 5_000 }).stdout ?? '').trim();
    tops.set(d, r);
    return r;
  };
  const lane = singleSession(ctx.cwd, ctx) ? topOf(ctx.cwd) : '';
  const folders = foldersOf(rest, ctx);
  const inLane = (d: string): boolean => lane !== '' && (d === lane || d.startsWith(`${lane}/`)) && topOf(d) === lane;
  const away = rest.filter((pid) => !inLane(folders.get(pid) ?? ''));
  if (away.length === 0) return null;
  const yours = pids.filter((pid) => !away.includes(pid));
  const named = away.slice(0, 3).map((pid) => `PID ${pid} in ${folders.get(pid) ?? 'a folder it does not show'}`).join(', ');
  return named + (away.length > 3 ? ` and ${away.length - 3} more` : '') + (yours.length ? `; yours are PID ${yours.join(' ')}` : '');
}

function pushDamage(c: Cmd, args: readonly string[], ctx: Context): string | null {
  const force = args.some((a) => a === '--force' || a.startsWith('--force-with-lease') || a === '--force-if-includes' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
  const del = args.some((a) => a === '--delete' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a));
  const pos = positional(args, new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec']));
  const refspecs = pos.slice(1);
  const wide = args.some((a) => a === '--all' || a === '--mirror' || a === '--branches');
  const dir = c.cwd.startsWith('?') ? ctx.root : absPath('.', c.cwd, ctx);
  const dst = (r: string): string => {
    const d = (r.includes(':') ? r.slice(r.lastIndexOf(':') + 1) : r).replace(/^\+/, '').replace(/^refs\/heads\//, '');
    return d === 'HEAD' || d === '@' ? currentBranch(dir) ?? 'HEAD' : d;
  };
  const isTrunk = (b: string): boolean => b === 'HEAD' || ctx.trunks.includes(b);
  let trunk = wide || refspecs.some((r) => isTrunk(dst(r)));
  if (refspecs.length === 0 && !wide) {
    const cur = currentBranch(dir);
    trunk = cur === null || ctx.trunks.includes(cur);
  }
  if ((force || refspecs.some((r) => r.startsWith('+'))) && trunk) return `\`${show(c)}\` force-pushes a trunk branch (${ctx.trunks.slice(0, 4).join(', ')}, ...)`;
  if ((del && trunk) || refspecs.some((r) => r.startsWith(':') && isTrunk(dst(r)))) return `\`${show(c)}\` deletes a trunk branch`;
  return null;
}

/** An exact `$(mktemp ...)`: a fresh name that holds nothing of anyone's (no nested substitution or separator adds output). */
const MKTEMP = /\$\(mktemp(?:[ \t][^()\x60;|&<>\n]*)?\)/g;

/** Whether the path glob `pat` can name the path `p`, segment by segment (`**` stands for any number of them). */
function globNames(pat: readonly string[], p: readonly string[]): boolean {
  const [seg, ...rest] = pat;
  if (seg === undefined) return p.length === 0;
  if (seg === '**') return globNames(rest, p) || (p.length > 0 && globNames(pat, p.slice(1)));
  return p[0] !== undefined && globRe(seg).test(p[0]) && globNames(rest, p.slice(1));
}

/** `abs` when a recursive delete of it takes out what the repository or home needs, else null: /, the repository, home, a
 *  directory above them, or .git, named literally or by a glob. Trailing segments of wildcards and dots only (`./*`,
 *  `~/.*`, `./*\/*`, `[!.]*`) empty the directory they start from, so that directory is what they delete. */
function vitalHit(abs: string, ctx: Context): string | null {
  const above = (p: string): string[] => (p === '/' ? ['/'] : [p, ...above(posix.dirname(p))]);
  const segs = (p: string): string[] => p.split('/').filter((s) => s !== '');
  const path = segs(abs);
  const kept = path.slice(0, path.findLastIndex((s) => !globChar.test(s) || !/^\.*$/.test(s.replace(/\[[^\]]*\]|[*?]/g, ''))) + 1);
  return [...above(resolve(ctx.root)), ...above(resolve(ctx.home)), join(ctx.root, '.git')].some((v) => globNames(kept, segs(v))) ? abs : null;
}

function rmDamage(c: Cmd, ctx: Context): string | null {
  const args = c.cmd.slice(1);
  if (args.includes('--no-preserve-root')) return `\`${show(c)}\` disables rm's root protection`;
  const recursive = hasFlag(args, ['--recursive'], 'rR');
  const targets = positional(args);
  for (const t of targets) {
    if (t === '*' || t === '.*' || t === '/*' || t === '~/*') return `\`${show(c)}\` deletes everything under ${t}`;
    if (!recursive) continue;
    // $HOME is the guard's own home and `~+` the cwd (`~-` is unknown). A fresh mktemp name is anyone's to delete, so what is left decides: the path rm gets
    // when mktemp fails and prints nothing ("$d/x" is /x, "$d"/* is /*), unless it climbs back out with `..`.
    // The same goes for a name that starts with text of its own (`/tmp/run/try-$(date)`): empty, it is a path nobody has.
    const t1 = expandHome(t, ctx.home).replace(/^~\+(?=\/|$)/, '.');
    const fresh = t1.replace(MKTEMP, '');
    const own = /^([^$]*[^$/])\$[({A-Za-z_]/.exec(fresh)?.[1];
    const left = own !== undefined && !/(^|\/)\.\.(\/|$)/.test(fresh) && !existsSync(absPath(own, c.cwd, ctx)) ? own : fresh;
    if (/\$[A-Za-z_{(]|^~-(\/|$)/.test(left) || (left !== t1 && /(^|\/)\.\.(\/|$)/.test(left))) return `\`${show(c)}\` deletes ${t}, a path the guard cannot resolve (an empty variable makes it /)`;
    if (left === '') continue;
    if (left === '.' || left === '..' || left === './' || left === '../') return `\`${show(c)}\` deletes the whole working directory`;
    const abs = absPath(left, c.cwd, ctx);
    if (abs.startsWith('?')) continue;
    const hit = vitalHit(abs, ctx);
    if (hit) return `\`${show(c)}\` deletes ${hit}, which holds the repository or home`;
  }
  return null;
}

/** `pgrep -P 123` and `pkill -P 123` pick the children of one process, which its owner started. */
const ofOneParent = (c: Cmd): boolean => c.cmd.some((a) => /^(--parent(=.*)?|-[a-z]*P\d*)$/.test(a));

/** Whether the command looks processes up by name (`pgrep x`, `pidof x`, `ps ... | grep x`), which finds other agents' too. */
function searchesByName(n: Normalized, ctx: Context): boolean {
  const names = new Set(n.cmds.map((c) => c.name));
  return n.cmds.some((c) => (c.name === 'pgrep' && !ofOneParent(c) && killReach(c, ctx) !== null) || c.name === 'pidof')
    || (names.has('ps') && ['grep', 'egrep', 'fgrep', 'rg', 'awk'].some((x) => names.has(x)));
}

function worktree(n: Normalized, ctx: Context): Verdict | null {
  const G: Guard = 'worktree-guard';
  const shared = 'others share this checkout: touch only your own paths and keep every change reversible.';
  for (const c of n.cmds) {
    if (c.remote) continue;
    const args = c.cmd.slice(1);
    if (c.name === 'git') {
      const g = gitArgs(c);
      const a = g.args;
      const pos = positional(a);
      const everything = (xs: readonly string[]): boolean => xs.some((x) => ['.', './', ':/', ':', '*', ':(top)', '-A'].includes(x) || /^:\/?$/.test(x));
      if (g.sub === 'reset' && a.some((x) => x === '--hard' || x === '--merge')) return verdict(G, `\`${show(c)}\` throws away uncommitted work in a shared checkout.`, `${shared} Undo your own commit with git revert, or git restore the files you changed.`, WT_SEE);
      if (g.sub === 'push') {
        const why = pushDamage(c, a, ctx);
        if (why) return verdict(G, `${why}.`, 'push a feature branch (git push --force-with-lease origin <your-branch> is fine) and land it through a PR.', WT_SEE);
      }
      if (g.sub === 'stash' && !['list', 'show'].includes(pos[0] ?? 'push')) return verdict(G, `\`${show(c)}\` sweeps every agent's uncommitted changes into a stash.`, `${shared} Commit your own paths on a branch instead.`, WT_SEE);
      // A linked worktree is one lane, so everything in it is that lane's work; the checkout others share still needs names.
      const dir = c.cwd.startsWith('?') ? null : absPath('.', c.cwd, ctx);
      const ownLane = (): boolean => dir !== null && singleSession(dir, ctx);
      if (g.sub === 'add' && (everything(pos) || (pos.length === 0 && hasFlag(a, ['--all', '--update', '--no-ignore-removal'], 'Au'))) && !ownLane()) {
        const names = dir === null ? '' : changedPaths(dir);
        const list = names ? `${names} (the paths changed here now; keep the ones you wrote)` : 'path/to/file.ts';
        return verdict(G, `\`${show(c)}\` stages every change in the checkout, including other agents' work.`,
          `stage your own files by name: git add ${list}, or work in a worktree of your own.`, WT_SEE);
      }
      if (g.sub === 'commit' && hasFlag(a, ['--all'], 'a') && !ownLane()) {
        return verdict(G, `\`${show(c)}\` commits every modified file, including other agents' work.`,
          'stage your own files by name, then git commit without -a, or work in a worktree of your own.', WT_SEE);
      }
      if (g.sub === 'clean' && hasFlag(a, ['--force'], 'f') && !hasFlag(a, ['--dry-run'], 'n')) return verdict(G, `\`${show(c)}\` deletes untracked files other agents may be writing.`, 'remove your own files by name; git clean -n shows what would go.', WT_SEE);
      if ((g.sub === 'checkout' || g.sub === 'restore' || g.sub === 'switch') && (everything(pos) || (g.sub !== 'restore' && hasFlag(a, ['--force', '--discard-changes'], 'f')))) {
        return verdict(G, `\`${show(c)}\` discards uncommitted changes across the whole checkout.`, `${shared} Restore the files you changed by name.`, WT_SEE);
      }
      if (g.sub === 'branch' && hasFlag(a, ['--delete'], 'dD') && pos.some((b) => ctx.trunks.includes(b))) return verdict(G, `\`${show(c)}\` deletes a trunk branch.`, 'leave trunk branches alone.', WT_SEE);
      continue;
    }
    if (c.name === 'rm') {
      const why = rmDamage(c, ctx);
      if (why) return verdict(G, `${why}.`, 'delete the specific paths you created, by name.', WT_SEE);
    }
    if (c.name === 'find' && args.includes('-delete')) {
      const roots = writeTargets(c).filter((t) => t.kind === 'delete').map((t) => absPath(t.path, c.cwd, ctx));
      if (roots.some((r) => r === '/' || ctx.root === r || ctx.root.startsWith(`${r}/`) || ctx.home === r)) return verdict(G, `\`${show(c)}\` deletes across the whole repository.`, 'scope find to your own directory.', WT_SEE);
    }
    if (c.name === 'pkill' && ofOneParent(c)) continue;
    if (KILL_BY_NAME.has(c.name) || (c.name === 'fuser' && hasFlag(args, ['--kill'], 'k')) || (c.name === 'tmux' && args.includes('kill-server'))) {
      const away = killReach(c, ctx);
      if (away === null) continue; // every process it matches is this chat's own
      return verdict(G, `\`${show(c)}\` kills processes by name, which hits other agents' processes too${away === undefined ? '' : `: it matches ${away}`}.`,
        'kill the one process you started, by its PID (kill 12345). '
          + 'pkill -f passes when this chat started every process it matches, or each runs in a linked worktree only you use.', WT_SEE);
    }
    if (c.name === 'kill') {
      if (args[0] === '-0') continue; // it only asks whether the process runs
      const pids = positional(args, new Set(['-s', '-n', '--signal']));
      const sigFirst = args[0]?.startsWith('-') && args[0] !== '-1';
      const found = c.wrappers.includes('xargs') || pids.length === 0 || pids.some((x) => /\$[A-Za-z_{(]/.test(x));
      if (args.slice(sigFirst ? 1 : 0).includes('-1') || (found && searchesByName(n, ctx))) {
        return verdict(G, `\`${show(c)}\` kills processes chosen by name or by every PID, which hits other agents' processes too.`, 'kill the process you started, by its PID or its PID file.', WT_SEE);
      }
    }
  }
  return null;
}

// ---- tamper-guard ----------------------------------------------------------------------------------------------------
// Agents own the enforcement plane (owner ruling, 2026-12-18). No human key unlocks it, because none is needed: an agent
// edits hooks, workflows, rules, locks and their tests like any other code. The change lands in a commit that CI checks,
// and the flywheel stamp (bin/siso-flywheel-fresh.ts) stays red until a plane change bumps the version with a fresh run
// receipt, so every plane change shows in its pull request. The 2026-12 census counted 113 tamper blocks in a week, 32
// of them waiting hours for a human relaunch. What this guard still refuses is a silent skip: one call that switches the
// git hooks off (--no-verify, core.hooksPath, HUSKY=0, SKIP=). A wrong hook is fixed in a commit, not skipped.
/**
 * The enforcement plane, repo-relative. A file is listed by path; a directory ends in '/'. The flywheel stamp hashes it
 * (planeSha256), the CODEOWNERS lock (packages/teeth/enforcement-locks.ts) owns it, and bin/siso-agent-exec.ts mounts
 * it read-only for a call an agent chooses to sandbox (SISO_AGENT_SANDBOX=1).
 */
export const ENFORCEMENT_PLANE: readonly string[] = [
  // package.json, package-lock.json, tsconfig.json and .gitignore are ordinary project files (2.25.0): package.json's
  // scripts stay content-locked by packages/teeth/enforcement-locks.ts (scriptFindings), and hook skips still block.
  '.agents/', '.claude/', '.github/', '.git/hooks/', '.git/config', '.git/siso-cache-key', '.out/gate-cache.json', '.gitattributes',
  'rules.json', 'mutants.json', 'feature-map.json', 'feature-map.schema.json',
  'INVARIANTS.json', 'kit.rules.json', 'kit.lock', 'gates.config.json', 'gates.local.json', 'layers.json', 'sgconfig.yml', 'knip.json',
  'proof.features.json', 'shape-budget.json', '.gitleaks.toml', 'DOC-GC-POLICY.json', 'corpus/RETIRED-CLAIMS.json', 'bugs.json',
  'bin/siso-check.ts', 'bin/siso-test.ts', 'bin/siso-oss-check.ts', 'bin/siso-format-check.ts', 'bin/siso-agent-exec.ts', 'bin/siso-flywheel-fresh.ts',
  'bin/siso-bugs.ts', 'bin/siso-kit.ts', 'bin/siso-doc-gc.ts', 'bin/siso-cache-lint.ts', 'bin/siso-diff-mutants.ts', 'bin/fixtures/oss-canary-deny.txt',
  'packages/lint/', 'packages/gates/', 'packages/teeth/', 'packages/testloop/', 'packages/formal/', 'packages/kit/', 'packages/truth/',
  'packages/knowledge/docgc/', 'packages/engine/',
  'packages/deploy/bwrap-sandbox.ts', 'packages/deploy/pull-deploy.ts', 'packages/dst/release-ledger-dst.ts', 'packages/contract/secret-patterns.ts',
  'docs/receipts/', 'docs/flywheel/',
  // v1.2.0: the healer's protected-path fence and the cap-box egress policy decide what an agent may rewrite or reach.
  'packages/lint/healer/index.ts', 'packages/host/cap-proxy.ts',
  // The verifier's own tests and probe corpus (re-audit #3, V08: an agent that edits the test edits the check).
  'test/locks.test.ts', 'test/survivors-and-locks.test.ts', 'test/command-guard.test.ts', 'test/hooks-45.test.ts', 'test/hooks-hostile-corpus.test.ts',
  'test/bypass-75.test.ts', 'test/corpus/', 'bin/siso-agent-exec.test.ts', 'bin/siso-check.test.ts',
];
const HOOKS_FIX = 'let the hooks run and fix what they report; if a hook itself is wrong, fix the hook in a commit.';
const TAMPER_SEE = '.agents/hooks/command-guard.ts';

/** Only a silent hook skip blocks; plane edits pass (the flywheel stamp and CI see them). */
function tamper(n: Normalized | null): Verdict | null {
  const G: Guard = 'tamper-guard';
  if (!n) return null;
  for (const c of n.cmds) {
    if (c.remote) continue;
    const skip = [...c.assigns].find(([k, v]) => (k === 'HUSKY' && v === '0') || (k === 'LEFTHOOK' && v === '0') || (k === 'SKIP' && v !== '') || k === 'PRE_COMMIT_ALLOW_NO_CONFIG');
    if (skip) return verdict(G, `\`${skip[0]}=${skip[1]}\` switches the commit hooks off.`, HOOKS_FIX, TAMPER_SEE);
    if (c.name !== 'git') continue;
    const g = gitArgs(c);
    if (g.config.some((kv) => /^core\.hookspath=/i.test(kv)) || (g.sub === 'config' && g.args.some((a) => /^core\.hookspath$/i.test(a)))) {
      return verdict(G, `\`${show(c)}\` points git at another hooks directory, which skips the verify hooks.`, HOOKS_FIX, TAMPER_SEE);
    }
    const noVerify = g.args.includes('--no-verify') || (g.sub === 'commit' && hasFlag(g.args, [], 'n'));
    if (noVerify && ['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'am', 'revert', 'pull'].includes(g.sub)) {
      return verdict(G, `\`${show(c)}\` skips the git hooks (--no-verify).`, HOOKS_FIX, TAMPER_SEE);
    }
  }
  return null;
}

// ---- stop-verify -----------------------------------------------------------------------------------------------------
function stopVerify(p: Payload, ctx: Context): Verdict | null {
  if (p.stopHookActive) return null;
  // The gate is for worker seats. A standing owner (agent.json kind) coordinates across many checkouts and must never sit
  // behind a 600 s check:fast on every turn; its workers still run the gate. The seat sets this in its harness env.
  if (ctx.env['SISO_SEAT_KIND'] === 'standing-owner') return null;
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: ctx.root, encoding: 'utf8' });
  if (st.status !== 0 || st.stdout.trim() === '') return null;
  const script = ctx.env['SISO_STOP_VERIFY_SCRIPT'] || 'check:fast';
  const scripts = readJson(join(ctx.root, 'package.json')).value;
  const body = isRecord(scripts) && isRecord(scripts['scripts']) ? scripts['scripts'][script] : undefined;
  if (typeof body !== 'string') return null;
  const budget = Number(ctx.env['SISO_STOP_VERIFY_TIMEOUT_MS'] ?? '300000');
  const r = spawnSync('npm', ['run', '--silent', script], {
    cwd: ctx.root, encoding: 'utf8', timeout: Number.isFinite(budget) && budget > 0 ? budget : 300000, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status === 0) return null;
  const tail = `${r.stdout ?? ''}${r.stderr ?? ''}`.trimEnd().split('\n').slice(-40).join('\n');
  const how = r.error ? `could not run (${r.error.message})` : `failed (${r.status === null ? `signal ${r.signal ?? '?'}` : `exit ${r.status}`})`;
  return verdict('stop-verify', `the work tree has changes and \`npm run ${script}\` ${how}.`, 'fix what it reports, then finish; it runs again on the next stop.', 'bin/siso-check.ts', tail);
}


// ---- block ledger ----------------------------------------------------------------------------------------------------
// Every block (and each macOS sandbox skip) appends one JSON line to a local state file, so the weekly census reads it
// instead of session transcripts:
// {ts, guard, rule, tool, shape, repo}. It holds no command text: `shape` keeps each program's name and its flag names and
// replaces every argument value with <arg>, so no token, path or secret reaches the file. The file lives in the XDG state
// directory ($SISO_GUARD_LEDGER overrides it, for tests) and never inside the repo being guarded. A write that fails is
// dropped: the ledger can never change a verdict or crash a hook.
const LEDGER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/gates\.config\.json cannot be read/, 'live-config-unreadable'], [/targets the LIVE host/, 'live-host'],
  [/sends to .* cannot rule out/, 'live-host-unresolved'],
  [/prints a container|prints process environments|prints (the whole environment|every exported|every variable)/, 'env-dump'],
  [/one-liner reads the whole environment/, 'env-dump-code'], [/secret-named variable/, 'secret-variable'], [/exists to print a credential/, 'token-printer'],
  [/would put .* in the transcript|reads \S*environ/, 'secret-read'],
  [/reads .*(env file|key file|credential|secrets? file|shell history|SSH private key|signing key|Wrangler|files like|\/proc|\.credentials)/, 'secret-read'],
  [/machine-written/, 'generated-write'],
  [/throws away uncommitted work/, 'git-reset-hard'],
  [/sweeps every agent's/, 'git-stash'], [/stages every change/, 'git-add-all'], [/commits every modified/, 'git-commit-all'],
  [/deletes untracked files/, 'git-clean'], [/discards uncommitted changes/, 'git-discard-all'], [/trunk branch/, 'git-trunk'],
  [/deletes across the whole repository|deletes everything|deletes the whole working directory|which holds the repository/, 'rm-wide'],
  [/a path the guard cannot resolve|disables rm/, 'rm-wide'],
  [/kills processes/, 'kill-by-name'], [/switches the commit hooks off/, 'hooks-env-skip'], [/another hooks directory/, 'hooks-path'],
  [/skips the git hooks/, 'no-verify'],
  [/agent sandbox/, 'sandbox-unavailable'], [/pipes a decoded or downloaded script/, 'opaque-script'], [/cannot be read \(/, 'unreadable-command'],
  [/could not be parsed/, 'unreadable-input'], [/no rule is wired/, 'unwired-guard'], [/work tree has changes/, 'stop-verify-failed'],
];
/** A stable, secret-free id for the rule that produced a block (the command text in backticks is dropped first). */
export function ruleOf(v: Verdict): string {
  const what = v.what.replace(/`[^`]*`/g, '`_`');
  return LEDGER_RULES.find(([re]) => re.test(what))?.[1] ?? 'other';
}

const SHAPE_MAX = 400;
/** One command as its program name and flag names only: every value, path and operand becomes <arg>. */
function cmdShape(c: Cmd): string {
  const prog = /^[a-z0-9][a-z0-9._+-]{0,30}$/.test(c.name) ? c.name : '<prog>';
  const parts = c.cmd.slice(1).map((a) => {
    if (/^--[a-zA-Z][a-zA-Z0-9-]{0,30}$/.test(a) || /^-[a-zA-Z]{1,3}$/.test(a)) return a;
    const long = /^(--[a-zA-Z][a-zA-Z0-9-]{0,30})=/.exec(a);
    return long ? `${long[1] ?? ''}=<arg>` : a.startsWith('-') ? '-<opt>' : '<arg>';
  });
  return [prog, ...parts].join(' ');
}
function shapeOf(p: Payload, n: Normalized | null): string {
  if (n === null) return `<${(extname(p.paths[0] ?? '') || 'file').replace(/[^.a-zA-Z0-9]/g, '').slice(0, 12)}>`;
  return n.cmds.slice(0, 8).map(cmdShape).join(' ; ').slice(0, SHAPE_MAX);
}

export interface LedgerRow {
  readonly ts: string; readonly guard: string; readonly rule: string; readonly tool: string; readonly shape: string; readonly repo: string;
}
/** Where the ledger lives: $SISO_GUARD_LEDGER, else <XDG state dir>/siso-bedrock/guard-ledger.jsonl. */
export function ledgerPath(env: Env, home: string): string {
  const override = env['SISO_GUARD_LEDGER'];
  if (override) return override;
  return join(env['XDG_STATE_HOME'] || join(home, '.local', 'state'), 'siso-bedrock', 'guard-ledger.jsonl');
}

/** Appends the rows: one per block, one per note (a rule that let a call through, such as the macOS sandbox skip); false
 *  when nothing was written (nothing to record, a path inside the repo, or a write that failed). */
function recordBlocks(denied: readonly Verdict[], p: Payload, ctx: Context, n: Normalized | null, now: Date, notes: readonly Note[] = []): boolean {
  if (denied.length === 0 && notes.length === 0) return false;
  try {
    const file = resolve(ledgerPath(ctx.env, ctx.home));
    const inside = relative(ctx.root, file);
    if (inside === '' || !(inside.startsWith('..') || isAbsolute(inside))) return false; // never inside the repo being guarded
    const shape = shapeOf(p, n);
    const repo = basename(ctx.root).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
    const row = (guard: Guard, rule: string): LedgerRow => ({ ts: now.toISOString(), guard, rule, tool: p.tool.slice(0, 30), shape, repo });
    const rows = [...denied.map((v) => row(v.guard, ruleOf(v))), ...notes.map((x) => row(x.guard, x.rule))];
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
    return true;
  } catch {
    return false; // logging fails open: a full disk or a read-only home must not turn a verdict into a crash or hide it
  }
}

// ---- entry -----------------------------------------------------------------------------------------------------------
function unreadable(guard: Guard, n: Normalized): Verdict | null {
  const see = '.agents/hooks/shell-normalize.ts';
  if (n.broken) return verdict(guard, `the command cannot be read (${n.broken}); a guard that cannot read a command blocks it.`, 'fix the quoting, or split the command so each part is plain shell.', see);
  const opaque = n.opaque[0];
  if (opaque !== undefined) return verdict(guard, `\`${opaque}\` pipes a decoded or downloaded script into a shell, which no guard can read.`, 'write the script to a file, read it, then run sh <file> so the guards check what runs.', see);
  return null;
}

// ---- agent-exec routing (opt-in) -------------------------------------------------------------------------------------
// bin/siso-agent-exec.ts runs a call with the plane read-only, secrets hidden and no network. It is the agent's choice,
// not a gate: a session launched with SISO_AGENT_SANDBOX=1 has every Bash call that runs code (an interpreter, a package
// script, a script file, eval/source) rewritten into it. Every other session runs code as typed; macOS has no bwrap, so
// the old always-on routing blocked all code there (46 of the census's 113 tamper blocks). An opted-in macOS session runs
// code as typed with one ledger row per call (sandbox-skipped-darwin); an opted-in Linux session where bwrap or prlimit
// is missing blocks the call rather than silently run it unsandboxed. Not routed: the verify entry
// points the Stop hook runs (the sandbox cannot nest: seccomp denies unshare, so bwrap tests cannot run inside it).
export const AGENT_EXEC = 'bin/siso-agent-exec.ts';
const RUNNERS = new Set(['node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node', 'python', 'python3', 'perl', 'ruby', 'php', 'sh', 'bash', 'zsh',
  'dash', 'ksh', 'npm', 'npx', 'pnpm', 'yarn', 'make', 'just', 'source', '.', 'eval', 'exec', 'xargs', 'find', 'awk', 'gawk']);
const UNBOXED = /^\s*(?:npm (?:test|run (?:verify|test:cold|check:fast))(?: --(?: [\w=:./-]+)*)?|node bin\/siso-check\.ts(?: [\w=:./-]+)*)\s*$/;
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const onPath = (bin: string, env: Env): boolean => (env['PATH'] ?? '').split(':').some((d) => d !== '' && existsSync(join(d, bin)));
/** `note`: a ledger rule for a call that ran as typed although the session asked for the sandbox (macOS has no bwrap). */
export type Route = { readonly kind: 'direct'; readonly note?: string } | { readonly kind: 'routed'; readonly command: string }
  | { readonly kind: 'blocked'; readonly verdict: Verdict };

/** How a Bash call runs: as typed, or (SISO_AGENT_SANDBOX=1) rewritten into the agent sandbox, or blocked where it cannot run. */
export function agentExecRoute(p: Payload, ctx: Context): Route {
  const command = p.command;
  if (p.tool !== 'Bash' || command === null || ctx.env['SISO_AGENT_SANDBOX'] !== '1') return { kind: 'direct' };
  if (!existsSync(join(ctx.root, AGENT_EXEC)) || UNBOXED.test(command)) return { kind: 'direct' };
  const n = normalize(command, scriptReader(ctx));
  const first = n.cmds[0];
  if (n.cmds.length === 1 && first !== undefined && first.name === 'node' && first.cmd.some((a) => a.endsWith(AGENT_EXEC))) return { kind: 'direct' };
  const runs = n.opaque.length > 0 || n.inline.length > 0 || n.cmds.some((c) => RUNNERS.has(c.name) || c.program.includes('/'));
  if (!runs) return { kind: 'direct' };
  if (ctx.platform !== 'linux') return { kind: 'direct', note: `sandbox-skipped-${ctx.platform}` };
  if (!onPath('bwrap', ctx.env) || !existsSync('/usr/bin/prlimit')) {
    return { kind: 'blocked', verdict: verdict('tamper-guard', 'this session asked for the agent sandbox (SISO_AGENT_SANDBOX=1), and bwrap + prlimit cannot run here.', 'install bubblewrap and util-linux, or run the session without SISO_AGENT_SANDBOX.', AGENT_EXEC) };
  }
  const inner = ctx.cwd === ctx.root ? command : `cd ${shq(ctx.cwd)} && ${command}`;
  return { kind: 'routed', command: `node ${shq(join(ctx.root, AGENT_EXEC))} --repo ${shq(ctx.root)} -- ${shq(inner)}` };
}

function check(guard: Rule, p: Payload, ctx: Context, n: Normalized | null): Verdict | null {
  if (guard === 'stop-verify') return stopVerify(p, ctx);
  switch (guard) {
    case 'live-and-secret-guard': return liveAndSecret(p, n, ctx);
    case 'generated-file-guard': return generated(p, n, ctx);
    case 'worktree-guard': return n ? worktree(n, ctx) : null;
    case 'tamper-guard': return tamper(n);
    default: {
      // Unreachable while Guard is the union above; a guard added without a case here blocks instead of passing.
      const unknownGuard: never = guard;
      return verdict(unknownGuard, `no rule is wired for the guard ${String(unknownGuard)}; a guard with no rule blocks.`, 'add its case to evaluate() in command-guard.ts.', '.agents/hooks/command-guard.ts');
    }
  }
}

export function evaluate(guard: Guard, p: Payload, ctx: Context): Verdict | null {
  return plane(p, ctx, guard)[0] ?? null;
}

/** All verdicts in settings order. A shell entry pins the guard list even if tool_name is missing or wrong. */
export function plane(p: Payload, ctx: Context, entry?: Guard): Verdict[] {
  return judge(p, ctx, entry).verdicts;
}

// The walls (live-and-secret-guard, tamper-guard) fail closed: a command they cannot read, or a crash, blocks. The other
// guards protect work, not secrets, so they fail open: a command they cannot read, or a throw, passes with a ledger row
// (<rule>-open, guard-error-open), and the walls still judge the same call.
const FAIL_OPEN: ReadonlySet<Guard> = new Set(['generated-file-guard', 'worktree-guard']);
interface Note { readonly guard: Guard; readonly rule: string }
interface Judged { readonly verdicts: Verdict[]; readonly n: Normalized | null; readonly notes: Note[] }

function judge(p: Payload, ctx: Context, entry?: Guard): Judged {
  const guards = entry === undefined ? (PLANE[p.tool] ?? []).flatMap(expand) : expand(entry);
  let n: Normalized | null = null;
  let crash: string | null = null;
  try {
    n = p.command !== null && entry !== 'stop-verify' && guards.length ? normalize(p.command, scriptReader(ctx)) : null;
  } catch (error) {
    crash = errMsg(error);
  }
  const verdicts: Verdict[] = [];
  const notes: Note[] = [];
  for (const g of guards) {
    const open = FAIL_OPEN.has(g);
    const u = crash !== null
      ? verdict(g, `the command cannot be read (the parser failed: ${crash}); a guard that cannot read a command blocks it.`,
        'split the command into simpler steps.', '.agents/hooks/shell-normalize.ts')
      : n ? unreadable(g, n) : null;
    if (u) {
      if (open) notes.push({ guard: g, rule: `${ruleOf(u)}-open` });
      else verdicts.push(u);
      continue;
    }
    if (!open) {
      const v = check(g, p, ctx, n);
      if (v) verdicts.push(v);
      continue;
    }
    try {
      const v = check(g, p, ctx, n);
      if (v) verdicts.push(v);
    } catch {
      notes.push({ guard: g, rule: 'guard-error-open' });
    }
  }
  return { verdicts, n, notes };
}

type Output = { code: number; stderr: string; stdout?: string };
export function runHook([name = '']: readonly string[], stdin: string, env: Env, platform: string = process.platform): Output {
  if (!isGuard(name)) return { code: 2, stderr: `BLOCKED (command-guard): unknown guard "${name}"; it fails closed.\n` +
    `Fix: use one of ${GUARDS.join(', ')}.\nSee: .agents/hooks/command-guard.ts\n` };
  const guards = expand(name);
  let payload: Payload;
  try {
    payload = parsePayload(stdin);
  } catch (error) {
    const message = `the hook input could not be parsed (${errMsg(error)}).`;
    const fix = 'the harness sends JSON on stdin; a guard that cannot read it blocks.';
    const walls = guards.filter((g) => !FAIL_OPEN.has(g));
    if (walls.length) return { code: 2, stderr: walls.map(g => format(verdict(g, message, fix, '.agents/hooks/command-guard.ts'))).join('') };
    const blank = parsePayload('{}');
    recordBlocks([], blank, loadContext(blank, env), null, new Date(), guards.map((g) => ({ guard: g, rule: 'unreadable-input-open' })));
    return { code: 0, stderr: '' };
  }
  const ctx = loadContext(payload, env, platform);
  const { verdicts: denied, n: parsed, notes: opened } = judge(payload, ctx, name);
  const route = guards.includes('tamper-guard') && !denied.some(v => v.guard === 'tamper-guard') ? agentExecRoute(payload, ctx) : null;
  if (route?.kind === 'blocked') denied.push(route.verdict);
  const notes = [...opened, ...(route?.kind === 'direct' && route.note !== undefined ? [{ guard: 'tamper-guard' as const, rule: route.note }] : [])];
  recordBlocks(denied, payload, ctx, parsed, new Date(), notes);
  if (denied.length) return { code: 2, stderr: denied.map(format).join('') };
  if (route?.kind !== 'routed') return { code: 0, stderr: '' };
  const updatedInput = { command: route.command };
  const hookSpecificOutput = { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'routed through siso-agent-exec', updatedInput };
  return { code: 0, stderr: '', stdout: `${JSON.stringify({ hookSpecificOutput })}\n` };
}

if (process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  let out: Output;
  try {
    out = runHook(process.argv.slice(2), readFileSync(0, 'utf8'), process.env);
  } catch (error) {
    out = { code: 2, stderr: `BLOCKED (command-guard): the guard crashed (${errMsg(error)}); it fails closed.\nFix: report the command; split it into simpler steps meanwhile.\nSee: .agents/hooks/command-guard.ts\n` };
  }
  if (out.stderr) process.stderr.write(out.stderr);
  if (out.stdout) process.stdout.write(out.stdout);
  process.exitCode = out.code;
}
