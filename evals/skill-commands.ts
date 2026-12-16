// skill-commands (SYS-6): the commands a SKILL.md tells an agent to run, resolved statically. In ```sh/```bash blocks and
// inline `node ...`/`npm ...` spans: `node <script>` must exist from the repo root or the skill folder, `npm run <name>`
// must be a package.json script, and the radar bench's `--runs` must be >= floors.json minRuns. A placeholder (`<file>`,
// a glob, a `$VAR` the skill never assigns) is skipped, never guessed. radarFindings runs the radar's own --check door.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseStrictJson } from '../packages/contract/contract.api.ts';

/** exists: repo-relative path test; scripts: package.json script names (null in a consumer without one: npm unchecked). */
export interface CommandContext {
  readonly exists: (rel: string) => boolean; readonly skillDir: string; readonly scripts: ReadonlySet<string> | null; readonly minRuns: number;
}
interface Tok { readonly v: string; readonly quoted: boolean }
type Line = { readonly line: number; readonly text: string };

export const RADAR_DIR = 'packages/radar';
const OPS = new Set([';', '&&', '||', '|', '&', 'do', 'then', 'else']);
const NODE_VALUE_FLAGS = new Set(['--test-name-pattern', '--test-reporter', '-r', '--require', '--import', '--input-type', '--loader']);
const NODE_INLINE = new Set(['-e', '--eval', '-p', '--print']);
const UNRESOLVED = /[$<>*?{}]/;

export function radarFindings(root: string): string[] {
  const bench = join(root, RADAR_DIR, 'bin', 'siso-radar-bench.ts');
  if (!existsSync(bench)) return ['bin/siso-radar-bench.ts missing'];
  const r = spawnSync(process.execPath, [bench, '--check', '--radar-dir', join(root, RADAR_DIR)], { encoding: 'utf8', timeout: 60_000 });
  const lines = r.status === 0 ? [] : `${r.stdout}${r.stderr}`.split('\n').map((l) => l.trim()).filter(Boolean);
  return r.status === 0 || lines.length > 0 ? lines : [`radar check exited ${String(r.status)}`];
}

const readObj = (abs: string): Record<string, unknown> | null => {
  const r = existsSync(abs) ? parseStrictJson(readFileSync(abs, 'utf8')) : null;
  return r?.ok && isRecord(r.value) ? r.value : null;
};

export function commandContext(root: string): Omit<CommandContext, 'skillDir'> {
  const pkg = readObj(join(root, 'package.json'));
  const promotion = readObj(join(root, RADAR_DIR, 'floors.json'))?.['promotion'];
  const minRuns = isRecord(promotion) && typeof promotion['minRuns'] === 'number' ? promotion['minRuns'] : 5;
  const scripts = pkg && isRecord(pkg['scripts']) ? new Set(Object.keys(pkg['scripts'])) : null;
  return { exists: (rel) => existsSync(join(root, rel)), scripts, minRuns };
}

/** Command lines with 1-based numbers: sh/bash block lines (a trailing `\` joins the next) and inline node/npm spans. */
export function commandLines(src: string): Line[] {
  const out: Line[] = [];
  let inBlock = false;
  let pending: Line | null = null;
  for (const [i, raw] of src.split('\n').entries()) {
    const fence = /^\s*```(\w*)\s*$/.exec(raw);
    if (fence) inBlock = !inBlock && (fence[1] === 'sh' || fence[1] === 'bash');
    else if (inBlock) {
      const text = raw.trimStart();
      const joined: Line = pending ? { line: pending.line, text: `${pending.text} ${text}` } : { line: i + 1, text };
      pending = text.endsWith('\\') ? { line: joined.line, text: joined.text.slice(0, -1) } : null;
      if (!pending) out.push(joined);
    } else for (const m of raw.matchAll(/`((?:node|npm) [^`]+)`/g)) out.push({ line: i + 1, text: m[1] ?? '' });
    if (!inBlock && pending) { out.push(pending); pending = null; }
  }
  return out;
}

