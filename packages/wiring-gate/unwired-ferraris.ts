// Built is not wired: which packages does nothing use? Reads a repo's files, runs nothing, calls no model.
// Three channels per package, each with the names of what was found:
//   code   a file outside it that is no test and no command imports it (an unused importer does not count, so two orphans that import
//          each other stay orphans), or it plugs into the app foundation, or its package.json says { "siso": { "standalone": "<why>" } }
//   cli    a command in bin/, a root package.json `bin` or a script that CI does not run
//   ci     a workflow step or a `verify*` script runs it, followed through npm scripts, bin/ files and the verbs of a dispatcher
// A test is no caller: `node --test packages/x/x.test.ts` in CI shows that x works, not that anything uses it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path/posix';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type Wiring = 'WIRED' | 'CLI_ONLY_NO_CI' | 'ORPHAN_PALLET';
export interface PackageWiring {
  readonly name: string; readonly status: Wiring;
  readonly code: readonly string[]; readonly cli: readonly string[]; readonly ci: readonly string[];
}
export interface UnwiredReport {
  readonly schema: 'siso.unwired-audit/1'; readonly day: string; readonly ok: boolean;
  readonly counts: Readonly<Record<Wiring, number>>;
  readonly packages: readonly PackageWiring[]; readonly problems: readonly string[];
}
/** Every text the audit looks at, by its path from the repo's root. */
export type Texts = ReadonlyMap<string, string>;
/** A file that a workflow (`ci`) or a person (`cli`) starts. `text` is the part that runs: one verb of a dispatcher, or the whole file. */
export interface Start {
  readonly channel: 'cli' | 'ci'; readonly file: string; readonly text: string;
  /** The program that starts or imports it; absent when a command names it. */
  readonly via?: string;
}

