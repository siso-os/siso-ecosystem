// smoke.test: deterministic tests for siso-ui smoke (http + browser driver clean twin vs planted defects).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createAgentBrowserDriver, type AgentBrowserRunner } from './agent-browser-driver.ts';
import { HttpDriver, runCli } from './siso-ui.ts';
import {
  formatSmokeReport,
  isDestructiveLabel,
  parseRoutes,
  parseViewports,
  runSmoke,
} from './smoke.ts';

async function serveHtml(t: TestContext, routes: Record<string, string>): Promise<string> {
  const srv = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const html = routes[path];
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((ok) => { srv.listen(0, '127.0.0.1', ok); });
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

test('smoke parsers validate viewports, routes, destructive labels, and refuse LIVE hosts', async () => {
  assert.deepEqual(parseViewports(undefined), [{ width: 1280, height: 800 }, { width: 390, height: 844 }]);
  assert.deepEqual(parseViewports('800x600,390x844'), [{ width: 800, height: 600 }, { width: 390, height: 844 }]);
  for (const bad of ['wide', '100x800', '5000x800', '1280x99']) {
    assert.throws(() => parseViewports(bad), /invalid viewport|out of range/, bad);
  }
  assert.deepEqual(parseRoutes(undefined), ['']);
  assert.deepEqual(parseRoutes('/,/board'), ['/', '/board']);
  for (const bad of ['//evil.example/x', 'https://evil.example/', 'board']) {
    assert.throws(() => parseRoutes(bad), /REFUSED route/, bad);
  }
  for (const d of ['Delete order', 'Remove item', 'Sign out', 'Log out', 'Pay $50', 'Refund', 'Purge cache']) {
    assert.equal(isDestructiveLabel(d), true, d);
  }
  for (const s of ['Orders', 'Refresh', 'Filter', 'Switch tab', 'Open details']) {
    assert.equal(isDestructiveLabel(s), false, s);
  }
  const unusedDriver = new HttpDriver(() => Promise.reject(new Error('must not fetch')));
  await assert.rejects(() => runSmoke({ url: 'https://app.example.com/', driver: unusedDriver }), /REFUSED/);
});

test('smoke http fallback catches blank HTML, missing img src, unlabeled button, and passes clean page', async (t) => {
  const origin = await serveHtml(t, {
    '/clean': '<!doctype html><html><body><h1>Orders</h1><button>Refresh</button></body></html>',
    '/bad': '<!doctype html><html><body><img><button></button></body></html>',
  });
  const ok = await runSmoke({ url: `${origin}/clean`, driver: new HttpDriver() });
  assert.equal(ok.ok, true, formatSmokeReport(ok));
  assert.match(formatSmokeReport(ok), /^PASS siso-ui smoke \(http\): 1 route\(s\) x 1 viewport\(s\), 0 click\(s\), 0 finding\(s\)/);

  const bad = await runSmoke({ url: `${origin}/bad`, driver: new HttpDriver() });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.findings.map((f) => f.code));
  assert.ok(codes.has('blank-root') && codes.has('broken-image') && codes.has('unlabeled-control'), [...codes].join(','));
});

interface FakeNode {
  tagName: string;
  id?: string;
  attrs?: Record<string, string>;
  innerText?: string;
  textContent?: string;
  complete?: boolean;
  naturalWidth?: number;
  tabIndex?: number;
  disabled?: boolean;
  rect?: { left: number; right: number; width: number; height: number };
  style?: { display?: string; visibility?: string; opacity?: string; pointerEvents?: string };
  hiddenAncestor?: boolean;
  childImgAlt?: string | undefined;
  getAttribute: (k: string) => string | null;
  closest: (sel: string) => unknown;
  querySelector: (sel: string) => { getAttribute: (k: string) => string | null } | null;
  getBoundingClientRect: () => { left: number; right: number; width: number; height: number };
}

