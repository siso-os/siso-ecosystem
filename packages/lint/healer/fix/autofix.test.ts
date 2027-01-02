// packages/lint/healer/fix: every rewrite is shown firing on its exact shape and holding still on the lookalikes that would change
// behaviour (aliases, discarded results, sparse arrays, strings, comments, shadowed names); the tree runner is shown
// dry-running without a write, applying atomically, reaching a fixed point, and refusing a file that moved under it.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { applyEdits, mask, matchBracket, planFixes } from './autofix.core.ts';
import type { RuleId } from './autofix.core.ts';
import { runAutofix, sourceFiles, writeAtomic } from './autofix.ts';

const fix = (src: string, file = 'src/a.ts', rules?: readonly RuleId[]): string =>
  applyEdits(src, planFixes(file, src, rules ? new Set(rules) : undefined).edits);
const SORT: readonly RuleId[] = ['v3-mutating-array-sort'];
const GUARD: readonly RuleId[] = ['v3-symlink-main-guard'];
const LOG: readonly RuleId[] = ['no-console'];

describe('mask: the lexer that keeps lookalikes out of reach', () => {
  test('strings, comments, template text and regex bodies blank to the same length; code and delimiters stay', () => {
    const src = "const s = 'a.sort()'; // [1].sort()\nconst t = `x${[2, 1].length}y`; const r = /\\[1\\]\\.sort/g; /* z */";
    const m = mask(src);
    assert.equal(m.length, src.length);
    assert.equal(m.split('\n').length, src.split('\n').length);
    assert.ok(!m.includes('a.sort') && !m.includes('[1].sort') && !m.includes('z */'));
    assert.ok(m.includes('${[2, 1].length}'), m);
    assert.ok(m.includes("const s = '"));
  });
  test('a nested template inside a substitution and a division after a call both lex', () => {
    const m = mask('const a = `${f(`in ${b}`)}` + x() / 2 / y;');
    assert.ok(m.includes('x() / 2 / y'), m);
    assert.ok(m.includes('${b}'), m);
  });
  test('matchBracket pairs forward and backward and refuses a mismatch', () => {
    assert.equal(matchBracket('f([a], {b})', 1), 10);
    assert.equal(matchBracket('f([a], {b})', 10), 1);
    assert.equal(matchBracket('f([a)', 1), -1);
  });
});

describe('v3-mutating-array-sort', () => {
  test('a fresh dense literal whose result is used becomes toSorted / toReversed', () => {
    assert.equal(fix('const v: number[] = [...[3, 1, 2]].sort().reverse();\n', 'src/a.ts', SORT), 'const v: number[] = [...[3, 1, 2]].toSorted().reverse();\n');
    assert.equal(fix('const v = [b, a].sort((x, y) => x - y);', 'src/a.ts', SORT), 'const v = [b, a].toSorted((x, y) => x - y);');
    assert.equal(fix('use([2, 1].reverse());', 'src/a.ts', SORT), 'use([2, 1].toReversed());');
    assert.equal(fix('const f = () => [2, 1].sort();', 'src/a.ts', SORT), 'const f = () => [2, 1].toSorted();');
    assert.equal(fix('function g() { return [2, 1].sort(); }', 'src/a.ts', SORT), 'function g() { return [2, 1].toSorted(); }');
    assert.equal(fix('[2, 1].sort().map(String);', 'src/a.ts', SORT), '[2, 1].toSorted().map(String);');
  });
  test('aliases, discarded results, sparse arrays, indexing and lookalikes stay byte-identical', () => {
    const src = [
      'const a = [2, 1]; const alias = a; const sorted = a.sort(); a.reverse();',
      '[2, 1].sort(); const sparse = [, 1].reverse(); const holes = [1, , 2].sort();',
      'const text = "[2, 1].sort()"; // [3, 1].reverse()',
      'const row = grid[0].sort(); const call = f()[1].sort(); const r = [2, 1].reverse(x);',
    ].join('\n');
    assert.deepEqual(planFixes('src/a.ts', src, new Set(SORT)).edits, []);
  });
  test('a primitive-literal local returned at once is fixed; an escaped one keeps its identity', () => {
    assert.equal(fix('function safe() { const a = [2, 1]; return a.sort(); }', 'src/a.ts', SORT), 'function safe() { const a = [2, 1]; return a.toSorted(); }');
    const escaped = 'function shared(out: number[][]) { const a = [2, 1]; out.push(a); return a.reverse(); }';
    assert.equal(fix(escaped, 'src/a.ts', SORT), escaped);
    const objects = 'function o() { const a = [{ n: 1 }]; return a.reverse(); }';
    assert.equal(fix(objects, 'src/a.ts', SORT), objects);
  });
  test('fixtures are never rewritten', () => {
    assert.equal(fix('const v = [2, 1].sort();', 'packages/x/fixtures/a.ts', SORT), 'const v = [2, 1].sort();');
  });
});

