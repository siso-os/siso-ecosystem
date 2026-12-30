// Planted-fault tests for zero-dependency lexical UI law linter (all 7 rules + skips).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_LAW_RULES } from './ui-law-app.ts';
import { lintUiLawFile, lintUiLaws, UI_LAW_RULES } from './ui-law-lint.ts';

test('catches all screen laws in planted fixtures', () => {
  const report = lintUiLaws([
    { path: 'index.html', content: '<html><head></head></html>' },
    {
      path: 'src/features/orders/OrdersView.tsx',
      content: [
        'import { calcTax } from "../billing/internal/tax.ts";',
        'export function OrdersView({ cents }: { cents: number }) {',
        '  useEffect(() => {',
        '    fetch("/api/orders");',
        '  }, []);',
        '  try { save() } catch {}',
        '  const cell = <td>{row.sku}</td>;',
        '  const box = <div onClick={save} style={{ padding: 8, width: 700 }}><img src={icon}/></div>;',
        '  const label = (cents / 100).toFixed(2);',
        '  const colour = "#ff3366";',
        '  return <div style={{ color: colour }}>{label}{calcTax}</div>;',
        '}',
        'export function loadDirect() {',
        '  return fetch("/api/other");',
        '}',
        'export function writeUnsafe(el: HTMLElement, s: string) {',
        '  el.innerHTML = s;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/server/worker.ts',
      content: '/// <reference lib="dom" />\nexport const worker = true;\n',
    },
  ]);

  assert.equal(report.ok, false);
  const seen = new Set(report.findings.map((f) => f.rule));
  for (const rule of UI_LAW_RULES.filter((r) => !APP_LAW_RULES.some((a) => a === r))) {
    assert.ok(seen.has(rule), `expected rule ${rule} to fire; got ${[...seen].join(', ')}`);
  }
});

test('skips href="#add", comments, token files, transport dirs, door imports, html`...`, and web DOM refs', () => {
  const cleanFiles = [
    {
      path: 'src/components/Nav.tsx',
      content: [
        '// Raw hex #ff0000 in line comment must be skipped',
        '/* Block comment #abcdef and / 100 and .toFixed(2) must be skipped */',
        'import { formatMoney } from "../money/index.ts";',
        'import { billingApi } from "../billing/billing.api.ts";',
        'export function Nav() {',
        '  return <a href="#add" to="#top">Add {formatMoney(100)} {billingApi}</a>;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/components/style.css',
      content: [
        '/* #123456 inside CSS comment is allowed */',
        '.mask { clip-path: url(#grad); }',
      ].join('\n'),
    },
    {
      path: 'src/design/tokens.css',
      content: ':root { --brand: #123456; --accent: #abc; }',
    },
    {
      path: 'src/design/theme.ts',
      content: 'export const THEME = { bg: "#0f172a" };',
    },
    {
      path: 'src/transport/client.ts',
      content: 'export async function getJson(url: string) { return fetch(url); }',
    },
    {
      path: 'src/web/dom-entry.ts',
      content: '/// <reference lib="dom" />\nexport function render(el: HTMLElement, text: string) { el.innerHTML = html`<span>${text}</span>`; }\n',
    },
  ];

  const report = lintUiLaws(cleanFiles);
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 2));
  assert.equal(report.findings.length, 0);
});

test('detects outerHTML and insertAdjacentHTML writes unless passed html`...`', () => {
  const bad = lintUiLawFile({
    path: 'src/web/view.ts',
    content: [
      'el.outerHTML = userMarkup;',
      'el.insertAdjacentHTML("beforeend", userMarkup);',
      'el.insertAdjacentHTML("beforeend", html`<p>${safe}</p>`);',
    ].join('\n'),
  });
  assert.equal(bad.length, 2);
  assert.equal(bad[0]?.rule, 'NO_RAW_INNER_HTML');
  assert.equal(bad[0]?.line, 1);
  assert.equal(bad[1]?.rule, 'NO_RAW_INNER_HTML');
  assert.equal(bad[1]?.line, 2);
});

const APP_OPTIONS = {
  maxComponentLines: 3, lockedFiles: new Set(['src/pay.ts']), changedFiles: new Set(['src/pay.ts']),
};

