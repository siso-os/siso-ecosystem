// SCAR-1: formula cells are neutralised; 0 rows and 1001 rows both export whole.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardFormula, ordersCsv } from '../http/export-csv.ts';

test('a cell starting with = is quoted', () => {
  assert.equal(guardFormula('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(guardFormula('plain'), 'plain');
});

test('0 rows gives just the header; 1001 rows are all kept', () => {
  assert.equal(ordersCsv([]).split('\n').length, 1);
  const many = Array.from({ length: 1001 }, () => ({ orderId: 'ord_x', amountMinor: 1n }));
  assert.equal(ordersCsv(many.filter((o) => o.orderId.startsWith('ord_')).map((o) => ({ ...o, orderId: o.orderId }))).split('\n').length, 1002);
});
