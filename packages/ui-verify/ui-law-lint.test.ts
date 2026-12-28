// Planted-fault tests for zero-dependency lexical UI law linter (all 7 rules + skips).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_LAW_RULES } from './ui-law-app.ts';
import { lintUiLawFile, lintUiLaws, UI_LAW_RULES } from './ui-law-lint.ts';

test('catches all 7 UI laws in planted fixtures', () => {
  const report = lintUiLaws([
    {
      path: 'src/features/orders/OrdersView.tsx',
      content: [
        'import { calcTax } from "../billing/internal/tax.ts";',
        'export function OrdersView({ cents }: { cents: number }) {',
        '  useEffect(() => {',
        '    fetch("/api/orders");',
        '  }, []);',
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
