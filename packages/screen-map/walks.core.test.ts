import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeTyping, textFor, type Sample } from './form-walk.core.ts';
import { judgeBlocked, judgeOffered, type Visit } from './role-walk.core.ts';

const visit = (change: Partial<Visit> = {}): Visit => ({
  asked: 'http://a/orders', why: null, status: 200, landed: 'http://a/orders', names: ['Orders'], lines: ['Orders', 'Two teas'],
  things: 1, password: false, waiting: false, crashes: [], refused: [], ...change,
});

test('each way a screen fails a role is named, and ordinary words about errors are not one', () => {
  // [what it showed, as an offered screen, as a blocked one]
  const cases: [Partial<Visit>, string | null, string | null][] = [
    [{}, null, 'blocked-open'],
    [{ status: 403 }, 'refused', null],
    [{ status: 404 }, 'refused', null],
    [{ status: 500 }, 'refused', 'blocked-unclear'],
    [{ status: null, why: 'net::ERR_CONNECTION_REFUSED' }, 'unopened', 'blocked-unclear'],
    [{ landed: 'http://a/login?next=/orders' }, 'sign-in', null],
    [{ password: true }, 'sign-in', null],
    [{ landed: 'http://a/' }, 'sent-home', null],
    [{ landed: 'http://a/orders/today' }, null, 'blocked-open'],
    [{ names: ['403 - Forbidden'] }, 'refused', null],
    [{ names: ['This page could not be found.'] }, 'refused', null],
    [{ names: ['Bạn không có quyền xem trang này'] }, 'refused', null],
    [{ names: ['Something went wrong'] }, 'broken', 'blocked-open'],
    [{ crashes: ['TypeError: x is undefined'] }, 'crash', 'blocked-unclear'],
    [{ lines: [], names: [], things: 0 }, 'blank', 'blocked-unclear'],
    [{ lines: [], names: [], things: 3 }, null, 'blocked-open'],
    [{ waiting: true }, 'stuck', 'blocked-unclear'],
    [{ refused: ['403 /api/orders'] }, 'data-refused', 'blocked-open'],
    [{ names: ['404 orders today', 'Room 500'], lines: ['Payment not found? Ask us.'] }, null, 'blocked-open'],
    [{ lines: ['Ask the owner'] }, 'refused', null],
  ];
  const own = /^ask the owner$/i;
  const one = (rules: readonly { rule: string }[]): string | null => rules.map((r) => r.rule.slice('role-walk/'.length)).join() || null;
  for (const [change, offered, blocked] of cases) {
    assert.deepEqual([one(judgeOffered(visit(change), own)), one(judgeBlocked(visit(change), own))], [offered, blocked], JSON.stringify(change));
  }
  assert.deepEqual(judgeOffered(visit({ asked: 'http://a/login', landed: 'http://a/login', password: true })), []);
});

test('typing is judged by the letters, so a field may tidy them but not lose, repeat or reorder them', () => {
  const at = (expected: string, change: Partial<Sample> = {}): Sample =>
    ({ expected, value: expected, focused: true, caret: expected.length, x: 10, y: 10, ...change });
  const cases: [Sample[], string[]][] = [
    [[at(''), at('4'), at('48'), at('482'), at('4821', { value: '4,821', caret: 5 })], []],
    [[at(''), at('kim', { value: 'KIM' })], []],
    [[at(''), at('ab', { caret: null })], []],
    [[at(''), at('a'), at('ab', { value: 'a' })], ['value-jump']],
    [[at(''), at('ab', { value: 'ba' })], ['value-jump']],
    [[at(''), at('ab', { value: 'abab' })], ['value-jump']],
    [[at(''), at('ab', { caret: 0 })], ['caret-jump']],
    [[at(''), at('a', { focused: false }), at('ab', { focused: false, value: '' })], ['focus-lost', 'value-jump']],
    [[at(''), at('a', { y: 17 })], []],
    [[at(''), at('a', { y: 34 }), at('ab', { y: 34 })], ['layout-shift']],
  ];
  for (const [samples, wanted] of cases) {
    assert.deepEqual(judgeTyping(samples).map((p) => p.rule.slice('form-walk/'.length)), wanted, JSON.stringify(samples.at(-1)));
  }
  const text = (type: string, inputMode = '', maxLength = -1): string | null => textFor({ type, inputMode, maxLength });
  assert.deepEqual([text('date'), text('checkbox'), text('number'), text('text', 'decimal'), text('text', '', 5)], [null, null, '4821', '4821', 'Hello']);
});
