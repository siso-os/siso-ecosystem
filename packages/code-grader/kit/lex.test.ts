// The lexer keeps every view the same length with newlines in place, and blanks exactly what it should.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { lex } from './lex.ts';

describe('lex', () => {
  test('comments vanish from code and noComments; strings vanish from code and noStrings', () => {
    const src = "const a = 'x as y'; // as any\nconst b = \"q\"; /* block\nany */ const c = 1;\n";
    const v = lex(src);
    for (const view of [v.code, v.noComments, v.noStrings]) {
      assert.equal(view.length, src.length);
      assert.deepEqual([...view.matchAll(/\n/g)].map((m) => m.index), [...src.matchAll(/\n/g)].map((m) => m.index));
    }
    assert.ok(!v.code.includes('x as y') && !v.code.includes('as any') && !v.code.includes('any */'));
    assert.ok(v.noComments.includes('x as y') && !v.noComments.includes('as any'));
    assert.ok(v.noStrings.includes('as any') && !v.noStrings.includes('x as y'));
    assert.ok(v.code.includes("const a = '      ';"));
  });

  test('template literals blank their text but keep ${} code; nested templates resume correctly', () => {
    const src = 'const s = `a ${f(`in ${x}`)} b`; const t = 2;';
    const v = lex(src);
    assert.ok(v.code.includes('f(') && v.code.includes('x') && v.code.includes('const t = 2;'));
    assert.ok(!v.code.includes(' b`') && !v.code.includes('in '));
  });

  test('regex literals are blanked in every view (a pattern is not data), division is not a regex', () => {
    const src = "const r = /it.skip\\(/g; const d = a / b / c; const q = 'k';";
    const v = lex(src);
    for (const view of [v.code, v.noComments, v.noStrings]) assert.ok(!view.includes('skip'));
    assert.ok(v.code.includes('a / b / c'));
    assert.ok(v.noComments.includes("'k'"));
  });

  test('an unterminated quote stops at the end of its line', () => {
    const v = lex("<p>Don't stop</p>\nconst z = 1;\n");
    assert.ok(v.code.includes('const z = 1;'));
  });
});
