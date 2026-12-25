// The judge of the engine: a match it misses is seen by nobody, so plain ast-grep and oxlint over everything have to agree with it, line
// by line, on this tree and on a thousand planted mistakes in odd places. It runs wherever every test runs, so in each certification too.
//   JUDGE_TREE=<another checkout> node --test packages/gates/v2/engine-judge.test.ts     plants into the files of that tree
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { onePass } from '../../engine/index.ts';
import { passFiles } from './file-pass.ts';
import { astGrepRules, lintOwnersSplit, resolveBin } from './lint-owners.ts';
import { ruleFolder } from './rule-folder.ts';
import { lostIn } from './sg-door.ts';
import type { Finding } from './types.ts';

const kit = fileURLToPath(new URL('../../../', import.meta.url)), TREE = process.env['JUDGE_TREE'] ?? kit;
const CASES = join(kit, 'packages/lint/ast-grep/rule-tests');
const codeOf = (repo: string): string[] => execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0')
  .filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && existsSync(join(repo, f)));

interface SpawnResult { readonly status: number | null; readonly stdout: string; readonly stderr: string }
function spawnOut(cmd: string, args: readonly string[], cwd: string): Promise<SpawnResult> {
  return new Promise((res, rej) => {
    const child = spawn(cmd, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', rej);
    child.on('close', (status) => { res({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
  });
}

async function astGrep(repo: string, files: readonly string[]): Promise<Set<string>> {
  const chunks: string[][] = [];
  for (let i = 0; i < files.length; i += 2000) chunks.push(files.slice(i, i + 2000));
  const perChunk = await mapBounded(chunks, 2, async (chunk) => {
    const r = await spawnOut(resolveBin(kit, 'ast-grep'), ['scan', '-c', astGrepRules.config, '--json=compact', '--', ...chunk], repo);
    const list = parseJson(r.stdout);
    assert.ok(Array.isArray(list), r.stderr);
    const rows: string[] = [];
    for (const m of list) {
      assert.ok(isRecord(m) && isRecord(m['range']) && isRecord(m['range']['start']));
      rows.push(`${String(m['file'])}:${String(Number(m['range']['start']['line']) + 1)} ${String(m['ruleId'])}`);
    }
    return rows;
  });
  return new Set(perChunk.flat());
}
const execute = promisify(execFile);
/** Every match of the engine by itself, a line each; it leaves with 1 when it has any. */
async function engineReport(repo: string): Promise<string> {
  const got = await onePass(kit, null), rules = ruleFolder(astGrepRules.dirs);
  assert.ok('bin' in got && 'dir' in rules, JSON.stringify([got, rules]));
  try { return (await execute(got.bin, ['check', `--rules=${rules.dir}`], { cwd: repo, maxBuffer: 1 << 30 })).stdout; }
  catch (e) {
    assert.ok(isRecord(e) && e['code'] === 1 && typeof e['stdout'] === 'string', String(e));
    return e['stdout'];
  } finally { rules.done(); }
}
interface Judged {
  readonly plain: Set<string>; readonly unread: Set<string>; readonly clean: Set<string>;
  readonly ox: readonly Finding[]; readonly oxClean: Set<string>; readonly alone: readonly string[]; readonly engine: Set<string>;
}
/** The rows of one list that the other has not, each as often as it is there. */
function beyond(list: readonly string[], other: readonly string[]): string[] {
  const left = [...other];
  return list.filter((row) => { const at = left.indexOf(row); if (at >= 0) left.splice(at, 1); return at < 0; });
}
/** Both over the whole tree. Where the engine could not read a file it says so and ast-grep reads it: those have nothing to compare. */
async function both(repo: string, about: (file: string) => string = String): Promise<Judged> {
  const files = codeOf(repo);
  const [rawEngine, asked, plain, { v2: ox }] = await Promise.all([
    engineReport(repo),
    passFiles({ repo, files, today: '2026-12-24', liveHosts: [], layers: null, ruleDirs: astGrepRules.dirs }),
    astGrep(repo, files),
    lintOwnersSplit(repo, { astGrep: [], oxlint: files }),
  ]);
  const told = rawEngine.split('\n').map((l) => /^(\S+) (.+):(\d+) (\S+) /.exec(l)).filter((m) => m !== null);
  const without = (list: readonly string[]): Set<string> => { const left = new Set(list); return new Set(files.filter((f) => !left.has(f))); };
  const clean = without(asked.astGrep), oxClean = without(asked.oxlint), fileOf = (row: string): string => row.replace(/:\d+ \S+$/, '');
  // What the engine says in ast-grep's place is what ast-grep says, word for word and none less. It may say more only where ast-grep's
  // parser lost its way in the file: packages/edg/prover.ts with a retry loop behind it is one, and ast-grep does not see the loop.
  const rows = async (list: { readonly astGrep: readonly string[]; readonly worded: typeof asked.worded }): Promise<string[]> => {
    const { v2, kit: rest } = await lintOwnersSplit(repo, { ...list, oxlint: [] });
    return [...v2, ...rest].map((f) => JSON.stringify(f)).toSorted();
  };
  const [byTool, byEngine] = await Promise.all([rows({ astGrep: [...clean], worded: [] }), rows({ astGrep: [], worded: asked.worded })]);
  const alone = beyond(byEngine, byTool), less = beyond(byTool, byEngine);
  const nameOf = (row: string): string => { const f = parseJson(row); return isRecord(f) ? String(f['file']) : ''; };
  const dim = lostIn(resolveBin(kit, 'ast-grep'), repo, [...new Set([...alone, ...less].map(nameOf))]);
  /** The files of these rows, each with both answers: what a red has to say to whoever looks for the reason. */
  type Rows = readonly string[];
  const answers = (title: string, off: Rows, fileIn: (row: string) => string, engineSaid: Rows, toolSaid: Rows): string =>
    [title, ...[...new Set(off.map(fileIn))].slice(0, 20).flatMap((f) => [about(f),
      ...([['the engine', engineSaid], ['ast-grep', toolSaid]] as const).flatMap(([who, list]) => {
        const own = list.filter((r) => fileIn(r) === f);
        return own.length === 0 ? [`  ${who} says nothing`] : own.slice(0, 10).map((r) => `  ${who}: ${r.slice(0, 260)}`);
      })])].join('\n');
  const lineless = (row: string): string => row.replace(/"line":\d+/, '');
  // There it can also take many lines for one match, and so miss the comment that silences it: how often it names a rule is no measure.
  const ours = new Set(byEngine.map(lineless)), elsewhere = less.filter((r) => dim.has(nameOf(r)) && !ours.has(lineless(r)));
  const unsaid = [...less.filter((r) => !dim.has(nameOf(r))), ...elsewhere], extra = alone.filter((r) => !dim.has(nameOf(r)));
  const said = (title: string, off: readonly string[]): string => answers(title, off, nameOf, byEngine, byTool);
  assert.equal(unsaid.length, 0, said('ast-grep has findings that the engine did not say in its place', unsaid));
  assert.equal(extra.length, 0, said('the engine has findings that ast-grep has not, in a file ast-grep reads well', extra));
  assert.deepEqual(ox.filter((f) => oxClean.has(f.file)), [], 'oxlint was not asked about a file with a finding');
  const unread = new Set(told.filter((m) => m[1] === 'parse').map((m) => m[2] ?? ''));
  const seen = new Set(told.filter((m) => m[4]?.startsWith('one-pass-read-')).map((m) => m[2] ?? ''));
  const engine = new Set(told.filter((m) => m[1] === 'ast-grep').map((m) => `${m[2] ?? ''}:${m[3] ?? ''} ${m[4] ?? ''}`));
  const own = (f: string): boolean => seen.has(f) && !unread.has(f);
  // ast-grep loses its way in a few files the engine reads well, and names another line: then the engine has one line there that it has not.
  const kindOf = (row: string): string => row.replace(/:\d+ (\S+)$/, ' $1'), more = [...engine].filter((r) => !plain.has(r)).map(kindOf);
  const missed = [...plain].filter((r) => {
    if (!own(fileOf(r)) || engine.has(r)) return false;
    const at = more.indexOf(kindOf(r));
    if (at >= 0) more.splice(at, 1);
    return at < 0;
  });
  // Where it lost its way it also calls a comment unused that silences the mistake it does not see.
  const idle = (row: string): boolean => row.endsWith(' unused-suppression'), named = new Set([...engine].map(kindOf));
  const blind = lostIn(resolveBin(kit, 'ast-grep'), repo, [...new Set(missed.map(fileOf))]);
  const unseen = missed.filter((r) => !(blind.has(fileOf(r)) && (idle(r) || named.has(kindOf(r)))));
  assert.equal(unseen.length, 0, answers('ast-grep has matches that the engine missed', unseen, fileOf, [...engine], [...plain]));
  return { plain, unread, clean, ox, oxClean, alone, engine }; // one the engine has alone costs ast-grep a file to read, no more
}

/** A mistake for each rule that is oxlint's, as these gates name it. */
const OX: readonly (readonly [rule: string, text: string])[] = [
  ['types/explicit-any', 'const loose: any = 1;'], ['types/explicit-any', 'function cast(v: unknown): Map<string, any[]> { return v as never; }'],
  ['types/non-null', 'const sure = made.get("a")!;'], ['types/non-null', 'made!.run();'], ['types/non-null', 'made.a![0]!.b = 1;'],
  ['async/executor-return', 'const p = new Promise<number>((resolve) => resolve(1));'],
  ['async/executor-return', 'const p = new Promise(function (resolve) { return resolve(1); });'],
  ['async/then-without-catch', 'made().then(() => 1);'], ['async/then-without-catch', 'Promise.all([made()]);'],
  ['types/ts-suppression', `${['// @ts', 'ignore'].join('-')}\nconst z: number = 1;`], ['types/ts-suppression', `/* ${['@ts', 'nocheck'].join('-')} */`],
  ['types/ts-suppression', `${['// @ts', 'expect-error'].join('-')}\nconst z: number = 1;`],
  ['types/switch-no-default', 'switch (made) { case 1: made(); break; }'],
];
/** The examples of the rule tests, each a mistake its rule has to find. */
function mistakes(): { rule: string; text: string }[] {
  const out = [{ rule: 'gates-banned-type', text: 'export type Banned = Function;' }];
  for (const f of readdirSync(CASES).filter((n) => n.endsWith('-test.yml'))) {
    const yml = readFileSync(join(CASES, f), 'utf8').split(/^invalid:$/m)[1] ?? '', list = yml.split('\n').filter((l) => l.startsWith('  - '));
    assert.ok(list.length > 0, f);
    for (const l of list) {
      const v = l.slice(4).trim(), text = v.startsWith('"') ? parseJson(v) : v.startsWith("'") ? v.slice(1, -1).replaceAll("''", "'") : v;
      assert.ok(typeof text === 'string' && !/^[|>]/.test(text), `${f}: ${l}`);
      out.push({ rule: f.replace(/-test\.yml$/, ''), text });
    }
  }
  return out;
}
const wrapped = (bad: string): string => `(() => {\n${bad}\n})()`;
/** Where a mistake can sit: the ending of the file and its text, from an ordinary file and the mistake. */
const PLACES: Readonly<Record<string, readonly [ext: string, place: (file: string, bad: string, at: number) => string]>> = {
  'at the end': ['ts', (f, b) => `${f}\n${b}\n`],
  'at the end of a tsx': ['tsx', (f, b) => `${f}\n${b}\n`],
  'at the end of an mjs': ['mjs', (f, b) => `${f}\n${b}\n`],
  'on some line': ['ts', (f, b, at) => { const l = f.split('\n'); return l.toSpliced(at % (l.length + 1), 0, b).join('\n'); }],
  'in JSX': ['tsx', (_, b) => `export const V = () => <a onClick={() => {\n${b}\n}}>{${wrapped(b)}}</a>;\n`],
  'in a template': ['ts', (f, b) => `${f}\nconst text = \`a \${${wrapped(b)}} b \${\`\${${wrapped(b)}}\`}\`;\n`],
  'in a decorator': ['ts', (f, b) => `${f}\n@made({ by: () => {\n${b}\n} })\nclass Decorated { @here() run() {\n${b}\n} }\n`],
  'in a class field': ['ts', (f, b) => `${f}\nclass Fielded { static made = ${wrapped(b)}; #own = ${wrapped(b)}; }\n`],
  'after a syntax error': ['ts', (f, b) => `const = ) ;\n${b}\n${f}\n${b}\n`],
  'before a comment that never ends': ['ts', (f, b) => `${b}\n${f}\n${b}\n/* open\n${b}\n`],
  'after a comment that never ends': ['ts', (f, b) => `${f}\n/* open\n${b}\n`],
  'with CRLF': ['ts', (f, b) => `${f}\n${b}\n`.replaceAll(/\r?\n/g, '\r\n')],
  'after a BOM': ['ts', (f, b) => `\uFEFF${b}\n${f}`],
  'under a comment that silences all': ['ts', (f, b) => `${f}\n// ast-grep-ignore\n${b}\n${b}\n`],
  'under a comment that silences others': ['ts', (f, b) => `${f}\n// ast-grep-ignore: no-such-rule, v2-double-cast\n${b}\n${b} // ast-grep-ignore\n`],
  'on a very long line': ['ts', (_, b) => `const long = '${'x'.repeat(120_000)}'; ${wrapped(b)}; /* ${'y'.repeat(120_000)} */ ${wrapped(b)};\n`],
};
/** A file ast-grep's parser is lost in from end to end, for a name: no other tool can judge the engine there, so the plant itself does. */
const LOST = 'export function f(using?: string): object {\n  return { ...(using === undefined ? {} : { using }) };\n}\n';
/** Files whose last line ast-grep reads on from, for want of a semicolon, and marks no ERROR: it does not see a plant that starts with `[`. */
const OPEN = ['export const f = (a: string): string[] => { return [a] }\n', 'export const x = { a: 1 } as const\n', 'let i = 0\ni++\n'];
/** Which of the files a case is planted into: the one that draws the lowest number with it. So a new file takes only the cases it wins itself,
 *  about two of them, and nobody is red for a mistake of ast-grep's that their new file only dealt to somebody else's case. */
function hostsOf(paths: readonly string[]): (key: string) => string {
  const of = (text: string): number => createHash('sha256').update(text).digest().readInt32LE();
  const drawn = paths.map((p) => [p, of(p)] as const);
  return (key) => {
    const own = of(key);
    let best = '', lowest = Infinity;
    for (const [p, n] of drawn) {
      let x = Math.imul(n ^ own, 0x9E37_79B1);
      x = Math.imul(x ^ (x >>> 15), 0x85EB_CA77);
      x = (x ^ (x >>> 13)) >>> 0;
      if (x < lowest) [best, lowest] = [p, x];
    }
    return best;
  };
}
/** What a case is, for its draw: never how many came before it. */
const keyOf = (seed: string, place: string, m: { rule: string; text: string }): string => [seed, place, m.rule, m.text].join('\0');
const blank = (host: string): string => host.replaceAll(/[^\r\n]+/g, '//');

describe('engine-judge', { concurrency: true }, () => {
test('this tree: plain ast-grep and oxlint over every file say what the engine says', async (t) => {
  const { plain, unread, clean, ox, oxClean } = await both(TREE);
  t.diagnostic(`${String(plain.size)} matches, ${String(clean.size)} files left out, ${String(unread.size)} the engine could not read`);
  t.diagnostic(`oxlint: ${String(ox.length)} findings, ${String(oxClean.size)} files left out`);
  assert.ok(clean.size > 1000 && oxClean.size > 1000, `${String(clean.size)} ${String(oxClean.size)}`);
});

test('PLANTED: one new file takes a handful of the cases for itself, and no other case gets another host', () => {
  const hosts = codeOf(TREE).filter((f) => /(?<!\.test)\.ts$/.test(f)), old = hostsOf(hosts);
  const keys = Object.keys(PLACES).flatMap((place) => [...mistakes(), ...OX.map(([rule, text]) => ({ rule, text }))].map((m) => keyOf('', place, m)));
  assert.ok(new Set(keys).size >= 1900, String(new Set(keys).size));
  const before = keys.map(old), taken: number[] = [];
  for (let i = 0; i < 40; i++) {
    const file = `packages/new/file-${String(i)}.ts`, now = keys.map(hostsOf([...hosts, file])), moved = now.filter((f, at) => f !== before[at]);
    assert.deepEqual(moved.filter((f) => f !== file), []);
    assert.ok(moved.length <= 12, `${file} took ${String(moved.length)}`);
    taken.push(moved.length);
  }
  assert.ok(taken.some((n) => n > 0), 'a new file is a host too');
  const each = new Map<string, number>();
  for (const f of before) each.set(f, (each.get(f) ?? 0) + 1);
  const most = Math.max(...each.values());
  const used = each.size;
  assert.ok(used > hosts.length / 2 && most <= 16, `${String(used)} of ${String(hosts.length)} hosts, one with ${String(most)}`);
});

test('a thousand planted mistakes, every rule, in odd places: none is missed', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'engine-judge-')), all = [...mistakes(), ...OX.map(([rule, text]) => ({ rule, text }))];
  const planted = new Map<string, { rule: string; place: string; from: string }>(), twins = new Map<string, string>();
  t.after(() => { rmSync(repo, { recursive: true, force: true }); });
  const hosts = codeOf(TREE).filter((f) => /(?<!\.test)\.ts$/.test(f)), hostFor = hostsOf(hosts), seed = process.env['JUDGE_SEED'];
  const plant = (host: string, place: string, { rule, text }: { rule: string; text: string }, at: number, dark: boolean, from: string): void => {
    const [ext, put] = PLACES[place] ?? assert.fail(place);
    // a path that every rule with a `files:` list covers
    const file = `planted/core/server/bin/csv-export-${String(planted.size)}.${ext}`, twin = file.replace('planted/', 'planted/twin/');
    // The same mistake at the same line under a file of empty comments. "On some line" may be inside a string, where it is none.
    const texts = dark && place !== 'on some line' ? [[file, host], [twin, blank(host)]] as const : [[file, host]] as const;
    for (const [f, h] of texts) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), put(h, text, at));
    }
    if (texts.length === 2) twins.set(twin, file);
    planted.set(file, { rule, place, from: `${JSON.stringify(text)} ${place}, in ${from}` });
  };
  // JUDGE_SEED=<number> looks for more: which files of this tree are such ones takes a scan of its own. The run in each certification
  // plants "at the end" into LOST alone; the other places end in the same way.
  const wide = seed !== undefined, dark = wide ? lostIn(resolveBin(kit, 'ast-grep'), TREE, hosts) : new Set<string>();
  for (const place of Object.keys(PLACES).filter((p) => wide || p !== 'at the end')) for (const m of all) {
    const key = keyOf(seed ?? '', place, m), f = hostFor(key);
    plant(readFileSync(join(TREE, f), 'utf8'), place, m, createHash('sha256').update(`line\0${key}`).digest().readUInt32LE() % 10_000, dark.has(f), f);
  }
  for (const m of all) plant(LOST, 'at the end', m, 0, true, 'LOST');
  for (const place of Object.keys(PLACES)) plant(LOST, place, { rule: 'v2-raw-use-effect-tsx', text: 'React.useEffect(() => {});' }, 0, true, 'LOST');
  const roles = { rule: 'v2-role-list', text: "['admin', 'staff'].includes(u.role);" };
  for (const host of OPEN) for (const place of ['at the end', 'with CRLF']) plant(host, place, roles, 0, true, JSON.stringify(host));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  // The door for any `ast-grep scan` says the same as ast-grep by itself, on all of it.
  const scan = ['scan', '-c', join(kit, 'sgconfig.yml'), '--report-style', 'short', 'planted'];
  const [itself, door, { plain, unread, ox, alone, engine }] = await Promise.all([
    spawnOut(resolveBin(kit, 'ast-grep'), scan, repo),
    spawnOut(process.execPath, [join(kit, 'packages/gates/bin/siso-ast-grep.ts'), ...scan], repo),
    both(repo, (f) => `${twins.get(f) ?? f}: ${planted.get(twins.get(f) ?? f)?.from ?? ''}`),
  ]);
  const own = / \(found by the engine: ast-grep's parser misreads this file\)$/, lines = (s: string): string[] => s.split('\n').toSorted();
  assert.match(door.stderr, /^siso-ast-grep: \d+ of \d+ file\(s\) for ast-grep to read\n/);
  assert.deepEqual([door.status, lines(door.stdout).filter((l) => !own.test(l))], [1, lines(itself.stdout)]);
  // A file that is no TypeScript at all is not the engine's to read: it goes to ast-grep, and tsc is red for it.
  const due = [...plain].flatMap((r) => {
    const twin = r.replace(/:\d+ \S+$/, ''), f = twins.get(twin);
    return f === undefined || unread.has(f) ? [] : [f + r.slice(twin.length)];
  });
  t.diagnostic(`plants to name where ast-grep's parser is lost: ${String(due.length)}`);
  assert.ok(due.length >= 100, String(due.length));
  assert.deepEqual(due.filter((r) => !engine.has(r)), [], 'the engine does not name the line of a plant where ast-grep is lost');
  const hits = new Set([...[...plain].map((r) => r.replace(/:\d+ /, ' ')), ...ox.map((f) => `${f.file} ${f.rule}`)]);
  const found = [...planted].filter(([f, p]) => hits.has(`${f} ${p.rule}`));
  const by = (list: readonly string[]): Record<string, number> =>
    Object.fromEntries(Object.keys(PLACES).map((p) => [p, list.filter((f) => planted.get(f)?.place === p).length]));
  t.diagnostic(`${String(planted.size)} planted, plain ast-grep and oxlint find ${String(found.length)}: ${JSON.stringify(by(found.map(([f]) => f)))}`);
  t.diagnostic(`the engine alone, where ast-grep's parser lost its way: ${String(alone.length)}`);
  t.diagnostic(`left to ast-grep, for the engine could not read them: ${JSON.stringify(by([...unread]))}`);
  assert.ok(found.length >= 1000, String(found.length));
  assert.deepEqual([...new Set(all.map((m) => m.rule))].filter((r) => !found.some(([, p]) => p.rule === r)), []);
});
});
