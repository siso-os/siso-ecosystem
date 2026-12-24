// The judge of narrow.ts: a match the engine misses is seen by nobody, so plain ast-grep over everything has to agree with it, line by
// line, on this tree and on a thousand planted mistakes in odd places. It runs wherever every test runs, so in each certification too.
//   JUDGE_TREE=<another checkout> node --test packages/gates/v2/narrow-judge.test.ts     plants into the files of that tree
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { onePass } from '../../engine/index.ts';
import { astGrepRules, resolveBin } from './lint-owners.ts';
import { cleanIn, engineReport } from './narrow.ts';

const kit = fileURLToPath(new URL('../../../', import.meta.url)), TREE = process.env['JUDGE_TREE'] ?? kit;
const CASES = join(kit, 'packages/lint/ast-grep/rule-tests');
const codeOf = (repo: string): string[] => execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0')
  .filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && existsSync(join(repo, f)));

function astGrep(repo: string, files: readonly string[]): Set<string> {
  const rows = new Set<string>();
  for (let i = 0; i < files.length; i += 2000) {
    const r = spawnSync(resolveBin(kit, 'ast-grep'), ['scan', '-c', astGrepRules.config, '--json=compact', '--', ...files.slice(i, i + 2000)],
      { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 30 });
    const list = parseJson(r.stdout);
    assert.ok(Array.isArray(list), r.stderr);
    for (const m of list) {
      assert.ok(isRecord(m) && isRecord(m['range']) && isRecord(m['range']['start']));
      rows.add(`${String(m['file'])}:${String(Number(m['range']['start']['line']) + 1)} ${String(m['ruleId'])}`);
    }
  }
  return rows;
}
/** Both over the whole tree. Where the engine could not read a file it says so and ast-grep reads it: those have nothing to compare. */
async function both(repo: string, bin: string | null): Promise<{ plain: Set<string>; unread: Set<string>; clean: Set<string> }> {
  const report = bin === null ? '' : await engineReport(repo, bin, astGrepRules.dirs), files = codeOf(repo), plain = astGrep(repo, files);
  const lines = report.split('\n').filter(Boolean), clean = cleanIn(report);
  const told = lines.map((l) => /^(\S+) (.+:\d+) (\S+) /.exec(l)).filter((m) => m !== null);
  const unread = new Set(told.filter((m) => m[1] === 'parse').map((m) => (m[2] ?? '').replace(/:\d+$/, '')));
  const seen = new Set(told.filter((m) => m[3]?.startsWith('one-pass-read-')).map((m) => (m[2] ?? '').replace(/:\d+$/, '')));
  const own = (row: string): boolean => { const f = row.replace(/:\d+ \S+$/, ''); return seen.has(f) && !unread.has(f); };
  assert.deepEqual([...plain].filter((r) => clean.has(r.replace(/:\d+ \S+$/, ''))), [], 'a file was left out and has a match');
  const engine = new Set(told.filter((m) => m[1] === 'ast-grep').map((m) => `${m[2] ?? ''} ${m[3] ?? ''}`));
  assert.deepEqual([...plain].filter((r) => own(r) && !engine.has(r)), [], 'ast-grep has matches that the engine missed');
  return { plain, unread, clean }; // one the engine has alone costs ast-grep a file to read, no more
}
async function binary(t: TestContext): Promise<string | null> {
  const got = await onePass(kit, null);
  if ('bin' in got) return got.bin;
  assert.ok(got.stale, got.why); // the source is ahead of its pin: nothing uses the engine until it is released
  t.diagnostic(got.why);
  return null;
}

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
  'with CRLF': ['ts', (f, b) => `${f}\n${b}\n`.replaceAll(/\r?\n/g, '\r\n')],
  'after a BOM': ['ts', (f, b) => `\uFEFF${b}\n${f}`],
  'on a very long line': ['ts', (_, b) => `const long = '${'x'.repeat(120_000)}'; ${wrapped(b)}; /* ${'y'.repeat(120_000)} */ ${wrapped(b)};\n`],
};

test('this tree: plain ast-grep over every file says what the engine says', async (t) => {
  const bin = await binary(t);
  const { plain, unread, clean } = await both(TREE, bin);
  t.diagnostic(`${String(plain.size)} matches, ${String(clean.size)} files left out, ${String(unread.size)} the engine could not read`);
  assert.ok(bin === null ? clean.size === 0 : clean.size > 1000, String(clean.size));
});

test('a thousand planted mistakes, every rule, in odd places: none is missed', async (t) => {
  const bin = await binary(t);
  const repo = mkdtempSync(join(tmpdir(), 'narrow-judge-')), all = mistakes(), planted = new Map<string, { rule: string; place: string }>();
  t.after(() => { rmSync(repo, { recursive: true, force: true }); });
  const hosts = codeOf(TREE).filter((f) => /(?<!\.test)\.ts$/.test(f)).map((f) => join(TREE, f));
  let seed = 1224;
  const next = (n: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
  for (const [place, [ext, put]] of Object.entries(PLACES)) for (const { rule, text } of all) {
    // a path that every rule with a `files:` list covers; one rule leaves scripts out
    const file = `planted/core/${rule === 'v3-dynamic-regex-redos' ? 'src' : 'bin'}/csv-export-${String(planted.size)}.${ext}`, host = readFileSync(hosts[next(hosts.length)] ?? '', 'utf8');
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), put(host, text, next(10_000)));
    planted.set(file, { rule, place });
  }
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  const { plain, unread } = await both(repo, bin);
  const found = [...planted].filter(([f, p]) => [...plain].some((r) => r.startsWith(`${f}:`) && r.endsWith(` ${p.rule}`)));
  const by = (list: readonly string[]): Record<string, number> =>
    Object.fromEntries(Object.keys(PLACES).map((p) => [p, list.filter((f) => planted.get(f)?.place === p).length]));
  t.diagnostic(`${String(planted.size)} planted, ast-grep finds ${String(found.length)}: ${JSON.stringify(by(found.map(([f]) => f)))}`);
  t.diagnostic(`left to ast-grep, for the engine could not read them: ${JSON.stringify(by([...unread]))}`);
  assert.ok(found.length >= 1000, String(found.length));
  assert.deepEqual([...new Set(all.map((m) => m.rule))].filter((r) => !found.some(([, p]) => p.rule === r)), []);
});
