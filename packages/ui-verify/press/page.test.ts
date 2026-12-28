import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { CdpFields, CdpPage } from '../chrome.ts';
import { NetIdle, PressPage, type Found } from './page.ts';

const one: Found = { name: 'Find', kind: 'combobox', nth: 0, group: 'test', x: 10, y: 10,
  front: true, field: true, inDialog: false, selected: false };

test('replay waits on a changed layout, ordinary presses always settle, only a matched replay can finish early', async () => {
  const listeners = new Map<string, (event: CdpFields) => void>();
  const frames: number[] = [], keys: unknown[] = [], text: unknown[] = [];
  let role = one.kind;
  const element = {
    tagName: 'INPUT', type: 'text', inputMode: '', innerText: 'Find', getRootNode: () => ({ elementFromPoint: (): unknown => element }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 20, height: 20 }),
    getAttribute: (key: string) => key === 'role' ? role : null, closest: () => null, scrollIntoView() {},
    ownerDocument: {},
  };
  const art = (textContent: string, hidden: boolean) => ({
    ...element, textContent, tagName: 'BUTTON', scrollWidth: 90, clientWidth: 20, scrollHeight: 20, clientHeight: 20, hasAttribute: () => true,
    children: [{ getAttribute: () => String(hidden) }],
    getAttribute: () => textContent || (hidden ? 'Pattern' : 'Picture'),
  });
  const artwork = [art('', true), art('Words', true), art('', false)];
  const document = { querySelector: () => null, querySelectorAll: (s: string) => s.startsWith('button') ? [element] : [] };
  const window = { getComputedStyle: () => ({ opacity: '1' }) };
  const page: CdpPage = {
    guard: async () => {}, open: async () => null, wait: async () => {}, read: async () => undefined, close: async () => {},
    say: () => {}, on: (name, fn) => { listeners.set(name, fn); return () => {}; }, once: async () => ({}),
    send: async (method, params = {}) => {
      if (method === 'Input.insertText') text.push(params['text']);
      if (method === 'Input.dispatchKeyEvent') keys.push([params['key'], params['windowsVirtualKeyCode']]);
      const expression = String(params['expression']);
      if (expression.includes('const seenCutoff')) {
        const view = { documentElement: { scrollWidth: 100, clientWidth: 100 },
          querySelectorAll: (s: string) => s.startsWith('button') ? artwork : [] };
        const getComputedStyle = () => ({ opacity: '1', overflowX: 'hidden' });
        return { result: { value: runInNewContext(expression, { document: view, window, getComputedStyle }) } };
      }
      if (expression.includes('const onTop')) return { result: { value: runInNewContext(expression, { document, window }) } };
      if (!expression.includes('requestAnimationFrame')) return {};
      assert.equal(params['awaitPromise'], true);
      let ticks = 0, connected = false;
      const context = { document, window, MutationObserver: class {
        observe() { connected = true; }
        disconnect() { connected = false; }
      }, requestAnimationFrame: (frame: (t: number) => void) => {
        assert.ok(connected);
        frame(++ticks * 16);
      } };
      const value: unknown = await runInNewContext(expression, context);
      assert.equal(connected, false);
      frames.push(ticks);
      return { result: { value } };
    },
  };
  const tab = await PressPage.open({ newPage: async () => page, newCdpPage: async () => page, close: async () => {} },
    'http://127.0.0.1:4555', { width: 1280, height: 800, mobile: false });
  await tab.go('/', [one]);
  await tab.go('/', [{ ...one, x: 50 }]);
  await tab.press(one);
  await tab.press(one, [one]);
  assert.deepEqual(text, ['Sample 1', 'Sample 1']);
  assert.deepEqual(frames, [2, 15, 15, 2]);
  for (const mode of ['url', 'numeric', 'decimal']) {
    element.inputMode = mode;
    await tab.press(one);
  }
  assert.deepEqual(text.slice(2), ['https://example.com', '12', '12']);
  const cuts = (await tab.shot()).dom.cutoff;
  assert.deepEqual(cuts.map((c) => c.detail), ['button "Words" clipped (90x20 in 20x20)',
    'button "Picture" clipped (90x20 in 20x20)']);
  role = 'option';
  await tab.press({ ...one, kind: role });
  const idle = new NetIdle(page, []);
  assert.equal(idle.empty, true);
  listeners.get('Network.requestWillBeSent')?.({ requestId: 'a', type: 'Fetch' });
  assert.equal(idle.empty, false);
  listeners.get('Network.responseReceived')?.({ requestId: 'a', type: 'Fetch' });
  assert.equal(idle.empty, false);
  listeners.get('Network.loadingFinished')?.({ requestId: 'a' });
  assert.equal(idle.empty, true);
  listeners.get('Network.requestWillBeSent')?.({ requestId: 'b', type: 'Fetch' });
  listeners.get('Network.responseReceived')?.({ requestId: 'b', type: 'Fetch', response: { mimeType: 'text/event-stream' } });
  assert.equal(idle.empty, true);
  await tab.press({ kind: 'key', name: 'Escape', nth: 0 });
  role = 'input:time';
  await tab.press({ ...one, kind: role });
  assert.deepEqual(keys, [['Escape', 27], ['Escape', 27], ['ArrowUp', 38], ['ArrowUp', 38]]);
});
