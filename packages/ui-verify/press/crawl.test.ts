import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LIMITS, explorePage, walkTo, type Visitor } from './crawl.ts';
import type { Found, Shot } from './page.ts';

const makeFound = (name: string, over: Partial<Found> = {}): Found => ({
  kind: 'button', name, nth: 0, group: 'board', x: 10, y: 10, front: true, field: false, inDialog: false, selected: false, ...over,
});
const makeShot = (over: Partial<Shot> = {}): Shot => ({
  url: '/items', words: 'Items', png: new Uint8Array(0), sha: { picture: 'a', words: 'b' },
  requests: [], failedRequests: [], uncaughtErrors: [], consoleErrors: [], errors: [],
  dom: { visibleTextLength: 5, domInteractiveCount: 2, cutoff: [], dialog: { open: false, count: 0, label: '' } },
  ...over,
});

test('replay only compares the last step with its destination', async () => {
  const root = [makeFound('Home')], parent = [makeFound('More')];
  const visits: unknown[] = [];
  const tab: Visitor = {
    async go(path, expected) { visits.push([path, expected]); },
    async press(t, expected) { visits.push([t.name, expected]); return true; },
    async shot() { return makeShot(); },
    async found() { return parent; },
  };
  const page = { name: 'board', path: '/items' };
  assert.ok(await walkTo(tab, { page, presses: [...root, ...parent] }, root, parent));
  assert.deepEqual(visits, [['/items', root], ['Home', undefined], ['More', parent]]);
});

test('replay: a new load can add page controls without lending them to the menu', async () => {
  const original = [makeFound('Open', { frame: true }), makeFound('Create')];
  const changed = [...original, makeFound('Next'), makeFound('Hidden by bar'), makeFound('Delete account')];
  const open = [...changed, makeFound('Details', { inDialog: true })];
  let loads = 0, showing = original, touched = '';
  const positions: string[] = [];
  const tab: Visitor = {
    async go(_, expected) {
      if (loads > 0) assert.deepEqual(expected, loads <= 2 ? original : changed);
      showing = ++loads <= 2 ? original : changed;
      touched = '';
    },
    async press(t, expected) {
      if (showing === open) assert.equal(t.name, 'Details');
      if (expected !== undefined) assert.deepEqual(expected, open);
      if (t.name === 'Open') showing = open;
      touched = t.name;
      return t.name !== 'Hidden by bar';
    },
    async found() { return showing; },
    async shot() {
      const words = showing === original ? 'initial' : showing === open ? 'menu' : 'updated';
      return makeShot({ consoleErrors: touched === 'Details' ? ['failed'] : [], sha: { picture: words, words },
        effect: { mutated: touched !== 'Next', scrolled: false, inputChanged: false, historyChanged: false } });
    },
  };
  const report = await explorePage(tab, { name: 'board', path: '/items' }, 'desktop', DEFAULT_LIMITS, {
    onSeen: (s) => positions.push(s.presses.map((p) => p.name).join('/')),
  });
  assert.deepEqual(positions, ['', 'Create', 'Open', 'Next', 'Open/Details']);
  assert.deepEqual(report.faults.map((f) => [f.code, f.path.at(-1)?.name]), [
    ['noop-press', 'Next'], ['press-not-measured', 'Hidden by bar'], ['console-error', 'Details'],
  ]);
  assert.deepEqual(report.omitted.map((o) => o.reason), ['skipped:blocked', 'not-measured']);
  assert.ok(report.controls?.some((c) => c.pressed && c.key === 'desktop /items button Next'));
});

test('crawl: a slice names the other controls and respects the supplied block policy', async () => {
  const buttons = ['One', 'Two', 'Three', 'Four'].map((name) => makeFound(name));
  const pressed: string[] = [];
  const tab: Visitor = {
    async go() {},
    async found() { return buttons; },
    async shot() { return makeShot(); },
    async press(target) { pressed.push(target.name); return true; },
  };
  const result = await explorePage(tab, { name: 'page', path: '/items' }, 'desktop', DEFAULT_LIMITS, {
    slice: { at: 1, of: 2 }, blockPolicy: { blockedWords: ['Two'] },
  });
  assert.deepEqual(pressed, ['Three']);
  assert.deepEqual(result.omitted.map((o) => [o.target.name, o.reason, o.detail]), [
    ['Two', 'skipped:blocked', 'blocked-word:Two'],
    ['One', 'skipped:slice', 'assigned to slice 0/2'],
    ['Four', 'skipped:slice', 'assigned to slice 0/2'],
  ]);
});