test('planted faults: each app law fires', () => {
  const report = lintUiLaws([
    { path: 'src/pay.ts', content: [
      '// @ts-ignore',
      'export const pay = (x: any, idempotencyKey = randomUUID()) => x;',
      'const revenue = Math.random() * 100;',
      "send({ idempotencyKey: 'pay' });",
      'if (status === 403) await Promise.all([a(), b()]);',
    ].join('\n') },
    { path: 'src/Big.tsx', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n' },
  ], APP_OPTIONS);
  const seen = new Set<string>(report.findings.map((f) => f.rule));
  for (const rule of APP_LAW_RULES) assert.ok(seen.has(rule), `${rule} did not fire; got ${[...seen].join(', ')}`);
});

test('a clean app passes the app laws, and a receipt or an untouched locked file is fine', () => {
  const content = [
    '// about any and @ts-ignore in prose: not a directive',
    "export const note = 'as any // eslint-disable';",
    'export const pay = (idempotencyKey: string) => send({ idempotencyKey: `pay-${idempotencyKey}` });',
    'const jitter = Math.random() * 50;',
    'await Promise.all([a(), b()]);',
  ].join('\n');
  const files = [{ path: 'src/pay.ts', content }];
  assert.deepEqual(lintUiLaws(files, { ...APP_OPTIONS, unlockedFiles: new Set(['src/pay.ts']) }).findings, []);
  assert.deepEqual(lintUiLaws(files, { ...APP_OPTIONS, changedFiles: new Set() }).findings, []);
  const inTest = [{ path: 'src/pay.test.ts', content: 'const x: any = 1;' }];
  assert.deepEqual(lintUiLaws(inTest).findings, []);
});

test('phone, keyboard, content and money laws each reject a single planted regression', () => {
  const cases = [
    ['NO_RAW_STYLE_VALUE', 'padding: token.space', 'padding: 8'],
    ['NO_RAW_STYLE_VALUE', 'color: token.ink', 'color: "rgb(1,2,3)"'],
    ['CLICK_NEEDS_KEYBOARD', '<div role="button" tabIndex={0} onKeyDown={go} onClick={go}/>', '<div onClick={() => go()}/>'],
    ['REQUIRE_ACCESSIBLE_NAME', '<img alt="" src={icon}/>', '<img src={icon}/>'],
    ['REQUIRE_ACCESSIBLE_NAME', '<button aria-label="Save"><Icon/></button>', '<button><Icon/></button>'],
    ['REQUIRE_ACCESSIBLE_NAME', '<label htmlFor="n">Name</label><input id="n"/>', '<input id="n"/>'],
    ['NO_RAW_INNER_HTML', '<div>{text}</div>', '<div dangerouslySetInnerHTML={{__html: text}}/>'],
    ['NO_PHONE_OVERFLOW', 'width: 450, maxWidth: "100%"', 'width: 450'],
    ['NO_SILENT_CATCH', 'try { go() } catch (e) { report(e) }', 'try { go() } catch (e) { /* ignored */ }'],
    ['NO_SILENT_CATCH', 'save().catch(report)', 'save().catch(() => {})'],
    ['NO_FLOAT_MONEY_MATH', 'const price = 150', 'const price = 1.50'],
    ['NO_FLOAT_MONEY_MATH', '<b>{formatMoney(price)}</b>', '<b>{price/100}</b>'],
    ['PROTECT_CODE_CELL', '<td translate="no">{item.sku}</td>', '<td>{item.sku}</td>'],
  ];
  const lint = (content: string, path = 'page.jsx') => lintUiLaws([{ path, content }]);
  for (const [rule, clean = '', planted = ''] of cases) {
    assert.equal(lint(clean).ok, true, clean);
    assert.deepEqual(lint(planted).findings.map((f) => f.rule), [rule], planted);
  }
  assert.equal(lint('try { save() } catch {}', 'src/ui/save.ts').ok, false);
  assert.equal(lint('@media (min-width: 480px) { .box { width: 100% } }', 'view.css').ok, true);
  assert.equal(lint('.box { padding: 8px; color: red }', 'tokens.css').ok, true);
  assert.equal(lint('.box { width: 720px; max-width: 100%; gap: var(--space) }', 'view.css').ok, true);
  assert.deepEqual(lint('.box { min-width: 400px; gap: 1rem }', 'view.css').findings.map((f) => f.rule),
    ['NO_RAW_STYLE_VALUE', 'NO_PHONE_OVERFLOW']);
});
