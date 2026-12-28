// What gates v2 learns of each file from one run of the engine, and which files ast-grep still has to read.
//   TZ=UTC node --test packages/gates/v2/file-pass.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { FilePassInput } from './file-pass.ts';
import { astGrepRules } from './lint-owners.ts';
import { passOver } from './pass.fixture.ts';

const good = 'id: made-up\nlanguage: typescript\nrule:\n  kind: string\n';
function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'file-pass-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('ast-grep reads what is broken and what the engine cannot vouch for; a mistake elsewhere the engine words itself', async () => {
  const { astGrep, files, worded } = await passOver({
    'clean.ts': 'export const total = 1 + 1;\n', 'src/view.tsx': 'export const View = () => <b>ok</b>;\n',
    'caught.ts': 'try { go(); } catch { }\n', 'src/effect.tsx': 'export const V = () => { useEffect(() => { go(); }, []); return <b>ok</b>; };\n',
    'broken.ts': 'export const = {{ ;\n', 'open.ts': 'export const a = 1;\n/* never closed\nconst b = a as unknown as string;\n', 'notes.md': '# hello\n',
  });
  assert.deepEqual(astGrep, ['broken.ts', 'open.ts']);
  assert.deepEqual(worded.map((w) => [w.path, w.hits.map((h) => `${h.line} ${h.ruleId} ${h.severity}`)]),
    [['caught.ts', ['1 ban-empty-catch error']], ['src/effect.tsx', ['1 v2-raw-use-effect-tsx error']]]);
  assert.equal(files.length, 7);
});

test('a rule with something the engine may not know goes to ast-grep for every file, and the line names it', async (t) => {
  const beside: [string, RegExp][] = [[`${good}rewriters:\n  - id: x\n`, /rewriters/], [good.replace('typescript', 'html'), /language "html"/]];
  // inside the rule: the engine itself refuses
  const inside: [string, RegExp][] = [
    ['nthChild: 1', /nthChild is not a word/], ['made: up', /made is not a word/],
    ['kind: made_up_kind', /no node kind made_up_kind/],
    ['pattern: { context: "a", selector: b }', /pattern given as an object/], ['matches: nobody', /matches names no util/],
    ['has: { kind: string, field: made_up }', /no field/]];
  for (const [text, why] of [...beside, ...inside.map(([r, w]) => [good.replace('kind: string', r), w] as const)]) {
    const rules = folder(t), said: string[] = [];
    writeFileSync(join(rules, 'made-up.yml'), text);
    const { astGrep, files } = await passOver({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'const b: any = 1;\n' },
      { ruleDirs: [...astGrepRules.dirs, rules], say: (l) => said.push(l) });
    assert.deepEqual([astGrep, files.length, said.length], [['a.ts', 'b.ts'], 2, 1], text);
    assert.match(said[0] ?? '', why);
    assert.match(said[0] ?? '', /^gates: ast-grep reads every file, because the engine does not know its rules: /);
  }
});

test('a message or a note with a name to fill in is ast-grep\'s to word; a dollar that is no name is not', async (t) => {
  const at = async (words: string): Promise<readonly [readonly string[], number]> => {
    const rules = folder(t);
    writeFileSync(join(rules, 'made-up.yml'), good + words);
    const files = { 'a.ts': 'export const a = "one";\n', 'b.ts': 'export const b = 1;\n' };
    const { astGrep, worded } = await passOver(files, { ruleDirs: [...astGrepRules.dirs, rules] });
    return [astGrep, worded.length];
  };
  for (const words of ['message: it says $A\n', 'message: it says $_A\n', 'message: all of $$$A\n', 'message: x\nnote: it says $A\n']) {
    assert.deepEqual(await at(words), [['a.ts'], 0], words);
  }
  assert.deepEqual(await at('message: costs $1, or ${}\n'), [[], 1]);
});