const ALLOWLIST = 'wiring-allowlist.json';
const DAY = 86_400_000, LONGEST_DAYS = 14; // the same limit as packages/fleet/bin/wiring-audit.ts, which reads the same file
const FLOWS = '.github/workflows/', PLUG_HOST = 'bin/foundation.ts';
const SKIP = new Set(['.git', 'node_modules', '.out', 'dist', 'build', 'coverage', 'scratch', 'target', '.next', 'worktrees']);
export const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures|test-support)\/|\.(?:spec|test|fixture)\./;
const SCRIPT = /\.(?:[cm]?[jt]sx?|sh|py)$/, JS = /\.[cm]?[jt]sx?$/;
const LITERAL = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
const IMPORT = /\b(?:from|import|require)\s*\(?\s*(['"])([^'"\n]+)\1/g;
const QUOTED = /(['"`])((?:\.{0,2}\/)*[\w@-][\w@.-]*(?:\/[\w@.-]+)+)\1/g;
/** What makes a quoted path a program: a launcher on its line or the one before. A path in a list or a comparison is only data. */
const LAUNCH = /\bNODE\b|\bnode\b|\bexecPath\b|\b(?:spawn|exec|fork|run)\w*\s*\(/;
const WRAPPER = /^(?:xargs|timeout|nice|nohup|npx|sudo)$/;
const RUNNER = /^(?:node|bun|deno|tsx|ts-node|bash|sh|python3?)$/, KEYWORD = /^(?:if|then|else|elif|do|while|until|time|exec|env|!|\{)$/;

const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
const packageOf = (path: string): string | undefined => /^packages\/([^/]+)\/./.exec(path)?.[1];
const strings = (v: unknown): [string, string][] => (isRecord(v) ? Object.entries(v) : [])
  .flatMap(([k, x]): [string, string][] => typeof x === 'string' ? [[k, x]] : []);
const record = (texts: Texts, file: string): Record<string, unknown> => {
  const doc = parseJson(texts.get(file) ?? '{}');
  if (!isRecord(doc)) throw new Error(`${file} is not an object`);
  return doc;
};

/** What a workflow's steps run, one text per step; `>` joins lines as YAML does. A working directory counts as a `cd`. */
function commandsOf(workflow: string): string[] {
  const lines = workflow.split('\n'), out: string[] = [];
  for (const [i, line] of lines.entries()) {
    const m = /^(\s*(?:- +)?)(run|working-directory):\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, lead = '', key, rest = ''] = m;
    if (key === 'working-directory') { out.push(`cd ${rest}`); continue; }
    if (!/^[|>][+-]?\d*\s*(?:#.*)?$/.test(rest)) { out.push(rest.replace(/^(['"])(.*)\1$/, '$2')); continue; }
    const body = lines.slice(i + 1), end = body.findIndex((l) => l.trim() !== '' && l.search(/\S/) <= lead.length);
    out.push(body.slice(0, end < 0 ? undefined : end).join(rest.startsWith('>') ? ' ' : '\n'));
  }
  return out;
}

/** The simple commands of a shell text as words, without comments, variables set in front, and shell keywords. */
function shell(text: string): string[][] {
  return text.replace(/\\\n/g, ' ').replace(/(^|\s)#.*$/gm, '$1').split(/&&|\|\||[;|&()`\n]/).map((part) => {
    const words = part.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
    while (words.length > 0 && (/^\w+=/.test(words[0] ?? '') || KEYWORD.test(words[0] ?? ''))) words.shift();
    return words;
  }).filter((words) => words.length > 0);
}

/**
 * The part of a dispatcher that one verb runs, with the functions of the same file it calls. Without a verb it knows, a dispatcher runs
 * nothing (whoever names bin/siso.ts has not run its sixty verbs), and null means that this file is no dispatcher: it runs whole.
 */
function branch(source: string, verb: string): string | null {
  const cases = [...source.matchAll(/\bcase\s+['"]([\w:-]+)['"]\s*:|\bdefault\s*:/g)];
  const at = cases.findIndex((m) => m[1] !== undefined && m[1] === verb);
  if (at < 0) return /\bcase\s+['"][\w:-]+['"]\s*:[^\n]*['"][\w./-]*(?:bin|packages)\/[\w./-]+['"]/.test(source) ? '' : null;
  let body = '';
  for (let i = at; i < cases.length && body.trim() === ''; i++) { // `case 'a': case 'b':` share the body of the last
    body = source.slice((cases[i]?.index ?? 0) + (cases[i]?.[0].length ?? 0), cases[i + 1]?.index);
  }
  const called = new Set(Array.from(body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g), (m) => m[1]));
  return [body, ...Array.from(source.matchAll(/^(?:export )?(?:async )?function\*? ([\w$]+)[\s\S]*?^\}/gm))
    .filter((m) => called.has(m[1])).map((m) => m[0])].join('\n');
}

/** Pure: the same texts give the same rows. `names` are the folders of packages/. */
function classify(names: readonly string[], texts: Texts, onStart?: (start: Start) => void): PackageWiring[] {
  const manifest = record(texts, 'package.json'), scripts = new Map(strings(manifest['scripts'])), known = new Set(names);
  const byName = new Map(names.flatMap((name): [string, string][] => {
    const own = record(texts, `packages/${name}/package.json`)['name'];
    return typeof own === 'string' ? [[own, name]] : [];
  }));
  const self = typeof manifest['name'] === 'string' ? manifest['name'] : '';
  const aliases = new Map([...strings(manifest['imports']),
    ...strings(manifest['exports']).map(([k, v]): [string, string] => [k.replace(/^\./, self), v])]);
  const found = { code: new Map<string, Set<string>>(), cli: new Map<string, Set<string>>(), ci: new Map<string, Set<string>>() };
  const hit = (channel: keyof typeof found, path: string, by: string): void => {
    const name = packageOf(path);
    if (name !== undefined && known.has(name)) found[channel].set(name, (found[channel].get(name) ?? new Set()).add(by));
  };

  const read = new Map<string, { bare: string; imports: string[] }>();
  /** A file without its comments, and the paths it imports (a keyword inside a string or a comment imports nothing). */
  const look = (file: string): { bare: string; imports: string[] } => {
    const before = read.get(file);
    if (before) return before;
    const source = texts.get(file) ?? '';
    const bare = source.replace(LITERAL, (s) => /^\/[/*]/.test(s) ? blank(s) : s);
    const code = bare.replace(LITERAL, blank);
    const imports = Array.from(bare.matchAll(IMPORT)).filter((m) => /^[fir]/.test(code.slice(m.index))).map(([, , spec = '']) => {
      if (spec.startsWith('.')) return normalize(join(dirname(file), spec));
      const alias = aliases.get(spec), scoped = /^(?:@[^/]+\/)?[^/]+/.exec(spec)?.[0] ?? '';
      return alias === undefined ? `packages/${byName.get(scoped) ?? ''}/index.ts` : normalize(alias);
    });
    const now = { bare, imports };
    read.set(file, now);
    return now;
  };
  /** The script files a text of a program names or imports. */
  const refs = (file: string, part?: string): string[] => {
    const { bare, imports } = look(file), text = part ?? bare;
    const local = part === undefined ? imports
      : Array.from(text.matchAll(IMPORT), ([, , spec = '']) => spec.startsWith('.') ? normalize(join(dirname(file), spec)) : '');
    const lines = text.split('\n');
    const launched = lines.flatMap((line, i) => Array.from(line.matchAll(QUOTED)).filter((m) => SCRIPT.test(m[2] ?? '')).filter((m) => {
      const before = line.slice(0, m.index), held = /\bconst (\w+)(?:: \w+)? = $/.exec(before)?.[1];
      return LAUNCH.test(`${lines[i - 1] ?? ''}\n${before}`)
        || (held !== undefined && lines.some((l) => { const use = l.search(new RegExp(`\\b${held}\\b`)); return use > 0 && LAUNCH.test(l.slice(0, use)); }));
    }).map((m) => normalize(m[2] ?? '')));
    return [...local, ...launched].filter((p) => !TEST.test(p));
  };

  /** Walks everything a shell text starts. Files in packages/ end a walk: what they import is the code channel's. */
  const walk = (channel: 'cli' | 'ci', text: string, by: string, seen: Set<string>): void => {
    const start = (path: string, verb = '', via?: string): void => {
      if (TEST.test(path)) return;
      if (packageOf(path) !== undefined) {
        hit(channel, path, by);
        if (texts.has(path)) onStart?.({ channel, file: path, text: look(path).bare, ...(via === undefined ? {} : { via }) });
        return;
      }
      const source = texts.get(path);
      if (source === undefined || seen.has(`${path} ${verb}`)) return;
      seen.add(`${path} ${verb}`);
      if (!JS.test(path)) { walk(channel, source, by, seen); return; }
      const part = branch(look(path).bare, verb);
      onStart?.({ channel, file: path, text: part ?? look(path).bare, ...(via === undefined ? {} : { via }) });
      const tool = `${dirname(path)}/siso-${verb}.ts`;
      if (!part && texts.has(tool) && look(path).bare.includes('siso-${')) { start(tool, '', path); return; }
      for (const next of refs(path, part ?? undefined)) start(next, '', path);
    };
    for (const words of shell(text)) {
      const inner = WRAPPER.test(words[0] ?? '') ? words.findIndex((w) => RUNNER.test(w)) : 0; // `xargs -0 node x.ts` runs x.ts
      const [program = '', ...args] = words.slice(Math.max(inner, 0)), first = args.findIndex((w) => !w.startsWith('-'));
      if (/^(?:npm|pnpm|yarn)$/.test(program) || (program === 'node' && args[0] === '--run')) {
        const name = program === 'node' ? args[1] ?? '' : /^run(?:-script)?$/.test(args[first] ?? '') ? args[first + 1] ?? '' : args[first] ?? '';
        const script = scripts.get(name), at = args.findIndex((w) => /^(?:-w|--workspace|--prefix|-C|--filter)$/.test(w));
        if (at >= 0) hit(channel, `${normalize(args[at + 1] ?? '')}/.`, by);
        else if (script !== undefined && !seen.has(`npm ${name}`)) { seen.add(`npm ${name}`); walk(channel, script, by, seen); }
      } else if (program === 'cd') hit(channel, `${normalize(args[0] ?? '')}/.`, by);
      else if (RUNNER.test(program)) { if (first >= 0) start(normalize(args[first] ?? ''), args[first + 1]); }
      else if (program.includes('/')) start(normalize(program), args[0]);
    }
  };

  const inCi = new Set<string>(); // shared, so that a script or a file is read once; each workflow still names itself
  for (const [file, text] of texts) {
    if (file.startsWith(FLOWS)) for (const command of commandsOf(text)) walk('ci', command, basename(file), new Set());
  }
  for (const [name, script] of scripts) if (/^verify\b/.test(name)) walk('ci', script, `npm run ${name}`, inCi);
  for (const [name, path] of strings(manifest['bin'])) {
    const file = normalize(path);
    hit('cli', file, name);
    if (JS.test(file) && texts.has(file)) onStart?.({ channel: 'cli', file, text: look(file).bare });
  }
  for (const [name, script] of scripts) if (!/^verify\b/.test(name)) walk('cli', script, `npm run ${name}`, new Set());

  const edges: [string, string][] = [];
  for (const file of texts.keys()) {
    if (!JS.test(file) || TEST.test(file)) continue;
    if (file.startsWith('bin/')) { for (const path of refs(file)) hit('cli', path, file); continue; }
    const from = packageOf(file);
    for (const path of look(file).imports) {
      const to = packageOf(path);
      if (to === undefined || to === from || TEST.test(path)) continue;
      if (from === undefined) hit('code', path, file); else edges.push([from, to]);
    }
  }
  for (const name of names) {
    if (texts.has(PLUG_HOST) && texts.has(`packages/${name}/app.ts`)) hit('code', `packages/${name}/app.ts`, `${PLUG_HOST} (app.ts)`);
    const siso = record(texts, `packages/${name}/package.json`)['siso'], why = isRecord(siso) ? siso['standalone'] : undefined;
    if (typeof why === 'string' && why.trim() !== '') hit('code', `packages/${name}/.`, `declared standalone: ${why.trim()}`);
  }
  const used = new Set([...found.code.keys(), ...found.cli.keys(), ...found.ci.keys()]);
  for (const from of used) for (const [importer, to] of edges) if (importer === from) used.add(to); // a Set grows while it is read
  for (const [from, to] of edges) if (used.has(from)) hit('code', `packages/${to}/.`, `packages/${from}`);

  const list = (channel: keyof typeof found, name: string): string[] => [...found[channel].get(name) ?? []].toSorted();
  return names.toSorted().map((name) => {
    const code = list('code', name), cli = list('cli', name), ci = list('ci', name);
    return { name, status: code.length + ci.length > 0 ? 'WIRED' : cli.length > 0 ? 'CLI_ONLY_NO_CI' : 'ORPHAN_PALLET', code, cli, ci };
  });
}

/** What is wrong with one allowance on `day`, or null. No date, a bad date and a passed date all fail. */
function wrongWith(entry: unknown, day: string): string | null {
  const until = isRecord(entry) ? entry['reviewBy'] : undefined;
  if (typeof until !== 'string') return 'has no reviewBy date';
  const at = /^\d{4}-\d\d-\d\d$/.test(until) ? Date.parse(until) : Number.NaN;
  if (Number.isNaN(at) || !new Date(at).toISOString().startsWith(until)) return `reviewBy ${until} is not a date`;
  if (at < Date.parse(day)) return `expired on ${until}: wire the package or delete it`;
  return at > Date.parse(day) + LONGEST_DAYS * DAY ? `reviewBy ${until} is more than ${LONGEST_DAYS} days away` : null;
}

/** What --strict refuses: an orphan without an allowance, and an allowance that does not hold (its package may be wired by now). */
export function problemsOf(rows: readonly PackageWiring[], allow: Readonly<Record<string, unknown>>, day: string): string[] {
  const packages = Object.entries(allow).filter(([name]) => !name.includes('/')); // `package/module.ts` is wiring-audit's
  return [
    ...packages.flatMap(([name, entry]) => { const wrong = wrongWith(entry, day); return wrong === null ? [] : [`${ALLOWLIST}: ${name} ${wrong}`]; }),
    ...rows.filter((r) => r.status === 'ORPHAN_PALLET' && !packages.some(([name]) => name === r.name))
      .map((r) => `packages/${r.name}: ORPHAN_PALLET, nothing imports, offers or runs it: wire it, delete it, or date it in ${ALLOWLIST}`),
  ];
}

/** Every script, manifest and workflow of a repo, tests included. */
export function* walkFiles(root: string, dir = ''): Generator<string> {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (SKIP.has(item.name)) continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* walkFiles(root, path);
    else if (item.isFile() && (item.name === 'package.json' || SCRIPT.test(path) || (path.startsWith(FLOWS) && /\.ya?ml$/.test(path)))) yield path;
  }
}

/** The audit of the checkout at `root`. Throws when it has no packages: nothing looked at is not a pass. */
export function auditUnwired(root: string, day: string, onStart?: (start: Start) => void): UnwiredReport {
  const names = existsSync(join(root, 'packages')) ? readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !SKIP.has(d.name)).map((d) => d.name) : [];
  if (names.length === 0) throw new Error(`no packages/*/ in ${root}`);
  const texts = new Map(Array.from(walkFiles(root)).filter((f) => !TEST.test(f)).map((f) => [f, readFileSync(join(root, f), 'utf8')]));
  const allow = existsSync(join(root, ALLOWLIST)) ? parseJson(readFileSync(join(root, ALLOWLIST), 'utf8')) : {};
  if (!isRecord(allow)) throw new Error(`${ALLOWLIST} is not an object`);
  const packages = classify(names, texts, onStart), problems = problemsOf(packages, allow, day);
  const count = (status: Wiring): number => packages.filter((p) => p.status === status).length;
  return {
    schema: 'siso.unwired-audit/1', day, ok: problems.length === 0,
    counts: { WIRED: count('WIRED'), CLI_ONLY_NO_CI: count('CLI_ONLY_NO_CI'), ORPHAN_PALLET: count('ORPHAN_PALLET') }, packages, problems,
  };
}

const cell = (by: readonly string[]): string => by.length === 0 ? '-' : `${by.slice(0, 2).join(', ')}${by.length > 2 ? ` +${by.length - 2}` : ''}`;
/** Worst first, so that a long table starts with what needs work. */
export function toMarkdown(report: UnwiredReport): string {
  const order: readonly Wiring[] = ['ORPHAN_PALLET', 'CLI_ONLY_NO_CI', 'WIRED'];
  const rows = order.flatMap((status) => report.packages.filter((p) => p.status === status));
  return [
    `${report.packages.length} packages on ${report.day}: ${order.map((s) => `${report.counts[s]} ${s}`).join(', ')}`, '',
    '| Package | Status | Code callers | CLI doors | CI runs |', '|---|---|---|---|---|',
    ...rows.map((p) => `| ${p.name} | ${p.status} | ${cell(p.code)} | ${cell(p.cli)} | ${cell(p.ci)} |`),
    ...report.problems.length === 0 ? [] : ['', ...report.problems.map((p) => `- ${p}`)], '',
  ].join('\n');
}
