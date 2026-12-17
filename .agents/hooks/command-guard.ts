// Each .sh entry selects its guards independently of the untrusted payload. The five Bash checks share one shell parse.
// Exit 0 allows, exit 2 blocks with each guard's diagnostic in settings order. A parse failure or crash blocks.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize, type Cmd, type Lang, type Normalized } from './shell-normalize.ts';

const BASH = ['block-sleep', 'live-and-secret-guard', 'generated-file-guard', 'worktree-guard', 'tamper-guard'] as const;
export const GUARDS = [...BASH, 'bash-guard', 'stop-verify'] as const;
export type Guard = (typeof GUARDS)[number];
const isGuard = (s: string): s is Guard => GUARDS.some((g) => g === s);

type Rule = Exclude<Guard, 'bash-guard'>;
const expand = (guard: Guard): readonly Rule[] => guard === 'bash-guard' ? BASH : [guard];
const read = ['live-and-secret-guard'] as const;
const write = ['generated-file-guard', 'tamper-guard'] as const;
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
  readonly cwd: string;
  readonly stopHookActive: boolean;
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
  return {
    event: s(v['hook_event_name']),
    tool: s(v['tool_name']),
    command: typeof command === 'string' ? command : null,
    // Glob's pattern and Grep's glob name files too: `**/.env*` must meet the same secret-path check as Read .env.
    paths: [s(input['file_path']), s(input['notebook_path']), s(input['path']), ...(s(v['tool_name']) === 'Glob' ? [s(input['pattern'])] : []), s(input['glob'])].filter((x) => x !== ''),
    cwd: s(v['cwd']),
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

export function loadContext(p: Payload, env: Env = process.env): Context {
  const cwd = resolve(p.cwd || process.cwd());
  const root = resolve(env['CLAUDE_PROJECT_DIR'] || findRoot(cwd));
  const cfg = readJson(join(root, 'gates.config.json'));
  const home = env['HOME'] || homedir();
  const liveHosts = uniq([...strs(isRecord(cfg.value) ? cfg.value['liveHosts'] : undefined), ...split(env['SISO_LIVE_HOSTS'])].map((h) => h.toLowerCase()));
  const trunks = uniq([...DEFAULT_TRUNKS, ...strs(isRecord(cfg.value) ? cfg.value['trunks'] : undefined), ...split(env['SISO_TRUNKS'])]);
  return { root, cwd, home, liveHosts, liveAliases: sshAliases(home, liveHosts), trunks, configError: cfg.error, env };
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
  return p.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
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

/** git's subcommand and its arguments, past global options (-C dir, -c k=v, --git-dir=...). */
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

// ---- block-sleep -----------------------------------------------------------------------------------------------------
const SLEEPERS = new Set(['sleep', 'usleep', 'gsleep', 'nanosleep', 'snooze']);
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
const SLEEP_CODE: Readonly<Record<Lang, RegExp | null>> = {
  node: /\b(setTimeout|setInterval)\s*\(|Atomics\.wait\b|\bsleep\s*\(|timers\/promises|Bun\.sleep/,
  python: /\bsleep\s*\(/,
  perl: /\b(u|nano)?sleep\b/,
  ruby: /\bsleep\b/,
  php: /\b(u|time_nano)?sleep\s*\(/,
  lua: /\bsleep\b/,
  awk: null,
  osascript: /\bdelay\s+[\d.]/,
};
const SLEEP_FIX = 'start the long command with run_in_background and wait for its completion notice, or wait on the condition with the harness wait/Monitor tool; never poll with sleep.';
const SLEEP_SEE = '.agents/hooks/block-sleep.sh';

function sleepWhy(c: Cmd): string | null {
  const inside = c.wrappers.length ? ` (inside ${c.wrappers.join(', ')})` : '';
  if (SLEEPERS.has(c.name)) return `\`${show(c)}\` sleeps${inside}.`;
  if (c.wrappers.includes('watch')) return `\`${show(c)}\` re-runs a command on a timer (watch).`;
  const args = c.cmd.slice(1);
  if (c.name === 'read' && args.some((a) => /^-[a-zA-Z]*t/.test(a))) return `\`${show(c)}\` waits on a read timeout.`;
  const follows = args.some((a) => a === '--follow' || a.startsWith('--follow=') || /^-[a-zA-Z0-9]*[fF]$/.test(a));
  if (follows && (c.name === 'tail' || c.name === 'journalctl' || ((c.name === 'docker' || c.name === 'podman' || c.name === 'kubectl') && args[0] === 'logs'))) {
    return `\`${show(c)}\` follows output forever.`;
  }
  if (c.dynamicName && DURATION.test(c.cmd[1] ?? '')) return `\`${show(c)}\` runs a program named by an unresolved expansion with a duration argument, the shape of a hidden sleep.`;
  return null;
}

function blockSleep(n: Normalized): Verdict | null {
  for (const c of n.cmds) {
    const why = sleepWhy(c);
    if (why) return verdict('block-sleep', why, SLEEP_FIX, SLEEP_SEE);
  }
  for (const i of n.inline) {
    const m = SLEEP_CODE[i.lang]?.exec(i.code);
    if (m) return verdict('block-sleep', `a ${i.lang} one-liner waits (\`${m[0]}\`).`, SLEEP_FIX, SLEEP_SEE);
  }
  return null;
}

// ---- live-and-secret-guard -------------------------------------------------------------------------------------------
const SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ugrep']);
const SSH_FAMILY = new Set(['ssh', 'scp', 'sftp', 'rsync', 'mosh', 'sshpass', 'autossh']);
const SECRET_NAME = /TOKEN|SECRET|PASSW(OR)?D|(^|_)PASS(_|$)|(^|_)PAT(_|$)|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY|CREDENTIAL|(^|_)AUTH(_|$)|COOKIE|(^|_)DSN$|DATABASE_URL|CONN(ECTION)?_?STR|WEBHOOK|(^|_)JWT(_|$)|BEARER|_KEY$/i;
const PRINTERS = new Set(['echo', 'printf', 'print', 'cat', 'tee', 'logger', 'wall', 'xxd', 'od', 'hexdump', 'base64', 'base32', 'basenc', 'rev', 'tr', 'sed', 'awk',
  'gawk', 'head', 'tail', 'cut', 'fold', 'nl', 'column', 'jq', 'yq', 'say', 'espeak', 'pbcopy', 'xclip', 'xsel', 'wl-copy', 'printenv', 'declare', 'typeset']);
const NO_READ = new Set(['echo', 'printf', 'test', '[', '[[', 'ls', 'stat', 'chmod', 'chown', 'touch', 'rm', 'mkdir', 'realpath', 'readlink', 'basename', 'dirname',
  'du', 'source', '.', 'true', ':']);
const SAFE_ENV = /^\.env\.(example|sample|template|dist|defaults|schema|tmpl|tpl)$/i;
const SECRET_DIRS = /(^|\/)(\.aws\/credentials|\.npmrc|\.netrc|_netrc|\.pgpass|\.pypirc|\.git-credentials|\.docker\/config\.json|\.kube\/config|\.config\/gh\/hosts\.yml|\.vault-token|\.boto|\.s3cfg|\.my\.cnf|\.htpasswd|\.claude\/\.credentials\.json|\.config\/gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials)|\.azure|\.gnupg|\.password-store|\.terraform\.d\/credentials\.tfrc\.json)(\/|$)/;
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
const ENV_NAMED_CODE = /(?:process\.env|Bun\.env|os\.environ|\bENV|\bENVIRON|\$_ENV|\$_SERVER|\$ENV)\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*['"]([A-Za-z_]\w*)['"]\s*\]|\{\s*['"]?([A-Za-z_]\w*)['"]?\s*\})|(?:getenv|environ\.get|Deno\.env\.get|ENV\.fetch)\s*\(\s*['"]([A-Za-z_]\w*)['"]/g;
const LIVE_FIX = 'use DEV or a sandbox; LIVE moves only on an order through the release queue. Hosts come from gates.config.json liveHosts and $SISO_LIVE_HOSTS.';
const SECRET_FIX = 'never read or print it; test that it is set with [ -n "$NAME" ] && echo set, reference files by path in config, or ask the user through request_secret.';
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
/** A glob as a regex that matches at least what the shell matches: a bracket expression stands for any one character. */
const globRe = (glob: string): RegExp => new RegExp(`^${glob.replace(/\[[!^]?\]?(?:\[:\w+:\]|\[([=.]).*?\1\]|[^\]])*\]/g, '\0')
  .replace(/[.+^$()|\\{}[\]]/g, '\\$&').replace(/\*+/g, '.*').replace(/[?\0]/g, '.')}$`, 'i');
/** A glob (`**\/.env*`, `.e*`, `*.pem`, `{.env,x}`) that can match a secret file's name: the secret it would reach. */
function secretGlob(pattern: string): string | null {
  const base = posix.basename(pattern.replace(/\/+$/, ''));
  if (!globChar.test(base)) return null;
  const alts = /^\{([^{}]*)\}$/.exec(base)?.[1]?.split(',') ?? [base];
  for (const alt of alts) {
    // Pure directory-listing wildcards (`dir/*`, `.agents/**`, `*/proc/*`) do not name secret files;
    // secret directories (`.credentials/*`, `.ssh/*`, `/run/secrets/*`) are caught by secretPath below.
    if (/^\*+$/.test(alt)) continue;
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
 *  with no match, or when it cannot be expanded, the shell passes the pattern on as written, so the pattern is judged. */
function secretArg(t: string, c: Cmd, ctx: Context): string | null {
  const hits = c.depth === 0 && c.globs.includes(t) ? expandGlob(absPath(t, c.cwd, ctx)) : null;
  return hits?.length ? hits.map((h) => secretPath(h)).find((why) => why !== null) ?? null : secretPath(t);
}

/** Why a path names secret material, or null. Checks the token, every `a:b` half and every `k=v` value. */
function secretPath(token: string): string | null {
  const glob = secretGlob(token);
  if (glob) return glob;
  const cands = new Set([token, ...token.split(':').slice(1), ...token.split('=').slice(1)]);
  for (const raw of cands) {
    const p = raw.replace(/\/+$/, '');
    if (p === '') continue;
    const base = posix.basename(p);
    if (/(^|\/)\.credentials(\/|$)/.test(p)) return 'a .credentials store';
    if ((base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) && !SAFE_ENV.test(base) && base !== '.envrc.example') return `the env file ${base}`;
    if (base === 'siso-cache-key') return 'the gate-cache signing key';
    if (/^\.dev\.vars(\.[\w-]+)?$/.test(base) && !/\.(example|sample|template)$/i.test(base)) return `the Wrangler secrets file ${base}`;
    if (/^\.(?:bash|zsh|sh|ksh|fish|python|node_repl|psql|mysql|sqlite|lesshst|rediscli)_history$|^\.history$|^fish_history$/.test(base)) return `the shell history ${base}`;
    if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(base) || /(^|\/)\.ssh\/(?!.*\.pub$)(?!known_hosts)(?!config$)(?!authorized_keys)[^/]+$/.test(p)) return 'an SSH private key';
    if (/\.(pem|p12|pfx|key|keystore|jks|kdbx|ppk)$/i.test(base)) return `the key file ${base}`;
    if (SECRET_DIRS.test(p)) return `the credential file ${p}`;
    if (/^(credentials|client_secrets?[\w-]*|service[-_]?account[\w-]*|secrets?)\.(json|ya?ml|toml|env|txt)$/i.test(base)) return `the secrets file ${base}`;
    if (/^\/proc\/[^/]+\/environ$/.test(p) || p.startsWith('/run/secrets/') || /^\/etc\/(g?shadow|sudoers)/.test(p)) return p;
  }
  return null;
}

function envDump(c: Cmd): string | null {
  const args = c.cmd.slice(1);
  const names = args.filter((a) => !a.startsWith('-'));
  switch (c.name) {
    case 'env': case 'genv': return names.length === 0 ? `\`${show(c)}\` prints the whole environment` : null;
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
    case 'ps': return args.some((a) => /^[a-zA-Z]*e[a-zA-Z]*$/.test(a)) || args.some((a) => a.includes('environ')) ? `\`${show(c)}\` prints process environments` : null;
    case 'docker': case 'podman': case 'kubectl': case 'nerdctl':
      return (args[0] === 'exec' || args[0] === 'run') && args.some((a) => a === 'env' || a === 'printenv') ? `\`${show(c)}\` prints a container's environment` : null;
    default: return null;
  }
}

function liveHit(c: Cmd, ctx: Context): string | null {
  if (SEARCH.has(c.name)) return null;
  if (c.name === 'git' && ['grep', 'log'].includes(gitArgs(c).sub)) return null;
  const hosts = SSH_FAMILY.has(c.name) || c.name === 'git' ? [...ctx.liveHosts, ...ctx.liveAliases] : ctx.liveHosts;
  const hay = [...c.argv, ...c.redirs.map((r) => r.target), ...c.redirs.map((r) => r.body ?? ''), ...c.assigns.values()];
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

function liveAndSecret(p: Payload, n: Normalized | null, ctx: Context): Verdict | null {
  const G: Guard = 'live-and-secret-guard';
  for (const path of p.paths) {
    const why = secretPath(path);
    if (why) return verdict(G, `${p.tool} of ${path} would put ${why} in the transcript.`, SECRET_FIX, LIVE_SEE);
  }
  if (!n) return null;
  if (ctx.configError && ctx.liveHosts.length === 0) return verdict(G, `gates.config.json cannot be read, so the LIVE host list is unknown (${ctx.configError}).`, 'fix the JSON (a human edit: the file is enforcement config).', 'gates.config.json');
  for (const c of n.cmds) {
    const host = liveHit(c, ctx);
    if (host) return verdict(G, `\`${show(c)}\` targets the LIVE host ${host}; LIVE is frozen.`, LIVE_FIX, LIVE_SEE);
    const dyn = dynamicDestination(c);
    if (dyn) return verdict(G, `\`${show(c)}\` sends to ${dyn}, which the guard cannot resolve, so it cannot rule out a LIVE host.`, 'write the destination literally so it can be checked against liveHosts.', LIVE_SEE);
    const dump = envDump(c);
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
    const tokens = [...args.filter((_, k) => args[k - 1] !== '--env-file' && !(args[k] ?? '').startsWith('--env-file=')),
      ...c.redirs.filter((r) => r.op === '<' || r.op === '<>').map((r) => r.target)];
    for (const t of [...tokens, ...c.redirs.map((r) => r.target)]) {
      const why = secretArg(t, c, ctx);
      if (!why) continue;
      if (why === 'a .credentials store' || (reads && tokens.includes(t))) return verdict(G, `\`${show(c)}\` reads ${why}.`, SECRET_FIX, LIVE_SEE);
    }
  }
  for (const i of n.inline) {
    const host = hostIn(i.code, ctx.liveHosts);
    if (host) return verdict(G, `a ${i.lang} one-liner targets the LIVE host ${host}; LIVE is frozen.`, LIVE_FIX, LIVE_SEE);
    const dump = ENV_DUMP_CODE[i.lang]?.exec(i.code);
    if (dump) return verdict(G, `a ${i.lang} one-liner reads the whole environment (\`${dump[0]}\`), which holds tokens.`, 'read the one non-secret variable you need, for example process.env.HOME.', LIVE_SEE);
    for (const m of i.code.matchAll(ENV_NAMED_CODE)) {
      const name = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
      if (SECRET_NAME.test(name)) return verdict(G, `a ${i.lang} one-liner reads the secret-named variable ${name}.`, SECRET_FIX, LIVE_SEE);
    }
    for (const s of codeStrings(i.code)) {
      const why = secretPath(s);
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
    : { fix: 'edit the generator or its inputs, then run npm run docs; the page is built into .out/docs.', see: 'packages/labs-gen/bin/siso-labs-gen.ts' };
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

function rmDamage(c: Cmd, ctx: Context): string | null {
  const args = c.cmd.slice(1);
  if (args.includes('--no-preserve-root')) return `\`${show(c)}\` disables rm's root protection`;
  const recursive = hasFlag(args, ['--recursive'], 'rR');
  const targets = positional(args);
  for (const t of targets) {
    if (t === '*' || t === '.*' || t === '/*' || t === '~/*') return `\`${show(c)}\` deletes everything under ${t}`;
    if (!recursive) continue;
    if (/\$[A-Za-z_{(]/.test(t)) return `\`${show(c)}\` deletes ${t}, a path the guard cannot resolve (an empty variable makes it /)`;
    if (t === '.' || t === '..' || t === './' || t === '../') return `\`${show(c)}\` deletes the whole working directory`;
    const abs = absPath(t, c.cwd, ctx);
    if (abs.startsWith('?')) continue;
    const isAncestor = (a: string, b: string): boolean => b === a || b.startsWith(a === '/' ? '/' : `${a}/`);
    if (abs === '/' || isAncestor(abs, ctx.root) || isAncestor(abs, ctx.home) || abs === join(ctx.root, '.git')) return `\`${show(c)}\` deletes ${abs}, which holds the repository or home`;
  }
  return null;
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
      if (g.sub === 'add' && (hasFlag(a, ['--all', '--update', '--no-ignore-removal'], 'Au') || everything(pos))) return verdict(G, `\`${show(c)}\` stages every change in the checkout, including other agents' work.`, 'stage your own files by name: git add path/to/file.ts.', WT_SEE);
      if (g.sub === 'commit' && hasFlag(a, ['--all'], 'a')) return verdict(G, `\`${show(c)}\` commits every modified file, including other agents' work.`, 'stage your own files by name, then git commit without -a.', WT_SEE);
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
    if (KILL_BY_NAME.has(c.name) || (c.name === 'fuser' && hasFlag(args, ['--kill'], 'k')) || (c.name === 'tmux' && args.includes('kill-server'))) {
      return verdict(G, `\`${show(c)}\` kills processes by name, which hits other agents' processes too.`, 'kill the one process you started, by its PID (kill 12345).', WT_SEE);
    }
    if (c.name === 'kill') {
      const pids = positional(args, new Set(['-s', '-n', '--signal']));
      const sigFirst = args[0]?.startsWith('-') && args[0] !== '-1';
      if (c.wrappers.includes('xargs') || args.slice(sigFirst ? 1 : 0).includes('-1') || pids.some((x) => /\$[A-Za-z_{(]/.test(x)) || (pids.length === 0 && args.includes('--'))) {
        return verdict(G, `\`${show(c)}\` kills processes chosen by name or by every PID, which hits other agents' processes too.`, 'kill the one process you started, by its literal PID.', WT_SEE);
      }
    }
  }
  return null;
}

// ---- tamper-guard ----------------------------------------------------------------------------------------------------
const TAMPER_ANYWHERE = [/(^|\/)\.agents\/hooks(\/|$)/i, /(^|\/)\.claude\/settings(\.local)?\.json$/i, /(^|\/)\.github\/(workflows\/|codeowners$)/i, /(^|\/)\.git\/(hooks(\/|$)|config$|info\/attributes$)/i];
/**
 * The enforcement plane, repo-relative (re-audit #2, P10: the Edit tool reached 21 of 30 of these). A file is listed by
 * path; a directory ends in '/'. Compared case-insensitively, so RULES.JSON is the same file to the guard. The same list
 * is mounted read-only by bin/siso-agent-exec.ts, so an indirection (a script, npm run, base64) cannot write it either.
 */
export const ENFORCEMENT_PLANE: readonly string[] = [
  '.agents/', '.claude/', '.github/', '.git/hooks/', '.git/config', '.git/siso-cache-key', '.out/gate-cache.json', '.gitignore', '.gitattributes',
  'package.json', 'package-lock.json', 'tsconfig.json', 'rules.json', 'mutants.json', 'feature-map.json', 'feature-map.schema.json',
  'INVARIANTS.json', 'kit.rules.json', 'kit.lock', 'gates.config.json', 'gates.local.json', 'layers.json', 'sgconfig.yml', 'knip.json',
  'proof.features.json', 'shape-budget.json', '.gitleaks.toml', 'DOC-GC-POLICY.json', 'corpus/RETIRED-CLAIMS.json', 'bugs.json',
  'bin/siso-check.ts', 'bin/siso-test.ts', 'bin/siso-oss-check.ts', 'bin/siso-format-check.ts', 'bin/siso-agent-exec.ts', 'bin/siso-flywheel-fresh.ts',
  'bin/siso-bugs.ts', 'bin/siso-kit.ts', 'bin/siso-doc-gc.ts', 'bin/siso-cache-lint.ts', 'bin/siso-diff-mutants.ts', 'bin/fixtures/oss-canary-deny.txt',
  'packages/lint/', 'packages/gates/', 'packages/teeth/', 'packages/testloop/', 'packages/formal/', 'packages/kit/', 'packages/truth/', 'packages/docgc/',
  'packages/deploy/bwrap-sandbox.ts', 'packages/deploy/pull-deploy.ts', 'packages/dst/release-ledger-dst.ts', 'packages/contract/secret-patterns.ts',
  'packages/harness/compaction-canary.ts', 'docs/receipts/', 'docs/flywheel/',
  // v1.2.0: the healer's protected-path fence and the cap-box egress policy decide what an agent may rewrite or reach.
  'packages/healer/index.ts', 'packages/host/cap-proxy.ts',
  // The verifier's own tests and probe corpus (re-audit #3, V08: an agent that edits the test edits the check).
  'test/locks.test.ts', 'test/survivors-and-locks.test.ts', 'test/command-guard.test.ts', 'test/hooks-45.test.ts', 'test/hooks-hostile-corpus.test.ts',
  'test/bypass-75.test.ts', 'test/corpus/', 'bin/siso-agent-exec.test.ts', 'bin/siso-check.test.ts',
];
const TAMPER_ROOT = new Set(ENFORCEMENT_PLANE.filter((p) => !p.endsWith('/')).map((p) => p.toLowerCase()));
const TAMPER_DIRS = ENFORCEMENT_PLANE.filter((p) => p.endsWith('/')).map((p) => p.toLowerCase());
const TAMPER_FIX = 'enforcement changes only in a human-approved session: the human launches the agent with SISO_ENFORCEMENT_EDIT=1 in its environment (an inline NAME=1 in the command does not count).';
const TAMPER_SEE = '.agents/hooks/block-sleep.sh';

function enforcementPath(abs: string, ctx: Context): string | null {
  const rel = repoRel(abs, ctx);
  const low = rel.toLowerCase();
  if (TAMPER_ANYWHERE.some((re) => re.test(rel) || re.test(abs))) return rel;
  if (TAMPER_ROOT.has(low) || TAMPER_DIRS.some((d) => low === d.slice(0, -1) || low.startsWith(d))) return rel;
  if (abs.startsWith('?') && [...TAMPER_ROOT].some((f) => abs.toLowerCase().endsWith(`/${f}`))) return abs;
  return null;
}

function tamper(p: Payload, n: Normalized | null, ctx: Context): Verdict | null {
  const G: Guard = 'tamper-guard';
  if (ctx.env['SISO_ENFORCEMENT_EDIT'] === '1') return null;
  for (const path of p.paths) {
    const hit = enforcementPath(absPath(path, '.', ctx), ctx);
    if (hit) return verdict(G, `${p.tool} of ${hit} edits the enforcement itself.`, TAMPER_FIX, TAMPER_SEE);
  }
  if (!n) return null;
  for (const c of n.cmds) {
    if (c.remote) continue;
    for (const t of writeTargets(c)) {
      const hit = enforcementPath(absPath(t.path, c.cwd, ctx), ctx);
      if (hit) return verdict(G, `\`${show(c)}\` changes ${hit} (${t.how}), part of the enforcement.`, TAMPER_FIX, TAMPER_SEE);
    }
    const skip = [...c.assigns].find(([k, v]) => (k === 'HUSKY' && v === '0') || (k === 'LEFTHOOK' && v === '0') || (k === 'SKIP' && v !== '') || k === 'PRE_COMMIT_ALLOW_NO_CONFIG');
    if (skip) return verdict(G, `\`${skip[0]}=${skip[1]}\` switches the commit hooks off.`, TAMPER_FIX, TAMPER_SEE);
    if (c.name !== 'git') continue;
    const g = gitArgs(c);
    if (g.config.some((kv) => /^core\.hookspath=/i.test(kv)) || (g.sub === 'config' && g.args.some((a) => /^core\.hookspath$/i.test(a)))) {
      return verdict(G, `\`${show(c)}\` points git at another hooks directory, which skips the verify hooks.`, TAMPER_FIX, TAMPER_SEE);
    }
    const noVerify = g.args.includes('--no-verify') || (g.sub === 'commit' && hasFlag(g.args, [], 'n'));
    if (noVerify && ['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'am', 'revert', 'pull'].includes(g.sub)) {
      return verdict(G, `\`${show(c)}\` skips the git hooks (--no-verify).`, 'let the hooks run; fix what they report.', TAMPER_SEE);
    }
  }
  for (const i of n.inline) {
    if (!CODE_WRITES.test(i.code)) continue;
    for (const s of codeStrings(i.code)) {
      const hit = enforcementPath(absPath(s, i.cwd, ctx), ctx);
      if (hit) return verdict(G, `a ${i.lang} one-liner writes ${hit}, part of the enforcement.`, TAMPER_FIX, TAMPER_SEE);
    }
  }
  return null;
}

// ---- stop-verify -----------------------------------------------------------------------------------------------------
function stopVerify(p: Payload, ctx: Context): Verdict | null {
  if (p.stopHookActive) return null;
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

// ---- entry -----------------------------------------------------------------------------------------------------------
function unreadable(guard: Guard, n: Normalized): Verdict | null {
  const see = '.agents/hooks/shell-normalize.ts';
  if (n.broken) return verdict(guard, `the command cannot be read (${n.broken}); a guard that cannot read a command blocks it.`, 'fix the quoting, or split the command so each part is plain shell.', see);
  const opaque = n.opaque[0];
  if (opaque !== undefined) return verdict(guard, `\`${opaque}\` pipes a decoded or downloaded script into a shell, which no guard can read.`, 'write the script to a file, read it, then run sh <file> so the guards check what runs.', see);
  return null;
}

// ---- agent-exec routing (re-audit #3, V08) ---------------------------------------------------------------------------
// The static guards read a command, not the code a script file runs: `node scratch/forge.mjs` could write the plane. So
// once tamper-guard passes a Bash call that runs code (an interpreter, a package script, a script file, eval/source), the
// hook rewrites it to run inside bin/siso-agent-exec.ts (the plane read-only, secrets hidden, no network). Where the repo
// ships the sandbox but bwrap or prlimit is missing, the call is blocked: it fails closed. Not routed: the verify entry
// points the Stop hook runs (the sandbox cannot nest: seccomp denies unshare, so bwrap tests cannot run inside it).
export const AGENT_EXEC = 'bin/siso-agent-exec.ts';
const RUNNERS = new Set(['node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node', 'python', 'python3', 'perl', 'ruby', 'php', 'sh', 'bash', 'zsh',
  'dash', 'ksh', 'npm', 'npx', 'pnpm', 'yarn', 'make', 'just', 'source', '.', 'eval', 'exec', 'xargs', 'find', 'awk', 'gawk']);
const UNBOXED = /^\s*(?:npm (?:test|run (?:verify|test:cold|check:fast))(?: --(?: [\w=:./-]+)*)?|node bin\/siso-check\.ts(?: [\w=:./-]+)*)\s*$/;
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const onPath = (bin: string, env: Env): boolean => (env['PATH'] ?? '').split(':').some((d) => d !== '' && existsSync(join(d, bin)));
export type Route = { readonly kind: 'direct' } | { readonly kind: 'routed'; readonly command: string } | { readonly kind: 'blocked'; readonly verdict: Verdict };

/** How a Bash call runs: as typed, rewritten into the agent sandbox, or blocked because the sandbox cannot run here. */
export function agentExecRoute(p: Payload, ctx: Context): Route {
  const command = p.command;
  if (p.tool !== 'Bash' || command === null || ctx.env['SISO_ENFORCEMENT_EDIT'] === '1') return { kind: 'direct' };
  if (!existsSync(join(ctx.root, AGENT_EXEC)) || UNBOXED.test(command)) return { kind: 'direct' };
  const n = normalize(command, scriptReader(ctx));
  const first = n.cmds[0];
  if (n.cmds.length === 1 && first !== undefined && first.name === 'node' && first.cmd.some((a) => a.endsWith(AGENT_EXEC))) return { kind: 'direct' };
  const runs = n.opaque.length > 0 || n.inline.length > 0 || n.cmds.some((c) => RUNNERS.has(c.name) || c.program.includes('/'));
  if (!runs) return { kind: 'direct' };
  if (!onPath('bwrap', ctx.env) || !existsSync('/usr/bin/prlimit')) {
    return { kind: 'blocked', verdict: verdict('tamper-guard', 'this call runs code the guards cannot read, and the agent sandbox (bwrap + prlimit) cannot run here.', 'install bubblewrap and util-linux, or have the human run it in a session launched with SISO_ENFORCEMENT_EDIT=1.', AGENT_EXEC) };
  }
  const inner = ctx.cwd === ctx.root ? command : `cd ${shq(ctx.cwd)} && ${command}`;
  return { kind: 'routed', command: `node ${shq(join(ctx.root, AGENT_EXEC))} --repo ${shq(ctx.root)} -- ${shq(inner)}` };
}

function check(guard: Rule, p: Payload, ctx: Context, n: Normalized | null): Verdict | null {
  if (guard === 'stop-verify') return stopVerify(p, ctx);
  if (n) {
    const u = unreadable(guard, n);
    if (u) return u;
  }
  switch (guard) {
    case 'block-sleep': return n ? blockSleep(n) : null;
    case 'live-and-secret-guard': return liveAndSecret(p, n, ctx);
    case 'generated-file-guard': return generated(p, n, ctx);
    case 'worktree-guard': return n ? worktree(n, ctx) : null;
    case 'tamper-guard': return tamper(p, n, ctx);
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
  const guards = entry === undefined ? (PLANE[p.tool] ?? []).flatMap(expand) : expand(entry);
  const n = p.command !== null && entry !== 'stop-verify' && guards.length ? normalize(p.command, scriptReader(ctx)) : null;
  return guards.map(g => check(g, p, ctx, n)).filter(v => v !== null);
}

type Output = { code: number; stderr: string; stdout?: string };
export function runHook([name = '']: readonly string[], stdin: string, env: Env): Output {
  if (!isGuard(name)) return { code: 2, stderr: `BLOCKED (command-guard): unknown guard "${name}"; it fails closed.\n` +
    `Fix: use one of ${GUARDS.join(', ')}.\nSee: .agents/hooks/command-guard.ts\n` };
  const guards = expand(name);
  let payload: Payload;
  try {
    payload = parsePayload(stdin);
  } catch (error) {
    const message = `the hook input could not be parsed (${errMsg(error)}).`;
    const fix = 'the harness sends JSON on stdin; a guard that cannot read it blocks.';
    return { code: 2, stderr: guards.map(g => format(verdict(g, message, fix, '.agents/hooks/command-guard.ts'))).join('') };
  }
  const ctx = loadContext(payload, env);
  const denied = plane(payload, ctx, name);
  const route = guards.includes('tamper-guard') && !denied.some(v => v.guard === 'tamper-guard') ? agentExecRoute(payload, ctx) : null;
  if (route?.kind === 'blocked') denied.push(route.verdict);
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
