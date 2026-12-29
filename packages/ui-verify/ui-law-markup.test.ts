import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintUiLawFile } from './ui-law-lint.ts';

test('markup findings keep original locations after comments, literals and JSX text', () => {
  const path = 'ui/card.tsx';
  const prefix = [
    '/* <img src={url}/> */',
    'const sample = "<div onClick={open}/>";',
    "const title = <b>Today's orders</b>;",
    'const pattern = /fetch\\(/;',
  ].join('\r\n') + '\r\n';
  const lint = (tag: string) => lintUiLawFile({ path, content: prefix + '  ' + tag });
  assert.deepEqual(lint('<img alt="" src={url}/>'), []);
  const bad = '<img src={url}/>';
  const hits = lint(bad);
  assert.deepEqual(hits.map(({ rule, file, line, column, snippet }) => ({ rule, file, line, column, snippet })), [
    { rule: 'REQUIRE_ACCESSIBLE_NAME', file: path, line: 5, column: 3, snippet: bad },
  ]);
});

test('stylesheet and HTML comments do not hide a real violation after them', () => {
  const css = (value: string) => lintUiLawFile({ path: 'view.css',
    content: `/* gap: 10px */ .card { content: "/*"; background: url(//cdn/image); gap: ${value} }` });
  assert.deepEqual(css('var(--space)'), []);
  assert.deepEqual(css('8px').map((f) => f.rule), ['NO_RAW_STYLE_VALUE']);
  const html = (tag: string) => lintUiLawFile({ path: 'index.html', content: '<!-- <input> -->\n' + tag });
  assert.deepEqual(html('<input aria-label="Order">'), []);
  assert.deepEqual(html('<input>').map((f) => [f.rule, f.line]), [['REQUIRE_ACCESSIBLE_NAME', 2]]);
});