function makeFakeNode(spec: {
  tag: string;
  id?: string;
  attrs?: Record<string, string>;
  text?: string;
  textContent?: string;
  complete?: boolean;
  naturalWidth?: number;
  tabIndex?: number;
  disabled?: boolean;
  rect?: { left: number; right: number; width: number; height: number };
  style?: { display?: string; visibility?: string; opacity?: string; pointerEvents?: string };
  hiddenAncestor?: boolean;
  childImgAlt?: string;
}): FakeNode {
  const attrs = spec.attrs ?? {};
  return {
    tagName: spec.tag.toUpperCase(),
    id: spec.id ?? '',
    attrs,
    innerText: spec.text ?? '',
    textContent: spec.textContent ?? '',
    complete: spec.complete ?? true,
    naturalWidth: spec.naturalWidth ?? 0,
    tabIndex: spec.tabIndex ?? 0,
    disabled: spec.disabled ?? false,
    rect: spec.rect ?? { left: 10, right: 110, width: 100, height: 32 },
    style: spec.style ?? {},
    hiddenAncestor: spec.hiddenAncestor ?? false,
    childImgAlt: spec.childImgAlt,
    getAttribute: (k: string) => (k in attrs ? (attrs[k] ?? null) : null),
    closest: (sel: string) => (spec.hiddenAncestor && sel.includes('aria-hidden') ? {} : null),
    querySelector: (sel: string) => (sel === 'img[alt]' && spec.childImgAlt !== undefined
      ? { getAttribute: (k: string) => (k === 'alt' ? spec.childImgAlt ?? null : null) }
      : null),
    getBoundingClientRect: () => spec.rect ?? { left: 10, right: 110, width: 100, height: 32 },
  };
}

function evalProbeInFakeDom(
  expr: string,
  dom: {
    innerWidth: number;
    scrollWidth: number;
    bodyText: string;
    imgs: readonly FakeNode[];
    controls: readonly FakeNode[];
    interactive: readonly FakeNode[];
    byId?: Record<string, { innerText: string }>;
  },
): string {
  const ctx = {
    window: { innerWidth: dom.innerWidth },
    getComputedStyle: (el: FakeNode) => ({
      display: el.style?.display ?? 'block',
      visibility: el.style?.visibility ?? 'visible',
      opacity: el.style?.opacity ?? '1',
      pointerEvents: el.style?.pointerEvents ?? 'auto',
    }),
    document: {
      documentElement: { clientWidth: dom.innerWidth, scrollWidth: dom.scrollWidth },
      body: { innerText: dom.bodyText },
      getElementById: (id: string) => dom.byId?.[id] ?? null,
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return dom.imgs;
        if (sel.includes('input:not')) return dom.interactive;
        return dom.controls;
      },
    },
  };
  const res: unknown = runInNewContext(expr, ctx);
  assert.equal(typeof res, 'string', 'DOM_PROBE_JS must return JSON string');
  return res as string;
}

