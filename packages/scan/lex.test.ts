import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blank, lexJs, lexSql, lineAt, lineStarts } from './lex.ts';
import { requiredLiterals, requiredRuns } from './literals.ts';

test('lexJs hides comments, strings, templates and regex bodies, keeping every offset', () => {
  const src = [
    "const a = 'role === \"admin\"'; // as any",
    'const b = `x ${ y + `z ${ w }` } as any`;',
    '/* @ts-ignore */ const c = /as any\\//.test(s) ? 1 : 2 / 3;',
    'const d = "unterminated',
    'const e = 1;',
  ].join('\n');
  const { code, comments } = lexJs(src);
  assert.equal(code.length, src.length);
  assert.equal(code.split('\n').length, src.split('\n').length);
  assert.ok(!code.includes('admin'));
  assert.ok(!code.includes('as any'), 'comment, template text and regex body are hidden');
  assert.ok(code.includes('y + '), 'template expressions stay code');
  assert.ok(code.includes(' w '), 'nested template expressions stay code');
  assert.ok(code.includes('2 / 3'), 'a division is not a regex');
  assert.ok(code.includes('const e = 1;'), 'an unterminated string ends at its line');
  assert.equal(comments.length, 4);
  assert.equal(src.slice(comments[0], comments[1]), '// as any');
});

test('lexJs reads </tag> in JSX as a tag, not a regex', () => {
  const src = 'const v = <div>{x}</div>; const s = "secret";';
  const { code } = lexJs(src, true);
  assert.ok(code.includes('</div>'));
  assert.ok(!code.includes('secret'));
});

test('page text opens no string, comment or template: the code around it stays readable', () => {
  const src = 'const a = <p>don\'t {eval(x)}</p>;\nconst b = <p>press ` or /* now</p>;\nrun(eval(y)); // `';
  const { code } = lexJs(src, true);
  assert.ok(code.includes('{eval(x)}') && code.includes('run(eval(y));'));
  assert.ok(!code.includes('don') && !code.includes('press'), 'page text is hidden, like a string');
  assert.ok(lexJs('const f = <T,>(v: T) => v; const g = a<b> (c);', true).code.includes('a<b> (c)'), 'type parameters are no tag');
  assert.ok(lexJs('const p = <p>never closed; run(x);', true).code.includes('run(x)'), 'tags that do not close hide nothing');
});

test('a comment and a literal are named apart, and a text that ends on its tag is still page text', () => {
  const src = "f('a'); // b\n/* c */ <p>don't</p>";
  const { comments, literals } = lexJs(src, true);
  const named = (spans: readonly number[]): string[] => spans.flatMap((at, k) => (k % 2 ? [] : [src.slice(at, spans[k + 1])]));
  assert.deepEqual([named(comments), named(literals)], [['// b', '/* c */'], ['a', "don't"]]);
});

test('a slash after a bracket divides unless the bracket closes an if, for or while', () => {
  assert.equal(lexJs("if (a /* ( */) /'/.test(b)").code, 'if (a        ) / /.test(b)');
  assert.equal(lexJs("(a) / 'x' / b").code, "(a) / ' ' / b");
  assert.equal(lexJs(") / 'x' / b").code, ") / ' ' / b", 'a bracket nothing opened');
  assert.equal(lexJs("/*if (*/) / 'x' / b").code, "        ) / ' ' / b", 'an if inside a comment');
});

test('lexSql hides comments and literals but keeps $$ bodies by default', () => {
  const src = "-- drop table x\nselect 'drop table y', $$ drop table z $$;";
  assert.ok(!lexSql(src).code.includes('table x'));
  assert.ok(!lexSql(src).code.includes('table y'));
  assert.ok(lexSql(src).code.includes('table z'));
  assert.ok(!lexSql(src, false).code.includes('table z'));
});

test('blank keeps newlines; lineAt maps offsets to 1-based lines', () => {
  assert.equal(blank('ab\ncd'), '  \n  ');
  const starts = lineStarts('a\nbb\nccc');
  assert.deepEqual(starts, [0, 2, 5]);
  assert.equal(lineAt(starts, 0), 1);
  assert.equal(lineAt(starts, 3), 2);
  assert.equal(lineAt(starts, 8), 3);
});

test('requiredLiterals: one mandatory literal per top-level alternative, never an optional part', () => {
  assert.deepEqual(requiredLiterals('ban( in may)? (came|was) automated|automated (logins?) across ips'), ['automated', 'across ips']);
  assert.deepEqual(requiredLiterals('examplesite.{0,36}account terminated 14 oct'), ['account terminated 14 oct']);
  assert.deepEqual(requiredLiterals('a{2}bcd'), ['bcd']);
  assert.deepEqual(requiredLiterals('dev[^|]{0,16}curl https://x\\.net/h'), ['curl https://x.net/h']);
  assert.equal(requiredLiterals('(a|b)c'), null, 'no literal of 3+ characters: the regex always runs');
  assert.deepEqual(requiredLiterals('\\d+ cores?'), ['core'], 'the optional s is dropped, core stays');
});

test('requiredLiterals never rejects a text its regex matches', () => {
  const patterns = ['box (has|is) 12 ?gb', 'gets the hosted suite', 'carr(y|ies) no (stream )?key', 'hosted [`]?image[`]? job|built whole on github'];
  const texts = ['The box has 12gb.', 'it GETS THE HOSTED SUITE now', 'b carries no stream key', 'the hosted `image` job', 'Built whole on GitHub', 'nothing here'];
  for (const p of patterns) {
    const needles = requiredLiterals(p);
    const re = new RegExp(p, 'i');
    for (const t of texts) {
      if (re.test(t)) assert.ok(needles === null || needles.some((n) => t.toLowerCase().includes(n)), `${p} on ${t}`);
    }
  }
});

test('requiredRuns: every run of an alternative is required, and a matching text holds all runs of some alternative', () => {
  assert.deepEqual(requiredRuns('about (5|five) live|box (has|is) 12 ?gb'), [['about', 'live'], ['box']]);
  assert.equal(requiredRuns('(a|b)c'), null);
  const patterns = ['about (5|five) live sessions|box (has|is) 12 ?gb', 'carr(y|ies) no (stream )?key', 'hosted [`]?image[`]? job|built whole on github'];
  const texts = ['About five live sessions', 'The box has 12gb.', 'b carries no stream key', 'the hosted `image` job', 'Built whole on GitHub', 'about the box, live'];
  for (const p of patterns) {
    const alts = requiredRuns(p);
    const re = new RegExp(p, 'i');
    for (const t of texts) {
      const lower = t.toLowerCase();
      const passes = alts === null || alts.some((a) => a.every((r) => lower.includes(r)));
      if (re.test(t)) assert.ok(passes, `${p} on ${t}`);
    }
  }
  assert.equal(requiredRuns('about (5|five) live sessions')?.[0]?.every((r) => 'about the box, live'.includes(r)), false, 'one common word alone no longer runs the regex');
});