describe('v3-symlink-main-guard', () => {
  const head = "#!/usr/bin/env node\nimport { resolve } from 'node:path';\nimport { fileURLToPath, pathToFileURL } from 'node:url';\n";
  test('the resolve() form gains realpathSync and one node:fs import', () => {
    const out = fix(`${head}if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();\n`, 'src/a.ts', GUARD);
    assert.match(out, /^#!\/usr\/bin\/env node\nimport \{ realpathSync \} from 'node:fs';\nimport \{ resolve \}/);
    assert.match(out, /realpathSync\(resolve\(process\.argv\[1\]\)\) === fileURLToPath/);
    assert.equal(out.match(/import \{ realpathSync \}/g)?.length, 1);
  });
  test('the pathToFileURL form is fixed and an existing node:fs import is extended, not duplicated', () => {
    const src = `import { readFileSync } from 'node:fs';\n${head}if (import.meta.url === pathToFileURL(process.argv[1]).href) main();\n`;
    const out = fix(src, 'src/a.ts', GUARD);
    assert.match(out, /^import \{ readFileSync, realpathSync \} from 'node:fs';/);
    assert.match(out, /pathToFileURL\(realpathSync\(process\.argv\[1\]\)\)\.href/);
    assert.equal(fix(out, 'src/a.ts', GUARD), out, 'a second pass is a fixed point');
  });
  test('a nested guard, a missing import or a local realpathSync is left alone', () => {
    const nested = `${head}function f() {\n  if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();\n}\n`;
    assert.equal(fix(nested, 'src/a.ts', GUARD), nested);
    const noImport = "if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();\n";
    assert.equal(fix(noImport, 'src/a.ts', GUARD), noImport);
    const local = `${head}const realpathSync = (p: string): string => p;\nif (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();\n`;
    assert.equal(fix(local, 'src/a.ts', GUARD), local);
  });
});

describe('no-console', () => {
  test('a lone top-level status line becomes one JSON stdout line', () => {
    assert.equal(fix("console.log('ready');\n", 'src/a.ts', LOG), 'process.stdout.write("{\\"message\\":\\"ready\\"}\\n");\n');
  });
  test('a dynamic payload is flagged for review, never rewritten; CLIs and tests are out of scope', () => {
    const src = 'export function log(input: string) { console.log(input); }\n';
    const plan = planFixes('src/a.ts', src, new Set(LOG));
    assert.deepEqual(plan.edits, []);
    assert.deepEqual(plan.flags.map((f) => [f.rule, f.line]), [['no-console', 1]]);
    assert.deepEqual(planFixes('bin/tool.ts', "console.log('ready');\n", new Set(LOG)), { edits: [], flags: [] });
    assert.deepEqual(planFixes('src/a.test.ts', "console.log('ready');\n", new Set(LOG)), { edits: [], flags: [] });
    assert.deepEqual(planFixes('src/a.ts', "console.log('ready');\n", new Set(SORT)), { edits: [], flags: [] }, 'a rule nobody asked for stays off');
  });
});

describe('runAutofix: the tree runner', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'siso-fix-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;
  const repo = (files: Readonly<Record<string, string>>): string => {
    const root = join(tmp, `r${n++}`);
    for (const [p, s] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), s);
    }
    return root;
  };

  test('dry-run writes nothing; apply writes, keeps the mode, and a second run finds nothing', () => {
    const src = 'export const v = [3, 1, 2].sort();\n';
    const root = repo({ 'src/a.ts': src, 'src/b.d.ts': 'export declare const x: number[];\n', 'node_modules/m/i.ts': src, 'src/fixtures/f.ts': src });
    chmodSync(join(root, 'src/a.ts'), 0o640);
    const dry = runAutofix({ root, apply: false });
    assert.deepEqual([dry.mode, dry.fixable, dry.scanned], ['dry-run', 1, 1]);
    assert.equal(dry.files[0]?.edits[0]?.removed, 'sort');
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), src);
    const wet = runAutofix({ root, apply: true });
    assert.equal(wet.fixable, 1);
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'export const v = [3, 1, 2].toSorted();\n');
    assert.equal(statSync(join(root, 'src/a.ts')).mode & 0o777, 0o640);
    assert.equal(runAutofix({ root, apply: true }).fixable, 0);
    assert.deepEqual(sourceFiles(root), ['src/a.ts']);
  });

  test('--rule narrows the run and a guard fix counts one hit (its import rides along)', () => {
    const root = repo({
      'src/main.ts': "import { resolve } from 'node:path';\nimport { fileURLToPath } from 'node:url';\n"
        + "export const v = [2, 1].sort();\nif (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = 0;\n",
    });
    const guard = runAutofix({ root, apply: false, rules: ['v3-symlink-main-guard'] });
    assert.deepEqual(guard.hits, { 'v3-mutating-array-sort': 0, 'v3-symlink-main-guard': 1, 'no-console': 0 });
    assert.equal(runAutofix({ root, apply: false }).fixable, 2);
  });

  test('writeAtomic refuses a file that changed since it was planned and leaves no staged copy', () => {
    const root = repo({ 'src/a.ts': 'old\n' });
    const path = join(root, 'src/a.ts');
    assert.throws(() => writeAtomic(path, 'something else\n', 'new\n'), /source changed/);
    assert.equal(readFileSync(path, 'utf8'), 'old\n');
    writeAtomic(path, 'old\n', 'new\n');
    assert.equal(readFileSync(path, 'utf8'), 'new\n');
    assert.deepEqual(sourceFiles(root), ['src/a.ts']);
  });

  test('a symlinked file is refused rather than replaced by a regular file', () => {
    const root = repo({ 'src/real.ts': 'x\n' });
    symlinkSync(join(root, 'src/real.ts'), join(root, 'src/link.ts'));
    assert.throws(() => writeAtomic(join(root, 'src/link.ts'), 'x\n', 'y\n'), /source changed/);
    assert.equal(readFileSync(join(root, 'src/real.ts'), 'utf8'), 'x\n');
  });
});
