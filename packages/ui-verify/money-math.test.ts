import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintUiLaws } from './ui-law-lint.ts';

const caught = (line: string, rule = 'NO_FLOAT_MONEY_MATH', path = 'src/View.tsx'): boolean =>
  lintUiLaws([{ path, content: `${line}\n` }]).findings.some((f) => f.rule === rule);

test('planted: float math on money is caught, by its name or by what it is handed to', () => {
  for (const line of [
    'const taxAmt = Math.round(previewSubtotal * (taxRate / 100));',
    'return <b>{cash(box, Math.round(value * 100) / 100, currency)}</b>;',
    'const about = sum ? `${words} ${money(Math.round(sum * 100) / 100)}` : "";',
    'const shown = (row.priceCents / 100).toFixed(2);',
    'return <b>£{value.toFixed(2)}</b>;',
    'const view = { total: entry.raw / 100 };',
    'const line = `about ${money(sum / 100)} of ${count}`;',
    'return <i>{`£${(entry.raw / 100).toString()}`}</i>;',
    'const label = formatCurrency(entry.raw / 100);',
  ]) assert.ok(caught(line), line);
});

test('a width, a coordinate, a share or a time divided by 100 is left alone', () => {
  for (const line of [
    'emit({ ...active, focus: [Math.round(x * 100) / 100, Math.round(y * 100) / 100] });',
    'return <div style={{ width: `${value / 100}%` }} />;',
    'const pct = done / 100;',
    'const seconds = elapsed / 100;',
    'return <circle cx={Math.round(point * 100) / 100} r="4" />;',
    'const label = ratio.toFixed(2);',
    'const progress = paid / 100;',
    'return <b>{formatNumber(pay.commissionBps / 100)}%</b>;',
    'const note = `money is /100 of this, ${count} times`;',
  ]) assert.ok(!caught(line), line);
});

test('command-line and build folders are not screens: fetch and Promise.all pass there, and only there', () => {
  const ask = 'export const ask = (path: string) => fetch(path);';
  const all = 'const refusal = 403;\nawait Promise.all(jobs);';
  assert.ok(caught(ask, 'NO_BARE_FETCH', 'src/orders/list.ts'));
  assert.ok(caught(all, 'NO_BARE_PROMISE_ALL_ON_REFUSAL', 'src/orders/list.ts'));
  for (const path of ['kit/bin/follow.mjs', 'scripts/publish.ts', 'ops/check.mjs']) {
    assert.ok(!caught(ask, 'NO_BARE_FETCH', path), path);
    assert.ok(!caught(all, 'NO_BARE_PROMISE_ALL_ON_REFUSAL', path), path);
  }
});
