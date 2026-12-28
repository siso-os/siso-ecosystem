import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Browser, CdpPage } from '../chrome.ts';
import { ARM_EFFECT_SCRIPT, determinismInitScript, isChosen, loadSeed, PressPage, realChange, scrolledTo } from './page.ts';
import { PRESS_FLAGS } from './clock.ts';
import { encodePng, type RgbaImage } from '../pixel-diff.ts';
import { main as runPressMain, parsePagesArg, parseSliceArg, parseViewportsArg } from '../bin/run-press.ts';
import {
  analyzeUiImpact,
  assertLoopbackOrigin,
  blockReason,
  classifyAccepted,
  classifyPageImpact,
  comparePress,
  compareShots,
  compareVerdict,
  cut,
  DEFAULT_LIMITS,
  explorePage,
  frameOf,
  isLoopbackRequestUrl,
  pageWords,
  pressAll,
  readAccepted,
  signedOut,
  stepName,
  thingFor,
  told,
  type Found,
  type PageTarget,
  type Shot,
  type Target,
  type Visitor,
} from './index.ts';

const makeImage = (w: number, h: number, r: number, g: number, b: number, accent?: readonly [number, number, number]): RgbaImage => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const useAccent = accent !== undefined && i < Math.floor(w * h * 0.2);
    data[i * 4] = useAccent ? accent[0] : r;
    data[i * 4 + 1] = useAccent ? accent[1] : g;
    data[i * 4 + 2] = useAccent ? accent[2] : b;
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
};

const makeShot = (over: Partial<Shot> = {}): Shot => ({
  url: '/items',
  words: '0|heading|Items\n',
  png: new Uint8Array(0),
  sha: { picture: 'pic-a', words: 'words-a' },
  requests: ['GET /api/items'],
  failedRequests: [],
  uncaughtErrors: [],
  consoleErrors: [],
  errors: [],
  dom: {
    visibleTextLength: 42,
    domInteractiveCount: 2,
    cutoff: [],
    dialog: { open: false, count: 0, label: '' },
  },
  ...over,
});

const makeFound = (name: string, over: Partial<Found> = {}): Found => ({
  kind: 'button',
  name,
  nth: 0,
  group: 'button>DIV.card',
  x: 100,
  y: 100,
  front: true,
  field: false,
  inDialog: false,
  selected: false,
  ...over,
});

test('safety: assertLoopbackOrigin allows loopback and refuses remote, dev, live, and userinfo URLs', () => {
  assert.equal(assertLoopbackOrigin('http://127.0.0.1:4100/app').hostname, '127.0.0.1');
  assert.equal(assertLoopbackOrigin('http://localhost:3000').hostname, 'localhost');
  assert.equal(assertLoopbackOrigin('http://[::1]:8080/').hostname, '[::1]');
  assert.throws(() => assertLoopbackOrigin('https://dev.example.com/app'), /loopback-only/);
  assert.throws(() => assertLoopbackOrigin('https://app.example.com/'), /REFUSED/);
  assert.throws(() => assertLoopbackOrigin('http://localhost@evil.test/'), /REFUSED/);
  assert.throws(() => assertLoopbackOrigin('file:///etc/passwd'), /REFUSED/);
  assert.throws(
    () => assertLoopbackOrigin('http://localhost:3000', { SISO_LIVE_HOSTS: 'localhost' }),
    /REFUSED/,
  );

  assert.equal(isLoopbackRequestUrl('http://127.0.0.1:4000/api/items'), true);
  assert.equal(isLoopbackRequestUrl('data:image/png;base64,AA=='), true);
  assert.equal(isLoopbackRequestUrl('https://cdn.external.test/script.js'), false);
  assert.equal(isLoopbackRequestUrl('not a url'), false);
});

test('safety: blockReason stops built-in destructive/sign-out/pay labels plus app-supplied words and roles', () => {
  assert.match(blockReason({ kind: 'button', name: 'Sign out' }) ?? '', /blocked-word/);
  assert.match(blockReason({ kind: 'button', name: 'Pay for real' }) ?? '', /blocked-word/);
  assert.match(blockReason({ kind: 'button', name: 'Delete account' }) ?? '', /blocked-word/);
  assert.equal(blockReason({ kind: 'button', name: 'Open filter' }), null);

  const policy = { blockedWords: ['Export billing', /^danger:/i], blockedRoles: ['menuitem'] };
  assert.match(blockReason({ kind: 'button', name: 'Export billing CSV' }, policy) ?? '', /blocked-word:Export billing/);
  assert.match(blockReason({ kind: 'button', name: 'Danger: wipe' }, policy) ?? '', /blocked-word/);
  assert.match(blockReason({ kind: 'menuitem', name: 'Safe item' }, policy) ?? '', /blocked-role:menuitem/);
});

