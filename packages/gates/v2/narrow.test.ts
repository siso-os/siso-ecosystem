// The engine says which files ast-grep can leave out. Every way it can be wrong or missing has to end in ast-grep reading the file.
//   TZ=UTC node --test packages/gates/v2/narrow.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { onePass } from '../../engine/index.ts';
import { cleanIn, narrow, strange, WORTH_IT } from './narrow.ts';

const kit = fileURLToPath(new URL('../../../', import.meta.url)), RULES = join(kit, 'packages/lint/ast-grep/rules');
const FILES = ['a.ts', 'b.ts', 'c.ts'];
function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'narrow-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
/** A stand-in for the engine; the shell script sees the folder of rules as $rules. */
function engine(dir: string, body: string): () => Promise<{ bin: string }> {
  const bin = join(dir, 'engine');
  writeFileSync(bin, `#!/bin/sh\nrules="\${2#--rules=}"\n${body}\n`, { mode: 0o755 });
  return () => Promise.resolve({ bin });
}

test('clean is read whole and no match; a file that was not parsed is not clean; an unknown line is refused', () => {
  const report = ['ast-grep a.ts:1 one-pass-read-typescript ', 'ast-grep b c.tsx:1 one-pass-read-tsx ', 'ast-grep b c.tsx:9 ban-empty-catch ',
    'ast-grep d.ts:1 one-pass-read-typescript ', 'parse d.ts:4 parse this file could not be read', ''].join('\n');
  assert.deepEqual([...cleanIn(report)], ['a.ts']);
  assert.throws(() => cleanIn('something else\n'), /a line it did not expect: something else/);
});

test('a few files go to ast-grep without asking the engine', async () => {
  const asked = (): Promise<never> => { throw new Error('asked'); };
  assert.deepEqual(await narrow(kit, '.', FILES, [RULES], { engine: asked }), FILES);
  const many = Array.from({ length: WORTH_IT }, (_, i) => `${String(i)}.ts`);
  await assert.rejects(narrow(kit, '.', many, [RULES], { engine: asked }), /asked/);
});

test('only what the engine vouches for is left out; it got every rule, and the folder of rules is gone after', async (t) => {
  const dir = folder(t), more = join(dir, 'more'), said: string[] = [];
  mkdirSync(join(more, 'deeper'), { recursive: true });
  const own = 'id: own-rule\nlanguage: typescript\nrule:\n  kind: string\n';
  writeFileSync(join(more, 'deeper/ban-empty-catch.yaml'), own); // the name of another rule file, further down
  const fake = engine(dir, `cat "$rules"/*.yml > '${dir}/rules'; echo "$rules" > '${dir}/where'
echo 'ast-grep a.ts:1 one-pass-read-typescript '; echo 'ast-grep b.ts:1 one-pass-read-typescript '; echo 'ast-grep b.ts:3 own-rule '; exit 1`);
  assert.deepEqual(await narrow(kit, dir, FILES, [RULES, more], { engine: fake, worthIt: 1, say: (l) => said.push(l) }), ['b.ts', 'c.ts']);
  const rules = readFileSync(join(dir, 'rules'), 'utf8');
  for (const r of ['ban-empty-catch', 'own-rule', 'one-pass-read-tsx', 'one-pass-read-typescript']) assert.ok(rules.includes(`id: ${r}\n`), r);
  assert.equal(existsSync(readFileSync(join(dir, 'where'), 'utf8').trim()), false);
  assert.deepEqual(said, []);
});