test('browser smoke: DOM_PROBE_JS + clean twin PASS (0) & skip destructive; planted defects FAIL (1)', async () => {
  const clicked: string[] = [];
  let clearCount = 0;
  const cleanControls = [
    makeFakeNode({ tag: 'button', attrs: { 'aria-label': 'Refresh' } }),
    makeFakeNode({ tag: 'button', attrs: { 'aria-labelledby': 'lbl-1' } }),
    makeFakeNode({ tag: 'button', text: 'Orders' }),
    makeFakeNode({ tag: 'button', textContent: 'Fallback text' }),
    makeFakeNode({ tag: 'button', attrs: { title: 'Settings' } }),
    makeFakeNode({ tag: 'a', attrs: { href: '/home' }, childImgAlt: 'Home icon' }),
    makeFakeNode({ tag: 'button', style: { display: 'none' } }),
    makeFakeNode({ tag: 'button', style: { visibility: 'hidden' } }),
    makeFakeNode({ tag: 'button', style: { opacity: '0' } }),
    makeFakeNode({ tag: 'button', hiddenAncestor: true }),
    makeFakeNode({ tag: 'button', rect: { left: 0, right: 0, width: 0, height: 0 } }),
  ];
  const cleanInteractive = [
    ...cleanControls,
    makeFakeNode({ tag: 'input', id: 'fCo', hiddenAncestor: true, rect: { left: -9999, right: -9900, width: 99, height: 20 } }),
    makeFakeNode({ tag: 'input', id: 'hp2', tabIndex: -1, rect: { left: -9999, right: -9900, width: 99, height: 20 } }),
    makeFakeNode({ tag: 'button', text: 'Zero', rect: { left: 500, right: 500, width: 0, height: 20 } }),
  ];
  const cleanImgs = [
    makeFakeNode({ tag: 'img', attrs: { src: '/ok.png' }, complete: true, naturalWidth: 120 }),
    makeFakeNode({ tag: 'img', attrs: { src: '/hidden-broken.png' }, complete: true, naturalWidth: 0, style: { display: 'none' } }),
  ];
  let currentPath = '/clean';
  const cleanRunner: AgentBrowserRunner = (_bin, args) => {
    if (args.includes('open')) currentPath = new URL(args.at(-1) ?? 'http://127.0.0.1/clean').pathname;
    if (args.includes('click')) { clicked.push(args.at(-1) ?? ''); return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' }); }
    if (args.includes('errors')) {
      if (args.includes('--clear')) { clearCount += 1; return Promise.resolve({ code: 0, stdout: '✓ Page errors cleared\n', stderr: '' }); }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    }
    if (args.includes('eval')) {
      const expr = args.at(-1) ?? '';
      const dom = currentPath === '/text-only'
        ? { innerWidth: 390, scrollWidth: 390, bodyText: 'Text only page', imgs: [], controls: [], interactive: [] }
        : currentPath === '/ctl-only'
          ? {
            innerWidth: 390, scrollWidth: 390, bodyText: '', imgs: [], controls: [makeFakeNode({ tag: 'button', text: 'Go' })],
            interactive: [makeFakeNode({ tag: 'button', text: 'Go' })],
          }
          : {
            innerWidth: 390,
            scrollWidth: 390,
            bodyText: '   Clean Board Orders   ',
            imgs: cleanImgs,
            controls: cleanControls,
            interactive: cleanInteractive,
            byId: { 'lbl-1': { innerText: 'From label' } },
          };
      const payload = evalProbeInFakeDom(expr, dom);
      return Promise.resolve({ code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' });
    }
    if (args.includes('snapshot')) {
      return Promise.resolve({
        code: 0,
        stdout: '- heading "Clean Board" [ref=e1]\n- button "Refresh" [ref=e2]\n- button "Delete everything" [ref=e3]\n',
        stderr: '',
      });
    }
    return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
  };

  let okOut = '';
  let okErr = '';
  const okCode = await runCli(
    [
      'smoke', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790',
      '--routes', '/clean,/text-only,/ctl-only', '--viewports', '1280x800,390x844', '--max-clicks', '3',
    ],
    {
      out: (s) => { okOut += s; },
      err: (s) => { okErr += s; },
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner: cleanRunner, session: 'smk-ok' })),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(okCode, 0, `${okOut}\n${okErr}`);
  assert.deepEqual(clicked, ['@e2', '@e2', '@e2'], 'only safe Refresh clicked once per route; destructive skipped');
  assert.ok(clearCount >= 6, 'must call errors --clear after draining page errors');
  assert.match(okOut, /^PASS siso-ui smoke \(agent-browser\): 3 route\(s\) x 2 viewport\(s\), 3 click\(s\), 0 finding\(s\)/);

  // --max-clicks 0 performs zero clicks; invalid --max-clicks 99 returns exit 2; --help exits 0; unknown cmd exits 2.
  clicked.length = 0;
  let zeroOut = '';
  const zeroCode = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/clean', '--viewports', '390x844', '--max-clicks', '0'],
    {
      out: (s) => { zeroOut += s; },
      err: () => undefined,
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner: cleanRunner, session: 'smk-zero' })),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(zeroCode, 0, zeroOut);
  assert.deepEqual(clicked, []);
  assert.match(zeroOut, /0 click\(s\)/);

  const unusedDeps = {
    makeDriver: () => Promise.reject(new Error('unused')),
    fetch: () => Promise.reject(new Error('unused')),
  };
  let badClicksErr = '';
  const badClicksCode = await runCli(
    ['smoke', '--url', 'http://127.0.0.1:8790/clean', '--max-clicks', '99'],
    { out: () => undefined, err: (s) => { badClicksErr += s; }, ...unusedDeps },
  );
  assert.equal(badClicksCode, 2);
  assert.match(badClicksErr, /--max-clicks must be an integer 0\.\.20/);

  let helpOut = '';
  assert.equal(await runCli(['--help'], { out: (s) => { helpOut += s; }, err: () => undefined, ...unusedDeps }), 0);
  assert.ok(helpOut.includes('audit --repo') && helpOut.includes('--routes /a,/b'));
  let unknownErr = '';
  assert.equal(await runCli(['unknown-verb'], { out: () => undefined, err: (s) => { unknownErr += s; }, ...unusedDeps }), 2);
  assert.ok(unknownErr.includes('siso-ui.ts'));

  let errPhase = 0;
  const defectRunner: AgentBrowserRunner = (_bin, args) => {
    if (args.includes('errors') && !args.includes('--clear')) {
      errPhase += 1;
      const msg = errPhase === 1 ? '   ✗ Error: planted-load-err   \n' : '✗ Error: planted-click-err\n';
      return Promise.resolve({ code: 0, stdout: msg, stderr: '' });
    }
    if (args.includes('eval')) {
      const expr = args.at(-1) ?? '';
      const payload = evalProbeInFakeDom(expr, {
        innerWidth: 390,
        scrollWidth: 700,
        bodyText: 'Defect page',
        imgs: [
          makeFakeNode({ tag: 'img', attrs: { src: '/does-not-exist.png' }, complete: true, naturalWidth: 0 }),
          makeFakeNode({ tag: 'img', complete: true, naturalWidth: 0 }),
        ],
        controls: [
          makeFakeNode({ tag: 'button', id: 'no-lbl' }),
          makeFakeNode({ tag: 'button' }),
        ],
        interactive: [
          makeFakeNode({ tag: 'button', text: 'Clipped CTA', rect: { left: 320, right: 450, width: 130, height: 32 } }),
          makeFakeNode({ tag: 'input', id: 'off-left', rect: { left: -40, right: 20, width: 60, height: 32 } }),
          makeFakeNode({ tag: 'button', rect: { left: 380, right: 440, width: 60, height: 32 } }),
        ],
      });
      return Promise.resolve({ code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' });
    }
    if (args.includes('snapshot')) return Promise.resolve({ code: 0, stdout: '- button "Trigger" [ref=e4]\n', stderr: '' });
    return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
  };

  let badOut = '';
  const badCode = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/defect', '--viewports', '390x844', '--max-clicks', '2', '--json'],
    {
      out: (s) => { badOut += s; },
      err: () => undefined,
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner: defectRunner, session: 'smk-bad' })),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(badCode, 1, badOut);
  const rep = JSON.parse(badOut) as { ok: boolean; findings: Array<{ code: string; detail: string }> };
  assert.equal(rep.ok, false);
  const byCode = new Map<string, string[]>();
  for (const f of rep.findings) {
    byCode.set(f.code, [...(byCode.get(f.code) ?? []), f.detail]);
  }
  for (const want of ['page-error', 'horizontal-overflow', 'broken-image', 'unlabeled-control', 'clipped-interactive', 'click-error']) {
    assert.ok(byCode.has(want), `missing ${want} in ${JSON.stringify(rep.findings)}`);
  }
  assert.ok(byCode.get('page-error')?.includes('✗ Error: planted-load-err'), 'error line must be trimmed');
  assert.deepEqual(byCode.get('broken-image'), ['/does-not-exist.png', '(no-src)']);
  assert.deepEqual(byCode.get('unlabeled-control'), ['button#no-lbl', 'button']);
  assert.deepEqual(byCode.get('clipped-interactive'), ['button(Clipped CTA)', 'input(#off-left)', 'button(button)']);
});

