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
  const html = (tag: string) => lintUiLawFile({ path: 'form.html', content: '<!-- <input> -->\n' + tag });
  assert.deepEqual(html('<input aria-label="Order">'), []);
  assert.deepEqual(html('<input>').map((f) => [f.rule, f.line]), [['REQUIRE_ACCESSIBLE_NAME', 2]]);
});

test('app index requires both translation guards or a reason to stay translatable', () => {
  const lint = (content: string, path = 'app/index.html') => lintUiLawFile({ path, content }).map((f) => f.rule);
  const bad = '<html><head></head></html>';
  const meta = '<meta content="notranslate" name="google">';
  const hit = ['PROTECT_APP_PAGE'];
  assert.deepEqual(lint(bad), hit);
  assert.deepEqual(lint('<head></head>', 'index.html'), hit);
  assert.deepEqual(lint(`<html data-translate="no"><head>${meta}</head></html>`), hit);
  assert.deepEqual(lint(`<html translate="no"><head><script>const example = '${meta}'</script></head></html>`), hit);
  assert.deepEqual(lint(`<html translate="no"><head><meta name="google"><meta content="notranslate"></head></html>`), hit);
  assert.deepEqual(lint(`<html translate='no'><head>${meta}</head></html>`), []);
  assert.deepEqual(lint(`<html><head>${meta}</head></html>`), hit);
  assert.deepEqual(lint('<html translate="no"><head></head></html>'), hit);
  assert.deepEqual(lint(`<html translate="no"><head><!-- ${meta} --></head><body>${meta}</body>`), hit);
  assert.deepEqual(lint('<!-- allow-translate: public guide -->' + bad), []);
  assert.deepEqual(lint('<!-- allow-translate:   --><!-- unrelated -->' + bad), hit);
  for (const dir of ['_archive', 'dist', 'docs', 'fixtures', 'ui-hub']) {
    assert.deepEqual(lint(bad, `src/${dir}/app/index.html`), []);
  }
  assert.deepEqual(lint(bad, 'app/about.html'), []);
});