test('words: pageWords collapses StaticText and keeps depth, role, name, value, and semantic states', () => {
  const tree = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['2', '3'] },
    { nodeId: '2', parentId: '1', role: { value: 'generic' }, name: { value: '' }, childIds: ['4', '5'] },
    { nodeId: '4', parentId: '2', role: { value: 'StaticText' }, name: { value: 'Hello ' }, childIds: [] },
    { nodeId: '5', parentId: '2', role: { value: 'StaticText' }, name: { value: 'world' }, childIds: [] },
    {
      nodeId: '3',
      parentId: '1',
      role: { value: 'button' },
      name: { value: 'Save' },
      properties: [{ name: 'pressed', value: { value: true } }, { name: 'focused', value: { value: true } }],
      childIds: [],
    },
  ];
  assert.equal(pageWords(tree), '0|RootWebArea|App\n1|text|Hello world\n1|button|Save|pressed=true\n');
});

test('helpers: thingFor, told, stepName, cut, frameOf, signedOut', () => {
  const links: Target[] = [
    { kind: 'link', name: 'Orders', nth: 0 },
    { kind: 'link', name: 'notes', nth: 0 },
    { kind: 'link', name: 'Notes', nth: 1 },
  ];
  assert.equal(thingFor(links, { kind: 'link', name: 'notes', nth: 0 }), links[1]);
  assert.equal(thingFor(links, { kind: 'link', name: 'orders', nth: 0 }), links[0]);
  assert.equal(thingFor(links, { kind: 'button', name: 'Orders', nth: 0 }), undefined);

  assert.deepEqual(told(['GET /a', 'GET /a', 'POST /b', 'POST /b']), ['GET /a', 'POST /b (2 times)']);
  assert.equal(
    stepName({ page: { name: 'home', path: '/' }, presses: [{ kind: 'button', name: 'Edit', nth: 1 }] }),
    'home > button "Edit" #2',
  );
  assert.deepEqual(cut({ at: 1, of: 2 }, 2), [{ at: 1, of: 4 }, { at: 3, of: 4 }]);

  const navBtn = makeFound('Nav', { x: 10, y: 20 });
  const navBtn2 = makeFound('Help', { x: 10, y: 60 });
  const frame = frameOf([
    [navBtn, navBtn2, makeFound('Page A', { x: 400, y: 200 })],
    [navBtn, navBtn2, makeFound('Page B', { x: 400, y: 220 })],
    [navBtn, navBtn2, makeFound('Page C', { x: 400, y: 240 })],
  ]);
  assert.equal(frame.has('button|Nav|10|20'), true);
  assert.equal(frame.has('button|Page A|400|200'), false);

  assert.equal(signedOut({ name: 'orders', path: '/orders' }, makeShot({ url: '/login?next=/orders' })), true);
  assert.equal(signedOut({ name: 'login', path: '/login' }, makeShot({ url: '/login' })), false);
});