/** Shell-ish words: quotes stripped (and remembered), a trailing `;` split off, a `#` word ends the line. */
export function words(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const bare = m[3];
    if (bare?.startsWith('#')) break;
    if (bare === undefined) out.push({ v: m[1] ?? m[2] ?? '', quoted: true });
    else if (bare.length > 1 && bare.endsWith(';')) out.push({ v: bare.slice(0, -1), quoted: false }, { v: ';', quoted: false });
    else out.push({ v: bare, quoted: false });
  }
  return out;
}

/** `$FLEET` (and `${FLEET:-$PWD}`) is the repo root; a variable the skill assigns is substituted; others stay as placeholders. */
export function expand(s: string, vars: ReadonlyMap<string, string>): string {
  return s.replace(/\$\{FLEET(?::-\$PWD)?\}\/|\$FLEET\//g, '').replace(/\$\{FLEET(?::-\$PWD)?\}|\$FLEET\b/g, '.')
    .replace(/\$\{([A-Z_]\w*)\}|\$([A-Z_]\w*)/g, (whole: string, a?: string, b?: string) => vars.get(a ?? b ?? '') ?? whole);
}

function checkNode(args: readonly Tok[], ctx: CommandContext, vars: ReadonlyMap<string, string>, say: (m: string) => void): void {
  let test = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.v ?? '';
    if (NODE_INLINE.has(a)) return;
    if (a === '--test') test = true;
    else if (NODE_VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith('-')) {
      const path = expand(a, vars).replace(/^\.\//, '');
      const found = UNRESOLVED.test(path) || ctx.exists(path) || ctx.exists(`${ctx.skillDir}/${path}`);
      if (!found) say(`\`node ${a}\` names ${path}, which exists neither from the repo root nor from ${ctx.skillDir}`);
      if (path.endsWith('siso-radar-bench.ts')) checkRuns(args.slice(i + 1), ctx.minRuns, say);
      if (!test) return;
    }
  }
}

function checkRuns(args: readonly Tok[], minRuns: number, say: (m: string) => void): void {
  for (const [i, t] of args.entries()) {
    const raw = t.v.startsWith('--runs=') ? t.v.slice(7) : t.v === '--runs' ? args[i + 1]?.v : undefined;
    const n = Number(raw);
    if (raw !== undefined && (!Number.isInteger(n) || n < minRuns)) {
      say(`the radar bench refuses \`--runs ${raw}\`: it needs an integer >= ${minRuns} (floors.json minRuns)`);
    }
  }
}

/** Every broken command a skill advertises, as `line N: why`. Pure: the caller supplies the repo facts. */
export function skillCommandFindings(src: string, ctx: CommandContext): string[] {
  const lines = commandLines(src);
  const vars = new Map<string, string>();
  for (const { text } of lines) {
    const m = /^([A-Z_][A-Z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))/.exec(text);
    if (m?.[1] !== undefined) vars.set(m[1], expand(m[2] ?? m[3] ?? m[4] ?? '', vars));
  }
  const found: string[] = [];
  for (const { line, text } of lines) {
    const toks = words(text);
    const say = (m: string): void => { found.push(`line ${line}: ${m}`); };
    for (const [i, t] of toks.entries()) {
      if (t.quoted || (t.v !== 'node' && t.v !== 'npm')) continue;
      const end = toks.findIndex((x, j) => j > i && !x.quoted && OPS.has(x.v));
      const args = toks.slice(i + 1, end < 0 ? toks.length : end);
      const [sub, name = '-'] = [args[0]?.v, args[1]?.v];
      if (t.v === 'node') checkNode(args, ctx, vars, say);
      else if ((sub === 'run' || sub === 'run-script') && !/^-|[$<>*?{}]/.test(name) && ctx.scripts && !ctx.scripts.has(name)) {
        say(`\`npm run ${name}\` names a script package.json does not define`);
      }
    }
  }
  return found;
}