test('no engine, one that fails and one that says something odd: ast-grep reads every file, and one line says why', async (t) => {
  const dir = folder(t);
  const cases: [() => Promise<{ bin: string } | { why: string; stale: boolean }>, RegExp][] = [
    [() => Promise.resolve({ why: 'there is no build for this', stale: true }), /not used: there is no build for this$/],
    [engine(folder(t), 'echo "broken rule" >&2; exit 2'), /not used: exit 2: broken rule$/],
    [engine(folder(t), 'echo surprise'), /not used: a line it did not expect: surprise$/],
    [() => Promise.resolve({ bin: join(dir, 'nothing-here') }), /not used: spawn .* ENOENT$/],
  ];
  for (const [fake, why] of cases) {
    const said: string[] = [];
    assert.deepEqual(await narrow(kit, dir, FILES, [RULES], { engine: fake, worthIt: 1, say: (l) => said.push(l) }), FILES);
    assert.equal(said.length, 1);
    assert.match(said[0] ?? '', why);
  }
});

test('the pinned engine: planted mistakes, a broken file and one it never saw stay; what is clean is left out', async (t) => {
  const got = await onePass(kit, null);
  if (!('bin' in got)) { assert.ok(got.stale, got.why); return; } // the source is ahead of its pin: the test above is what runs then
  const repo = folder(t);
  const put = (f: string, text: string): void => { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); };
  put('clean.ts', 'export const total = 1 + 1;\n');
  put('src/view.tsx', 'export const View = () => <b>ok</b>;\n');
  put('caught.ts', 'try { go(); } catch { }\n');
  put('src/effect.tsx', 'export const V = () => { useEffect(() => { go(); }, []); return <b>ok</b>; };\n');
  put('broken.ts', 'export const = {{ ;\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  const files = ['clean.ts', 'src/view.tsx', 'caught.ts', 'src/effect.tsx', 'broken.ts', 'not-there.ts'], said: string[] = [];
  const rules = [RULES, join(kit, 'packages/gates/v2/structural')];
  const left = await narrow(kit, repo, files, rules, { engine: () => Promise.resolve(got), worthIt: 1, say: (l) => said.push(l) });
  assert.deepEqual([left, said], [['caught.ts', 'src/effect.tsx', 'broken.ts', 'not-there.ts'], []]);
});

test('a rule with something the engine may not know goes to ast-grep for every file, and the line names it', async (t) => {
  const good = 'id: made-up\nlanguage: typescript\nrule:\n  kind: string\n', repo = folder(t);
  assert.equal(strange(`# why\n${good}message: |\n  two\n  lines\n`), null);
  // beside the rule: refused here, for the engine would read past it
  const beside: [string, RegExp][] = [
    [`${good}rewriters:\n  - id: x\n`, /rewriters/], [`${good}---\n${good}`, /---/],
    [good.replace('typescript', 'html'), /language "html"/],
    [good.replace('language: typescript\n', ''), /language ""/], [`${good}files:\n  - glob: "**/*.ts"\n    caseInsensitive: true\n`, /file pattern/],
    ['{ id: x, language: typescript }\n', /id: x/], [good.replace('made-up', 'one-pass-read-tsx'), /id of its own/]];
  for (const [text, why] of beside) assert.match(strange(text) ?? 'nothing', why);
  // inside it: the engine itself refuses
  const inside: [string, RegExp][] = [
    ['nthChild: 1', /nthChild is not a word/], ['made: up', /made is not a word/],
    ['kind: made_up_kind', /no node kind made_up_kind/],
    ['pattern: { context: "a", selector: b }', /pattern given as an object/], ['matches: nobody', /matches names no util/],
    ['has: { kind: string, field: made_up }', /no field/]];
  const got = await onePass(kit, null);
  if (!('bin' in got)) assert.ok(got.stale, got.why);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  for (const [text, why] of [...beside, ...('bin' in got ? inside.map(([r, w]) => [good.replace('kind: string', r), w] as const) : [])]) {
    const rules = folder(t), said: string[] = [];
    writeFileSync(join(rules, 'made-up.yml'), text);
    const left = await narrow(kit, repo, ['a.ts'], [RULES, rules], { engine: () => Promise.resolve(got), worthIt: 1, say: (l) => said.push(l) });
    assert.deepEqual(left, ['a.ts'], text);
    assert.match(said.join('\n'), 'bin' in got ? why : /not used/);
  }
});