test('crawl: coverage names every omitted button, catches zero-pressed and signed-out pages', async () => {
  const page: PageTarget = { name: 'orders', path: '/orders' };
  const buttons: Found[] = [
    makeFound('Filter', { nth: 0 }),
    makeFound('Export', { nth: 0 }),
    makeFound('Sign out', { nth: 0 }),
    makeFound('Row action', { nth: 0, group: 'row' }),
    makeFound('Row action', { nth: 1, group: 'row' }),
    makeFound('Row action', { nth: 2, group: 'row' }),
  ];
  let current: Target | null = null;
  const fakeTab: Visitor = {
    async go() { current = null; },
    async press(t) { current = t; return true; },
    async found() { return buttons; },
    async shot() {
      const pic = current === null ? 'p0' : `p-${current.name}-${String(current.nth)}`;
      const wordsSha = current === null ? 'w0' : `w-${current.name}-${String(current.nth)}`;
      return makeShot({
        url: '/orders',
        words: current === null ? 'base' : `pressed:${current.name}:${String(current.nth)}`,
        sha: { picture: pic, words: wordsSha },
        dom: { visibleTextLength: 80, domInteractiveCount: buttons.length, cutoff: [], dialog: { open: false, count: 0, label: '' } },
        effect: current === null ? undefined : { mutated: true, scrolled: false, inputChanged: false, historyChanged: false },
      });
    },
  };

  const limited = await explorePage(fakeTab, page, 'desktop (1280x800)', { ...DEFAULT_LIMITS, perPage: 2, twins: 2 });
  assert.equal(limited.foundCount, 6);
  assert.equal(limited.pressedCount, 2);
  assert.equal(limited.omittedCount, 4);
  assert.deepEqual(
    limited.omitted
      .map((o): readonly [string, string] => [o.target.name, o.reason])
      .toSorted((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
    [
      ['Row action', 'limit:perPage'],
      ['Row action', 'limit:perPage'],
      ['Row action', 'limit:twins'],
      ['Sign out', 'skipped:blocked'],
    ],
  );
  assert.equal(limited.faults.length, 0);

  // Zero pressed when controls exist must fail with zero-pressed.
  const zeroReport = await explorePage(fakeTab, page, 'desktop (1280x800)', { ...DEFAULT_LIMITS, perPage: 0 });
  assert.equal(zeroReport.pressedCount, 0);
  assert.ok(zeroReport.faults.some((f) => f.code === 'zero-pressed'), 'expected zero-pressed fault');

  // Signed-out redirect must fail with signed-out.
  const loginTab: Visitor = {
    async go() { return undefined; },
    async press() { return true; },
    async found() { return [makeFound('Sign in')]; },
    async shot() {
      return makeShot({
        url: '/login',
        effect: { mutated: true, scrolled: false, inputChanged: false, historyChanged: false },
      });
    },
  };
  const signedOutReport = await pressAll({
    url: 'http://127.0.0.1:4555',
    pages: [page],
    openVisitor: async () => ({ ...loginTab, close: async () => undefined }),
  });
  assert.equal(signedOutReport.ok, false);
  assert.ok(signedOutReport.faults.some((f) => f.code === 'signed-out'));

  // A press that gets no usable answer (missing target or thrown error) is NOT MEASURED and named, never counted as fine.
  const flakyTab: Visitor = {
    async go() { return undefined; },
    async press(t) {
      if (t.name === 'Vanishing') return false;
      if (t.name === 'Crashes driver') throw new Error('protocol timeout');
      return true;
    },
    async found() { return [makeFound('Vanishing'), makeFound('Crashes driver'), makeFound('Healthy')]; },
    async shot() {
      return makeShot({
        url: '/orders',
        effect: { mutated: true, scrolled: false, inputChanged: false, historyChanged: false },
      });
    },
  };
  const unmeasured = await explorePage(flakyTab, page, 'desktop (1280x800)', DEFAULT_LIMITS);
  assert.equal(unmeasured.pressedCount, 1);
  assert.deepEqual(
    unmeasured.omitted
      .filter((o) => o.reason === 'not-measured')
      .map((o) => o.target.name)
      .toSorted(),
    ['Crashes driver', 'Vanishing'],
  );
  assert.deepEqual(
    unmeasured.faults
      .filter((f) => f.code === 'press-not-measured')
      .map((f) => f.step)
      .toSorted(),
    ['orders > button "Crashes driver"', 'orders > button "Vanishing"'],
  );
});

test('compare: uses pixel-diff.ts and accepted-differences ledger', () => {
  const pngA = encodePng(makeImage(40, 40, 240, 240, 240, [20, 60, 200]));
  const pngB = encodePng(makeImage(40, 40, 240, 240, 240, [220, 30, 30]));
  const baseShot = makeShot({ png: pngA, sha: { picture: 'a', words: 'w1' } });
  const sameShot = makeShot({ png: pngA, sha: { picture: 'a', words: 'w1' } });
  const diffShot = makeShot({ png: pngB, words: '0|heading|Changed\n', sha: { picture: 'b', words: 'w2' } });

  assert.deepEqual(compareShots(baseShot, sameShot).differs, []);
  const cmp = compareShots(baseShot, diffShot);
  assert.ok(cmp.differs.includes('words'));
  assert.ok(cmp.differs.some((d) => d.startsWith('picture (')));
  assert.ok((cmp.pixelDiff?.perceptualMismatched ?? 0) > 0);
  assert.equal(compareVerdict([baseShot], [diffShot]).is, 'different');

  const dir = mkdtempSync(join(tmpdir(), 'press-accepted-'));
  try {
    const file = join(dir, 'accepted.json');
    writeFileSync(file, JSON.stringify([
      {
        step: '^orders$',
        differs: '^(words|picture)',
        why: 'Intentional redesign of the orders header button styling and label',
        since: '#142',
        until: '2027-01-31',
      },
      {
        step: '^unused$',
        differs: '^words$',
        why: 'Stale entry that no longer matches any step in the run',
        since: '#100',
        until: '2027-01-31',
      },
    ]), 'utf8');
    const accepted = readAccepted(file, Date.parse('2026-12-27T00:00:00Z'));
    const res = classifyAccepted(
      [{ step: 'orders', page: { name: 'orders', path: '/orders' }, viewport: 'desktop', path: [], differs: cmp.differs }],
      accepted,
    );
    assert.equal(res.wrong.length, 0);
    assert.equal(res.onPurpose.length, 1);
    assert.equal(res.unused.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compare: a request that newly fails in the candidate is a difference even when the page hides it', () => {
  const base = makeShot();
  const cand = makeShot({ failedRequests: [{ method: 'GET', url: '/api/items', status: 500 }] });
  const cmp = compareShots(base, cand);
  assert.ok(cmp.differs.some((d) => d.startsWith('newly fails GET /api/items')), `differs=${JSON.stringify(cmp.differs)}`);
  assert.equal(compareVerdict([base], [cand]).is, 'different');
  assert.deepEqual(compareShots(cand, cand).differs, []);
});

test('compare: accepted entries cover whole step names, differences from their start, and expire', () => {
  const nowMs = Date.parse('2026-12-27T00:00:00Z');
  const entry = (over: Readonly<Record<string, string | undefined>> = {}): Record<string, string | undefined> => ({
    step: 'orders',
    differs: 'picture',
    why: 'Intentional redesign of the orders header button styling',
    since: '#142',
    until: '2027-02-01',
    ...over,
  });
  const row = (step: string, differs: readonly string[]) => ({ step, page: { name: 'orders', path: '/orders' }, viewport: 'desktop', path: [], differs });
  const dir = mkdtempSync(join(tmpdir(), 'press-accepted-scope-'));
  try {
    const file = join(dir, 'accepted.json');
    writeFileSync(file, JSON.stringify([entry()]), 'utf8');
    const accepted = readAccepted(file, nowMs);
    const pic = 'picture (40 perceptual px, 2.500%)';
    assert.equal(classifyAccepted([row('reorders > button "Export"', [pic])], accepted).wrong.length, 1, 'step "orders" must not cover another page');
    assert.equal(
      classifyAccepted([row('orders', [pic, 'new error TypeError: picture is undefined'])], accepted).wrong.length,
      1,
      'differs "picture" must not hide a new error that mentions the word',
    );
    assert.equal(classifyAccepted([row('orders', [pic])], accepted).onPurpose.length, 1);

    const refused: readonly (readonly [Readonly<Record<string, string | undefined>>, RegExp])[] = [
      [{ until: undefined }, /until/],
      [{ until: '2026-12-01' }, /expired/],
      [{ until: '2028-01-01' }, /90 days/],
    ];
    for (const [over, why] of refused) {
      writeFileSync(file, JSON.stringify([entry(over)]), 'utf8');
      assert.throws(() => readAccepted(file, nowMs), why);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compare: a page the baseline could not load is a difference, not a pass', async () => {
  const quietDom = { ...makeShot().dom, domInteractiveCount: 0 };
  const tab = (): Visitor & { close(): Promise<void> } => {
    let at = '/';
    return {
      async go(path) {
        if (path === '/broken') throw new Error('net::ERR_EMPTY_RESPONSE');
        at = path;
      },
      async press() { return true; },
      async found() { return []; },
      async shot() { return makeShot({ url: at, dom: quietDom }); },
      close: async () => undefined,
    };
  };
  const report = await comparePress({
    baselineUrl: 'http://127.0.0.1:4555',
    candidateUrl: 'http://127.0.0.1:4556',
    pages: ['/ok', '/broken'],
    openVisitor: async () => tab(),
  });
  assert.equal(report.ok, false, `compare passed without ever looking at /broken; report=${JSON.stringify(report)}`);
  assert.deepEqual(report.diffs.map((d) => d.step), ['broken']);
  assert.ok(report.diffs[0]?.differs[0]?.startsWith('not measured on baseline'));
});

test('impact: classifies affected pages, falls back to every page when unsure, and marks skipped as not-measured', () => {
  const allPages = ['/', '/orders', '/settings'];
  const rules = [
    { match: 'src/pages/orders', pages: ['/orders'] },
    { match: 'src/pages/settings', pages: ['/settings'] },
    { match: 'src/shared', pages: '*' as const },
  ];

  const none = classifyPageImpact({ changedFiles: [], allPages, rules, uiInputPaths: ['src'] });
  assert.equal(none.uiChanged, false);
  assert.deepEqual(none.affectedPages, []);
  assert.deepEqual(
    none.skippedPages,
    allPages.map((p) => ({ page: p, status: 'not-measured', reason: 'no-ui-input-changes' })),
  );

  const scoped = classifyPageImpact({ changedFiles: ['src/pages/orders/table.ts'], allPages, rules, uiInputPaths: ['src'] });
  assert.equal(scoped.uiChanged, true);
  assert.equal(scoped.uncertain, false);
  assert.deepEqual(scoped.affectedPages, ['/orders']);
  assert.deepEqual(scoped.skippedPages, [
    { page: '/', status: 'not-measured', reason: 'outside-change-impact' },
    { page: '/settings', status: 'not-measured', reason: 'outside-change-impact' },
  ]);

  // Unknown file or shared wildcard => fail-safe to ALL pages.
  const unknown = classifyPageImpact({ changedFiles: ['src/mystery.ts'], allPages, rules, uiInputPaths: ['src'] });
  assert.equal(unknown.uncertain, true);
  assert.deepEqual(unknown.affectedPages, allPages);

  const shared = classifyPageImpact({ changedFiles: ['src/shared/theme.css'], allPages, rules, uiInputPaths: ['src'] });
  assert.equal(shared.uncertain, true);
  assert.deepEqual(shared.affectedPages, allPages);

  // Git-backed analyzeUiImpact on a real throwaway git repo.
  const repo = mkdtempSync(join(tmpdir(), 'press-impact-git-'));
  try {
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    mkdirSync(join(repo, 'src/pages/orders'), { recursive: true });
    mkdirSync(join(repo, 'src/pages/settings'), { recursive: true });
    writeFileSync(join(repo, 'src/pages/orders/view.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'src/pages/settings/view.ts'), 'export const b = 1;\n');
    git('add', '.');
    git('commit', '-m', 'init');

    const cleanImpact = analyzeUiImpact({ repoRoot: repo, baseRef: 'HEAD', allPages, uiInputPaths: ['src'], rules });
    assert.equal(cleanImpact.uiChanged, false);
    assert.equal(cleanImpact.skippedPages.length, 3);
    assert.ok(cleanImpact.skippedPages.every((s) => s.status === 'not-measured'));

    writeFileSync(join(repo, 'src/pages/orders/view.ts'), 'export const a = 2;\n');
    const dirtyImpact = analyzeUiImpact({ repoRoot: repo, baseRef: 'HEAD', allPages, uiInputPaths: ['src'], rules });
    assert.equal(dirtyImpact.uiChanged, true);
    assert.equal(dirtyImpact.uncertain, false);
    assert.deepEqual(dirtyImpact.affectedPages, ['/orders']);
    assert.equal(dirtyImpact.skippedPages.length, 2);

    // Invalid baseRef fails safe to every page.
    const badBase = analyzeUiImpact({ repoRoot: repo, baseRef: 'refs/heads/does-not-exist', allPages, uiInputPaths: ['src'], rules });
    assert.equal(badBase.uncertain, true);
    assert.deepEqual(badBase.affectedPages, allPages);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('impact: a dependency or lockfile change reaches every page even outside uiInputPaths', () => {
  const allPages = ['/', '/orders'];
  const rules = [{ match: 'src/pages/orders', pages: ['/orders'] }];
  const lock = classifyPageImpact({ changedFiles: ['package-lock.json'], allPages, rules, uiInputPaths: ['src'] });
  assert.equal(lock.uiChanged, true);
  assert.deepEqual(lock.affectedPages, allPages);

  const repo = mkdtempSync(join(tmpdir(), 'press-impact-deps-'));
  try {
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    mkdirSync(join(repo, 'src/pages/orders'), { recursive: true });
    writeFileSync(join(repo, 'src/pages/orders/view.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { 'ui-lib': '1.0.0' } }));
    git('add', '.');
    git('commit', '-m', 'init');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { 'ui-lib': '2.0.0' } }));
    const impact = analyzeUiImpact({ repoRoot: repo, baseRef: 'HEAD', allPages, uiInputPaths: ['src'], rules });
    assert.deepEqual(impact.changedFiles, ['package.json']);
    assert.deepEqual(impact.affectedPages, allPages);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cli: run-press parses flags, refuses remote origins, and emits NOT_MEASURED JSON when no UI inputs changed', async () => {
  assert.deepEqual(parsePagesArg('/,settings=/settings'), [
    { name: 'home', path: '/' },
    { name: 'settings', path: '/settings' },
  ]);
  assert.deepEqual(parseViewportsArg('desktop:1280x800,390x844'), [
    { name: 'desktop', width: 1280, height: 800, mobile: false },
    { width: 390, height: 844, mobile: true },
  ]);
  assert.deepEqual(parseSliceArg('1/4'), { at: 1, of: 4 });

  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };

  assert.equal(await runPressMain(['--help'], io), 0);
  assert.match(out.join(''), /usage: run-press\.ts/);

  assert.equal(await runPressMain([], io), 2);
  assert.match(err.join(''), /--url is required/);

  err.length = 0;
  assert.equal(await runPressMain(['--url', 'https://prod.example.com'], io), 2);
  assert.match(err.join(''), /REFUSED/);

  // --impact-base with 0 UI changes writes NOT_MEASURED report to --json <file> without launching Chrome.
  const dir = mkdtempSync(join(tmpdir(), 'press-cli-impact-'));
  try {
    const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/app.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'impact.json'), JSON.stringify({ uiInputPaths: ['src'], rules: [{ match: 'src', pages: ['/'] }] }));
    git('add', '.');
    git('commit', '-m', 'init');

    const jsonOut = join(dir, 'out', 'press.json');
    out.length = 0;
    const code = await runPressMain([
      '--url', 'http://127.0.0.1:4999',
      '--pages', '/,/settings',
      '--impact-base', 'HEAD',
      '--impact-config', join(dir, 'impact.json'),
      '--repo', dir,
      '--json', jsonOut,
    ], io);
    assert.equal(code, 0);
    assert.match(out.join(''), /NOT MEASURED/);
    const written = parseJson(readFileSync(jsonOut, 'utf8'));
    assert.ok(isRecord(written));
    assert.equal(written['verdict'], 'NOT_MEASURED');
    assert.equal(written['measuredPages'], 0);
    assert.equal(written['notMeasuredPages'], 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('time limits: a page that never settles fails the run with the page and control named, and nothing waits for it', async () => {
  const stuck: Visitor & { close(): Promise<void> } = {
    async go() {},
    press: () => new Promise<boolean>(() => {}),
    async found() { return [makeFound('Save')]; },
    async shot() { return makeShot({ url: 'http://127.0.0.1:4555/' }); },
    close: async () => undefined,
  };
  const lines: string[] = [];
  const report = await pressAll({
    url: 'http://127.0.0.1:4555',
    pages: [{ name: 'till', path: '/till' }, { name: 'stock', path: '/stock' }],
    time: { controlMs: 50 },
    onProgress: (line) => lines.push(line),
    openVisitor: async () => stuck,
  });
  assert.equal(report.ok, false);
  const [first, second] = report.faults.filter((f) => f.code === 'time-limit');
  assert.match(first?.detail ?? '', /time limit at \/till, control "Save": no answer in 50 ms/);
  assert.match(second?.detail ?? '', /time limit at \/stock: not opened/);
  assert.equal(report.notMeasuredPages, 1);
  assert.ok(lines.some((line) => /till .*1 .*Save/.test(line)), lines.join('\n'));
});

test('order: a page\'s own controls are pressed before the menu every page shares', async () => {
  const pressed: string[] = [];
  const tab: Visitor & { close(): Promise<void> } = {
    async go() {},
    async press(t) { pressed.push(t.name); return true; },
    async found() { return [{ ...makeFound('Menu home'), frame: true }, { ...makeFound('Menu stock'), frame: true }, makeFound('Save')]; },
    async shot() { return makeShot({ url: 'http://127.0.0.1:4555/' }); },
    close: async () => undefined,
  };
  await pressAll({ url: 'http://127.0.0.1:4555', pages: [{ name: 'till', path: '/till' }], limits: { perPage: 1, depth: 1 }, openVisitor: async () => tab });
  assert.deepEqual(pressed, ['Save']);
});

test('effect: what a page changes by itself is not the press doing something; anything else is', () => {
  const change = (target: string, added: string[], removed = 0) =>
    ({ type: 'childList', target: { nodeName: target }, addedNodes: added.map((nodeName) => ({ nodeName })), removedNodes: { length: removed } });
  assert.equal(realChange([change('HEAD', ['LINK', 'LINK'])]), false);
  for (const real of [change('BODY', ['LINK']), change('HEAD', ['STYLE']), change('HEAD', ['LINK'], 1)]) assert.equal(realChange([real]), true);
  const input = { nodeName: 'INPUT', getAttribute: (name: string) => (name === 'name' ? 'site' : 'true') };
  const wrote = (attributeName: string, oldValue: string | null) =>
    ({ type: 'attributes', target: input, attributeName, oldValue, addedNodes: [], removedNodes: { length: 0 } });
  // Taken off and put back in one redraw, as a page's own renderer does it.
  assert.equal(realChange([wrote('name', 'site'), wrote('name', null)]), false);
  assert.equal(realChange([wrote('aria-pressed', 'false')]), true);
});

// A dead button on a page that changes by itself. Seen in a real app before the rule above: 9 runs caught it 3 times. With it: 8 runs of 8.
// Here the script the presser puts into a page runs on a stand-in page, and that page then changes the way the real one did.
test('a page that changes by itself does not hide a dead button: the script put into the page', () => {
  let tell: (changes: unknown[]) => void = () => {};
  const asked: { attributeOldValue?: boolean }[] = [];
  const document = { querySelectorAll: () => [], addEventListener: () => {} };
  // What the script keeps about the press is written onto the window.
  const window = { addEventListener: () => {}, scrollX: 0, scrollY: 0 };
  class MutationObserver {
    constructor(on: (changes: unknown[]) => void) { tell = on; }
    observe(_: unknown, how: { attributeOldValue?: boolean }): void { asked.push(how); }
    disconnect(): void {}
  }
  runInNewContext(ARM_EFFECT_SCRIPT, { window, document, location: { href: 'http://127.0.0.1/' }, MutationObserver });
  const input = { nodeName: 'INPUT', getAttribute: () => 'site' };
  const renamed = (oldValue: string | null) => ({ type: 'attributes', target: input, attributeName: 'name', oldValue, addedNodes: [], removedNodes: [] });
  const late = { type: 'childList', target: { nodeName: 'HEAD' }, addedNodes: [{ nodeName: 'LINK' }], removedNodes: [] };
  tell([renamed('site'), renamed(null)]);
  tell([late]);
  assert.equal(asked[0]?.attributeOldValue, true);
  assert.match(JSON.stringify(window), /"mutated":false/);
  tell([{ ...late, target: { nodeName: 'MAIN' } }]);
  assert.match(JSON.stringify(window), /"mutated":true/);
});

// An app that saves refuses a second new record under an id it has seen: with one seed for every load, 52 of 71 pages of a real app
// answered 409 to the presser.
test('seed: two page loads draw different ids, and the same load draws the same ones again', () => {
  const draw = (seed: number): string => {
    const sandbox = { crypto: { getRandomValues: (into: Uint32Array) => into }, setTimeout, clearTimeout };
    runInNewContext(determinismInitScript(0, seed), sandbox);
    return runInNewContext('Array.from(crypto.getRandomValues(new Uint32Array(6))).join()', Object.assign(sandbox, { Uint32Array, Uint8Array })) as string;
  };
  const first = draw(loadSeed(1, '1280x800', '/shop', 0));
  assert.equal(draw(loadSeed(1, '1280x800', '/shop', 0)), first);
  const others = [loadSeed(1, '1280x800', '/shop', 1), loadSeed(1, '1280x800', '/till', 0), loadSeed(1, '390x844', '/shop', 0)];
  for (const other of others) assert.notEqual(draw(other), first);
});

test('cut off: a control in a sideways scroller that fits the screen is reachable; one past the edge of anything else is not', () => {
  const part = (parent: Parameters<typeof scrolledTo>[0] | null, overflowX: string, scrollWidth: number, right: number) =>
    ({ parentElement: parent, scrollWidth, clientWidth: 760, overflowX, getBoundingClientRect: () => ({ left: 100, right }) });
  const styleOf = (one: unknown) => one as { overflowX: string };
  const under = (parent: ReturnType<typeof part>) => scrolledTo(part(parent, 'visible', 100, 1500), styleOf, 1280);
  assert.equal(under(part(null, 'auto', 1232, 860)), true);
  for (const not of [part(null, 'hidden', 1232, 860), part(null, 'auto', 760, 860), part(null, 'auto', 1900, 1600)]) assert.equal(under(not), false);
});

test('seed: every load of a tab gets its own seed, in place of the last load\u2019s', async () => {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const page: CdpPage = {
    guard: async () => {}, open: async () => null, wait: async () => {}, read: async () => undefined, close: async () => {},
    say: () => {}, on: () => () => {}, once: async () => ({}),
    send: async (method, params = {}) => {
      sent.push({ method, params });
      // The load itself is not played here: it stops at the first step of going anywhere, after the seed is in.
      if (method === 'Page.navigate') throw new Error('stop here');
      // A browser that stalled has dropped the script already, and says so when asked to remove it.
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') throw new Error('Script not found');
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: `script ${String(sent.length)}` } : {};
    },
  };
  const browser: Browser = { newPage: async () => page, newCdpPage: async () => page, close: async () => {} };
  const screen = { width: 1280, height: 800, mobile: false };
  const tab = await PressPage.open(browser, 'http://127.0.0.1:4555', screen, { fixedNowMs: 7, seed: 1 });
  for (const path of ['/shop', '/shop', '/till']) await assert.rejects(tab.go(path), /stop here/);
  const added = sent.filter((one) => one.method === 'Page.addScriptToEvaluateOnNewDocument').map((one) => one.params['source']);
  const loads: [string, number][] = [['/shop', 0], ['/shop', 1], ['/till', 0]];
  assert.deepEqual(added, loads.map(([path, visit]) => determinismInitScript(7, loadSeed(1, '1280x800', path, visit))));
  const removed = sent.filter((one) => one.method === 'Page.removeScriptToEvaluateOnNewDocument').map((one) => one.params['identifier']);
  const given = sent.flatMap((one, n) => (one.method === 'Page.addScriptToEvaluateOnNewDocument' ? [`script ${String(n + 1)}`] : []));
  assert.deepEqual(removed, given.slice(0, -1));
});

test('once: a menu entry is pressed on one page and each page\u2019s own control on its own, and the report says so', async () => {
  const pressed: string[] = [];
  let at = '/';
  const tab: Visitor & { close(): Promise<void> } = {
    async go(path) { at = path; },
    async press(t) { pressed.push(`${at} ${t.name}`); return true; },
    async found() { return [{ ...makeFound('Menu home'), frame: true }, makeFound('Save')]; },
    async shot() { return makeShot({ url: `http://127.0.0.1:4555${at}` }); },
    close: async () => undefined,
  };
  const pages = [{ name: 'till', path: '/#/till' }, { name: 'stock', path: '/#/stock' }];
  const report = await pressAll({ url: 'http://127.0.0.1:4555', pages, once: true, limits: { depth: 1 }, openVisitor: async () => tab });
  assert.deepEqual(pressed, ['/#/till Save', '/#/till Menu home', '/#/stock Save']);
  const all = report.pages.flatMap((p) => p.controls ?? []);
  assert.equal(new Set(all.map((c) => c.key)).size, 3);
  assert.equal(new Set(all.filter((c) => c.pressed).map((c) => c.key)).size, 3);
  assert.deepEqual(report.faults.filter((f) => f.code === 'zero-pressed'), []);
});

test('chosen: the open tab, the open page and the pressed half of a choice; a lone pressed button is not', () => {
  const el = (attrs: Record<string, string>, other = false) => ({
    getAttribute: (name: string) => attrs[name] ?? null,
    parentElement: { querySelector: () => (other ? {} : null) },
  });
  assert.equal(isChosen(el({ 'aria-selected': 'true' })), true);
  assert.equal(isChosen(el({ 'aria-current': 'page' })), true);
  assert.equal(isChosen(el({ 'aria-pressed': 'true' }, true)), true);
  assert.equal(isChosen(el({ 'aria-pressed': 'true' })), false);
  assert.equal(isChosen(el({ 'aria-pressed': 'false' }, true)), false);
});

test('the presser runs its browser without a back and forward cache', () => {
  assert.deepEqual(PRESS_FLAGS, ['--disable-gpu-compositing', '--num-raster-threads=1', '--disable-features=BackForwardCache']);
});

test('replay: a new load can add page controls without lending them to the menu', async () => {
  const original = [makeFound('Create'), makeFound('Open')];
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
      return makeShot({ requests: [], sha: { picture: words, words },
        effect: { mutated: touched !== 'Next', scrolled: false, inputChanged: false, historyChanged: false } });
    },
  };
  const report = await explorePage(tab, { name: 'board', path: '/items' }, 'desktop', DEFAULT_LIMITS, {
    onSeen: (s) => positions.push(s.presses.map((p) => p.name).join('/')),
  });
  assert.deepEqual(positions, ['', 'Create', 'Open', 'Next', 'Open/Details']);
  assert.deepEqual(report.faults.map((f) => [f.code, f.path.at(-1)?.name]), [
    ['noop-press', 'Next'], ['press-not-measured', 'Hidden by bar'],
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