test('browser smoke: drains console [error] on load & click, and skips hidden/unclickable buttons', async () => {
  const clicked: string[] = [];
  let consoleClears = 0;
  let consoleReads = 0;
  const runner: AgentBrowserRunner = (_bin, args) => {
    if (args.includes('console')) {
      if (args.includes('--clear')) {
        consoleClears += 1;
        return Promise.resolve({ code: 0, stdout: '✓ Console logs cleared\n', stderr: '' });
      }
      consoleReads += 1;
      const out = consoleReads === 1
        ? '[log] boot ok\n[warn] minor\n  [error] stand-in: broken mode  \n  [error] err-2\n  [error] err-3\n  [error] err-4\n'
        : '  [error] click console boom  \n';
      return Promise.resolve({ code: 0, stdout: out, stderr: '' });
    }
    if (args.includes('errors')) return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    if (args.includes('click')) {
      clicked.push(args.at(-1) ?? '');
      return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
    }
    if (args.includes('eval')) {
      const expr = args.at(-1) ?? '';
      const controls = [
        makeFakeNode({ tag: 'button', style: { opacity: '0' } }),
        makeFakeNode({ tag: 'button', text: 'New comments', tabIndex: -1, style: { opacity: '0', pointerEvents: 'none' } }),
        makeFakeNode({ tag: 'button', text: 'Pointer none', style: { opacity: '1', pointerEvents: 'none' } }),
        makeFakeNode({ tag: 'button', text: 'Neg tabindex', tabIndex: -1 }),
        makeFakeNode({ tag: 'button', text: 'Disabled btn', disabled: true }),
        makeFakeNode({ tag: 'button', text: 'Aria disabled', attrs: { 'aria-disabled': 'true' } }),
        makeFakeNode({ tag: 'button', text: 'Shared label', style: { opacity: '0' } }),
        makeFakeNode({ tag: 'button', text: 'Shared label' }),
      ];
      const payload = evalProbeInFakeDom(expr, {
        innerWidth: 1280,
        scrollWidth: 1280,
        bodyText: 'Stand-in board',
        imgs: [],
        controls,
        interactive: controls,
      });
      const parsed = JSON.parse(payload) as { unclickableLabels: string[] };
      assert.equal(parsed.unclickableLabels.includes(''), false, 'empty labels must never enter unclickableLabels');
      return Promise.resolve({ code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' });
    }
    if (args.includes('snapshot')) {
      return Promise.resolve({
        code: 0,
        stdout: [
          '- button "New comments" [ref=e1]',
          '- button "Pointer none" [ref=e5]',
          '- button "Neg tabindex" [ref=e6]',
          '- button "Disabled btn" [ref=e2]',
          '- button "Aria disabled" [ref=e3]',
          '- button "Shared label" [ref=e4]',
        ].join('\n'),
        stderr: '',
      });
    }
    return Promise.resolve({ code: 0, stdout: '✓ Done\n', stderr: '' });
  };

  let out = '';
  const code = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', 'http://127.0.0.1:8790/broken', '--viewports', '1280x800', '--max-clicks', '5', '--json'],
    {
      out: (s) => { out += s; },
      err: () => undefined,
      makeDriver: () => Promise.resolve(createAgentBrowserDriver({ runner, session: 'smk-console' })),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(code, 1, out);
  assert.deepEqual(clicked, ['@e4'], 'must skip opacity:0/pointer-events:none/tabIndex<0/disabled/aria-disabled and still click Shared label');
  assert.equal(consoleClears, 2, 'must clear console buffer after load and after click');
  const rep = JSON.parse(out) as { ok: boolean; findings: Array<{ code: string; detail: string }> };
  assert.equal(rep.ok, false);
  const consoleFinding = rep.findings.find((f) => f.code === 'console-error');
  const clickFinding = rep.findings.find((f) => f.code === 'click-error');
  assert.equal(consoleFinding?.detail, 'stand-in: broken mode | err-2 | err-3');
  assert.match(clickFinding?.detail ?? '', /click console boom/);
});

test('package.json exposes all deterministic testing CLIs with node shebangs', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { bin: Record<string, string> };
  for (const name of ['siso-ui', 'siso-ui-fuzz', 'siso-api-fuzz', 'siso-formal', 'siso-tools-doctor']) {
    const rel = pkg.bin[name];
    assert.ok(typeof rel === 'string' && rel.length > 0, `missing bin ${name}`);
    const head = readFileSync(join(repoRoot, rel), 'utf8').split('\n')[0];
    assert.equal(head, '#!/usr/bin/env node', `${name} (${rel}) must start with #!/usr/bin/env node`);
  }
});