test('the clock is no business of the lowest layer; its core folders are ast-grep\'s, and tests may ask', async () => {
  const text = 'export const now = (): number => Date.now();\n';
  const layers: FilePassInput['layers'] = { order: ['base', 'app'], testsMayImportAnyLayer: true,
    packages: { 'packages/base': 'base', 'packages/contract': 'base', 'packages/app': 'app' } };
  const { files } = await passOver(Object.fromEntries(['packages/base/a.ts', 'packages/base/a.test.ts', 'packages/base/core/a.ts', 'packages/base/a-core.ts',
    'packages/base/a.core.ts', 'packages/contract/a.ts', 'packages/app/a.ts', 'other/a.ts'].map((f) => [f, text])), { layers });
  assert.deepEqual(files.filter((f) => f.jsFindings.some((x) => x.rule === 'determinism/ambient-clock')).map((f) => f.file), ['packages/base/a.ts']);
});

test('a number in prose without a source, and a waiver, are reported on their own lines', async () => {
  const { files } = await passOver({ 'a.md': '# title\n\nIt is 10x faster than before.\n',
    'b.ts': 'export const a = 1;\n\n// siso-exempt(types/explicit-any): reason="the fixture of this very test" expires=2027-01-01\nexport const b = 2;\n' });
  const [md, ts] = files;
  assert.deepEqual(md?.jsFindings.map((f) => [f.rule, f.line, f.severity, f.kind, f.see]),
    [['docs/unsourced-number', 3, 'error', 'rewrite', 'packages/scan/unsourced.ts']]);
  assert.match(md?.jsFindings[0]?.message ?? '', /10x/);
  assert.deepEqual(ts?.exemptions.map((e) => [e.rule, e.line]), [['types/explicit-any', 3]]);
});

test('a live host is found in code and settings, and not in the files whose business it is to name it', async () => {
  const text = '{ "at": "live.example.test" }\n', own = ['gates.config.json', 'siso.project.json', 'kit.lock', 'corpus/RETIRED-CLAIMS.json'];
  const { files } = await passOver(Object.fromEntries([...own, 'deploy.json', 'notes.txt'].map((f) => [f, text])), { liveHosts: ['live.example.test'] });
  assert.deepEqual(files.filter((f) => f.jsFindings.length > 0).map((f) => f.file), ['deploy.json']);
  assert.deepEqual((await passOver({ 'deploy.json': text })).files[0]?.jsFindings, []);
});

test('a number in the comment of a program is no claim of a document', async () => {
  const { files } = await passOver({ 'a.ts': '// It is 10x faster than before.\nexport const a = 1;\n' });
  assert.deepEqual(files[0]?.jsFindings, []);
});

test('money/decimal-literal skips non-money ratios like errorBudgetRatio while still catching real decimal money', async () => {
  const { files } = await passOver({
    'ratio.ts': 'export const cfg = { errorBudgetRatio: 0.001, budgetShare: 0.25, discountPercent: 12.5 };\n',
    'money.ts': 'export const order = { price: 19.99, amountCents: 100.5, budget: 50.25 };\n',
  });
  const ratio = files.find((f) => f.file === 'ratio.ts');
  const money = files.find((f) => f.file === 'money.ts');
  assert.deepEqual(ratio?.jsFindings.filter((f) => f.rule === 'money/decimal-literal'), []);
  assert.deepEqual(
    money?.jsFindings.filter((f) => f.rule === 'money/decimal-literal').map((f) => f.message),
    [
      'price holds money as a decimal (19.99).',
      'amountCents holds money as a decimal (100.5).',
      'budget holds money as a decimal (50.25).',
    ],
  );
});

test('without a listener the way back to ast-grep is said on stderr, and no folder is left behind', async (t) => {
  const dir = folder(t), tmp = folder(t), was = process.env['TMPDIR'], said: string[] = [];
  writeFileSync(join(dir, 'a.yml'), `${good}rewriters:\n  - id: x\n`);
  const write = t.mock.method(process.stderr, 'write', (line: string) => { said.push(line); return true; });
  const known = folder(t);
  writeFileSync(join(known, 'a.yml'), good);
  process.env['TMPDIR'] = tmp;
  try { for (const d of [dir, known]) await passOver({ 'a.ts': 'export const a = 1;\n' }, { ruleDirs: [d] }); }
  finally { write.mock.restore(); if (was === undefined) delete process.env['TMPDIR']; else process.env['TMPDIR'] = was; }
  assert.match(said.join(''), /^gates: ast-grep reads every file, because the engine does not know its rules: .*rewriters.*\n$/);
  assert.deepEqual(readdirSync(tmp), []);
});
