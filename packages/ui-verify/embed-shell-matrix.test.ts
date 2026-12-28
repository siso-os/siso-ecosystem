import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertMatrixTrace,
  auditViewportLayout,
  MIN_MOBILE_TAP_TARGET_PX,
  REQUIRED_THEMES,
  REQUIRED_VIEWPORTS,
  requireCleanMatrixTrace,
  scanApexLiveHostBypass,
  scanHostGatedFlags,
  VIEWPORT_DIMENSIONS,
  type MatrixCheckpoint,
  type MatrixTrace,
} from './embed-shell-matrix.ts';

const SHA = '0123456789abcdef'.repeat(4);

function mkCp(overrides: Partial<MatrixCheckpoint> & Pick<MatrixCheckpoint, 'id' | 'viewport' | 'theme'>): MatrixCheckpoint {
  const dims = overrides.viewport === 'mobile'
    ? VIEWPORT_DIMENSIONS.mobile
    : overrides.viewport === 'tablet'
      ? VIEWPORT_DIMENSIONS.tablet
      : VIEWPORT_DIMENSIONS.desktop;
  return {
    pass: true,
    measuredWidth: dims.width,
    measuredHeight: dims.height,
    url: `https://embed.example.test/${overrides.id}`,
    screenshotSha256: SHA,
    surfaceMode: 'embedded-in-host',
    standaloneChromeVisible: false,
    iframeVisible: true,
    ...overrides,
  };
}

function cleanEmbeddedCheckpoints(): MatrixCheckpoint[] {
  return [
    mkCp({ id: 'desktop-dark', viewport: 'desktop', theme: 'dark' }),
    mkCp({ id: 'desktop-light', viewport: 'desktop', theme: 'light' }),
    mkCp({ id: 'mobile-dark', viewport: 'mobile', theme: 'dark' }),
    mkCp({ id: 'mobile-light', viewport: 'mobile', theme: 'light' }),
  ];
}

test('matrix constants pin desktop/mobile/tablet dimensions, dark/light themes, and 44px tap floor', () => {
  assert.deepEqual(REQUIRED_VIEWPORTS, ['desktop', 'mobile']);
  assert.deepEqual(REQUIRED_THEMES, ['dark', 'light']);
  assert.equal(MIN_MOBILE_TAP_TARGET_PX, 44);
  assert.deepEqual(VIEWPORT_DIMENSIONS.desktop, { width: 1440, height: 900 });
  assert.deepEqual(VIEWPORT_DIMENSIONS.mobile, { width: 390, height: 844 });
  assert.deepEqual(VIEWPORT_DIMENSIONS.tablet, { width: 768, height: 1024 });
});

test('assertMatrixTrace enforces provenance, measuredWidth match, empty refusal, and zero-false-green', () => {
  const empty = assertMatrixTrace({ checkpoints: [], summaryVerdict: 'PASS' });
  assert.equal(empty.ok, false);
  assert.equal(empty.totalCheckpoints, 0);
  assert.equal(empty.passedCheckpoints, 0);
  assert.ok(empty.failures.some((f) => f.code === 'EMPTY_TRACE' && f.detail.includes('0 checkpoints') && f.fix.length > 10));
  assert.ok(empty.failures.some((f) => f.code === 'FALSE_GREEN_SUMMARY' && f.detail.includes('0/0')));
  assert.throws(() => requireCleanMatrixTrace({ checkpoints: [] }), /EMPTY_TRACE/);

  const forged: MatrixTrace = {
    checkpoints: [{ id: 'forged', viewport: 'desktop', theme: 'dark', pass: true }],
  };
  const forgedRes = assertMatrixTrace(forged);
  assert.equal(forgedRes.ok, false);
  const prov = forgedRes.failures.find((f) => f.code === 'MISSING_PROVENANCE');
  assert.ok(prov !== undefined);
  assert.equal(prov.checkpointId, 'forged');
  assert.match(prov.detail, /measuredWidth, measuredHeight, url, screenshotSha256/);
  assert.match(prov.fix, /screenshotSha256/);

  const wrongWidth: MatrixTrace = {
    checkpoints: [
      mkCp({ id: 'bad-mob', viewport: 'mobile', theme: 'dark', measuredWidth: 1440 }),
      mkCp({ id: 'tab-ok', viewport: 'tablet', theme: 'light', measuredWidth: 768 }),
    ],
  };
  const widthRes = assertMatrixTrace(wrongWidth, { requiredViewports: ['mobile', 'tablet'], requiredThemes: ['dark', 'light'] });
  assert.equal(widthRes.ok, false);
  const dim = widthRes.failures.find((f) => f.code === 'VIEWPORT_DIMENSION_MISMATCH');
  assert.ok(dim !== undefined);
  assert.equal(dim.checkpointId, 'bad-mob');
  assert.match(dim.detail, /1440.*390px/);
  assert.match(dim.fix, /390px/);

  const [c0, c1, c2, c3] = cleanEmbeddedCheckpoints();
  assert.ok(c0 && c1 && c2 && c3);
  const failingTrace: MatrixTrace = {
    checkpoints: [c0, c1, c2, { ...c3, pass: false, detail: 'CTA clipped on mobile light' }],
    claimedPass: true,
    summaryVerdict: 'PASS',
  };
  const failed = assertMatrixTrace(failingTrace, { requireEmbeddedHost: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.passedCheckpoints, 3);
  const cf = failed.failures.find((f) => f.code === 'CHECKPOINT_FAILED');
  assert.ok(cf !== undefined);
  assert.equal(cf.checkpointId, 'mobile-light');
  assert.match(cf.detail, /CTA clipped on mobile light/);
  assert.ok(failed.failures.some((f) => f.code === 'FALSE_GREEN_SUMMARY'));
  assert.throws(() => requireCleanMatrixTrace(failingTrace, { requireEmbeddedHost: true }), /CHECKPOINT_FAILED/);
});

test('assertMatrixTrace enforces full Cartesian cross-product and embedded-host per-viewport + global chrome leak', () => {
  // Diagonal trace: desktop/dark + mobile/light covers both axes individually, MUST fail MISSING_MATRIX_CELL!
  const diagonal: MatrixTrace = {
    checkpoints: [
      mkCp({ id: 'd-d', viewport: 'desktop', theme: 'dark' }),
      mkCp({ id: 'm-l', viewport: 'mobile', theme: 'light' }),
    ],
  };
  const diagRes = assertMatrixTrace(diagonal);
  assert.equal(diagRes.ok, false);
  const cells = diagRes.failures.filter((f) => f.code === 'MISSING_MATRIX_CELL').map((f) => f.detail);
  assert.equal(cells.length, 2);
  assert.ok(cells.some((d) => d.includes('desktop/light')));
  assert.ok(cells.some((d) => d.includes('mobile/dark')));

  // Embedded on desktop only, standalone on mobile -> MUST fail MISSING_EMBEDDED_SURFACE for mobile!
  const desktopOnlyEmbed: MatrixTrace = {
    checkpoints: [
      mkCp({ id: 'd-d', viewport: 'desktop', theme: 'dark', surfaceMode: 'embedded-in-host' }),
      mkCp({ id: 'd-l', viewport: 'desktop', theme: 'light', surfaceMode: 'embedded-in-host' }),
      mkCp({ id: 'm-d', viewport: 'mobile', theme: 'dark', surfaceMode: 'standalone' }),
      mkCp({ id: 'm-l', viewport: 'mobile', theme: 'light', surfaceMode: 'standalone' }),
    ],
  };
  const embedViewportFail = assertMatrixTrace(desktopOnlyEmbed, { requireEmbeddedHost: true });
  assert.equal(embedViewportFail.ok, false);
  assert.ok(embedViewportFail.failures.some((f) => f.code === 'MISSING_EMBEDDED_SURFACE' && f.detail.includes('mobile')));

  // Standalone checkpoint leaking chrome while requireEmbeddedHost is true MUST fail!
  const leakedOnStandalone: MatrixTrace = {
    checkpoints: [
      ...cleanEmbeddedCheckpoints(),
      mkCp({ id: 'extra-standalone', viewport: 'desktop', theme: 'dark', surfaceMode: 'standalone', standaloneChromeVisible: true }),
    ],
  };
  const leakRes = assertMatrixTrace(leakedOnStandalone, { requireEmbeddedHost: true });
  assert.equal(leakRes.ok, false);
  assert.ok(leakRes.failures.some((f) => f.code === 'STANDALONE_CHROME_LEAKED' && f.checkpointId === 'extra-standalone'));

  // Hidden iframe on embedded checkpoint MUST fail!
  const [i0, i1, ...iRest] = cleanEmbeddedCheckpoints();
  assert.ok(i0 && i1);
  const iframeFail = assertMatrixTrace(
    { checkpoints: [i0, { ...i1, iframeVisible: false }, ...iRest] },
    { requireEmbeddedHost: true },
  );
  assert.equal(iframeFail.ok, false);
  assert.ok(iframeFail.failures.some((f) => f.code === 'EMBEDDED_IFRAME_INVISIBLE' && f.checkpointId === 'desktop-light'));

  const clean = requireCleanMatrixTrace(
    { checkpoints: cleanEmbeddedCheckpoints(), summaryVerdict: 'PASS' },
    { requireEmbeddedHost: true },
  );
  assert.equal(clean.ok, true);
  assert.equal(clean.passedCheckpoints, 4);
});

test('assertMatrixTrace enforces per-route Cartesian coverage when requiredRoutes is set without changing omitted behavior', () => {
  const routeCheckpoints = (route: string, extra: Partial<MatrixCheckpoint> = {}): MatrixCheckpoint[] => [
    mkCp({ id: `${route}-desktop-dark`, route, viewport: 'desktop', theme: 'dark', ...extra }),
    mkCp({ id: `${route}-desktop-light`, route, viewport: 'desktop', theme: 'light', ...extra }),
    mkCp({ id: `${route}-mobile-dark`, route, viewport: 'mobile', theme: 'dark', ...extra }),
    mkCp({ id: `${route}-mobile-light`, route, viewport: 'mobile', theme: 'light', ...extra }),
  ];

  // Split coverage: /a desktop-only + /b mobile-only.
  const splitTrace: MatrixTrace = {
    checkpoints: [
      mkCp({ id: 'a-d-d', route: '/a', viewport: 'desktop', theme: 'dark' }),
      mkCp({ id: 'a-d-l', route: '/a', viewport: 'desktop', theme: 'light' }),
      mkCp({ id: 'b-m-d', route: '/b', viewport: 'mobile', theme: 'dark' }),
      mkCp({ id: 'b-m-l', route: '/b', viewport: 'mobile', theme: 'light' }),
    ],
  };

  // Existing behavior without requiredRoutes (or empty requiredRoutes) stays identical: union passes.
  assert.equal(assertMatrixTrace(splitTrace).ok, true);
  assert.equal(assertMatrixTrace(splitTrace, { requiredRoutes: [] }).ok, true);

  // With requiredRoutes: ['/a', '/b'], cross-route union borrowing MUST fail per-route.
  const splitFail = assertMatrixTrace(splitTrace, { requiredRoutes: ['/a', '/b'] });
  assert.equal(splitFail.ok, false);
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_VIEWPORT_COVERAGE' && f.detail.includes('route "/a"') && f.detail.includes('"mobile"')));
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_MATRIX_CELL' && f.detail.includes('route "/a"') && f.detail.includes('mobile/dark')));
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_MATRIX_CELL' && f.detail.includes('route "/a"') && f.detail.includes('mobile/light')));
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_VIEWPORT_COVERAGE' && f.detail.includes('route "/b"') && f.detail.includes('"desktop"')));
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_MATRIX_CELL' && f.detail.includes('route "/b"') && f.detail.includes('desktop/dark')));
  assert.ok(splitFail.failures.some((f) => f.code === 'MISSING_MATRIX_CELL' && f.detail.includes('route "/b"') && f.detail.includes('desktop/light')));

  // Complete /a with missing /b MUST fail with MISSING_ROUTE_COVERAGE for /b.
  const missingB = assertMatrixTrace(
    { checkpoints: routeCheckpoints('/a') },
    { requiredRoutes: ['/a', '/b'] },
  );
  assert.equal(missingB.ok, false);
  assert.equal(missingB.failures.length, 1);
  assert.equal(missingB.failures[0]?.code, 'MISSING_ROUTE_COVERAGE');
  assert.match(missingB.failures[0]?.detail ?? '', /required route "\/b" has 0 passing checkpoints/);

  // Embedded host split across routes (/a embedded, /b standalone) MUST fail per-route MISSING_EMBEDDED_SURFACE.
  const splitEmbed = assertMatrixTrace(
    { checkpoints: [...routeCheckpoints('/a'), ...routeCheckpoints('/b', { surfaceMode: 'standalone' })] },
    { requiredRoutes: ['/a', '/b'], requireEmbeddedHost: true },
  );
  assert.equal(splitEmbed.ok, false);
  assert.ok(splitEmbed.failures.some((f) => f.code === 'MISSING_EMBEDDED_SURFACE' && f.detail.includes('route "/b"') && f.detail.includes('"desktop"')));
  assert.ok(splitEmbed.failures.some((f) => f.code === 'MISSING_EMBEDDED_SURFACE' && f.detail.includes('route "/b"') && f.detail.includes('"mobile"')));

  // Both /a and /b independently complete PASSES.
  const bothComplete = requireCleanMatrixTrace(
    { checkpoints: [...routeCheckpoints('/a'), ...routeCheckpoints('/b')], summaryVerdict: 'PASS' },
    { requiredRoutes: ['/a', '/b'], requireEmbeddedHost: true },
  );
  assert.equal(bothComplete.ok, true);
  assert.equal(bothComplete.passedCheckpoints, 8);
});

test('auditViewportLayout catches empty samples, horizontal overflow, off-screen clipping, and mobile tap targets < 44px', () => {
  const empty = auditViewportLayout([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.checked, 0);
  assert.equal(empty.failures[0]?.code, 'EMPTY_LAYOUT_SAMPLES');
  assert.equal(empty.failures[0]?.where, '<none>');

  const broken = auditViewportLayout([
    {
      viewport: 'mobile',
      route: '/dashboard',
      clientWidth: 390,
      scrollWidth: 428,
      elements: [
        { selector: '.drawer', left: -12, right: 200 },
        { selector: '.badge', left: 320, right: 410 },
      ],
      tapTargets: [
        { selector: 'button.close', width: 32, height: 44 },
        { selector: 'a.chip', width: 48, height: 36 },
      ],
    },
  ]);
  assert.equal(broken.ok, false);
  assert.equal(broken.checked, 1);
  assert.equal(broken.failures.length, 5);
  assert.equal(broken.failures[0]?.code, 'HORIZONTAL_OVERFLOW');
  assert.match(broken.failures[0]?.detail ?? '', /scrollWidth=428px > clientWidth=390px/);
  assert.equal(broken.failures[1]?.code, 'OFFSCREEN_CLIPPING');
  assert.equal(broken.failures[2]?.code, 'OFFSCREEN_CLIPPING');
  assert.equal(broken.failures[3]?.code, 'TAP_TARGET_TOO_SMALL');
  assert.match(broken.failures[3]?.detail ?? '', /32x44px/);
  assert.equal(broken.failures[4]?.code, 'TAP_TARGET_TOO_SMALL');
  assert.match(broken.failures[4]?.detail ?? '', /48x36px/);

  // Healthy mobile (44x44 tap target, no overflow) + desktop (<44px desktop icon allowed) pass cleanly.
  const healthy = auditViewportLayout([
    {
      viewport: 'mobile',
      route: '/dashboard',
      clientWidth: 390,
      scrollWidth: 390,
      elements: [{ selector: '.card', left: 0, right: 390 }],
      tapTargets: [{ selector: 'button.primary', width: 44, height: 44 }],
    },
    {
      viewport: 'desktop',
      route: '/dashboard',
      clientWidth: 1440,
      scrollWidth: 1440,
      tapTargets: [{ selector: 'button.icon-sm', width: 28, height: 28 }],
    },
  ]);
  assert.equal(healthy.ok, true, JSON.stringify(healthy.failures));
  assert.equal(healthy.checked, 2);
});

test('scanHostGatedFlags hits query-override rollout traps, skips server-side guards, and passes localhost-true parity', () => {
  const brokenFiles = [
    {
      path: 'src/flags/rollout.ts',
      content: [
        "const LIVE_HOSTS = new Set(['prod.example.com']);",
        'const ON_LIVE = true;',
        'export function rolloutOn(where: { hostname: string; search: string }): boolean {',
        '  if (LIVE_HOSTS.has(where.hostname)) return ON_LIVE;',
        "  return new URLSearchParams(where.search).get('v2') === '1';",
        '}',
        "export const enabled = typeof window !== 'undefined' && rolloutOn(window.location);",
      ].join('\n'),
    },
    {
      path: 'src/flags/vite-env.ts',
      content: [
        "const live = ['prod.example.com'];",
        'export const useV2 = (): boolean => live.includes(location.hostname) && Boolean(globalThis);',
      ].join('\n'),
    },
    {
      path: 'src/flags/explicit-false.ts',
      content: [
        "const LIVE_HOSTS = new Set(['prod.example.com']);",
        'export function useCards(): boolean {',
        '  const host = window.location.hostname;',
        "  if (host === 'localhost') return false;",
        '  return LIVE_HOSTS.has(host);',
        '}',
      ].join('\n'),
    },
  ];
  const broken = scanHostGatedFlags(brokenFiles);
  assert.equal(broken.ok, false);
  assert.equal(broken.scannedFiles, 3);
  assert.equal(broken.findings.length, 3);
  assert.equal(broken.findings[0]?.rule, 'HOST_GATED_LOCALHOST_TRAP');
  assert.equal(broken.findings[0]?.path, 'src/flags/rollout.ts');
  assert.equal(broken.findings[0]?.line, 4);
  assert.match(broken.findings[0]?.snippet ?? '', /LIVE_HOSTS\.has/);
  assert.match(broken.findings[0]?.fix ?? '', /localhost/);

  // Server-side fail-closed LIVE guard (no window/document/location) MUST NOT hit!
  const safeFiles = [
    {
      path: 'api/dev-agent.ts',
      content: [
        "export const LIVE_HOSTS = ['app.example.com'];",
        "export const isLiveHost = (host: string): boolean => LIVE_HOSTS.includes(host.toLowerCase());",
      ].join('\n'),
    },
    {
      path: 'src/flags/local-parity.ts',
      content: [
        "const LIVE_HOSTS = new Set(['prod.example.com']);",
        'export function useNewShell(): boolean {',
        '  const host = window.location.hostname;',
        "  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.test')) return true;",
        '  return LIVE_HOSTS.has(host);',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/flags/commented.ts',
      content: [
        '/* LIVE_HOSTS.has(window.location.hostname) && ON_LIVE = true */',
        '// LIVE_HOSTS.has(window.location.hostname)',
        'export const note = "const ON_LIVE = true; LIVE_HOSTS.has(window.location.hostname);";',
      ].join('\n'),
    },
  ];
  const safe = scanHostGatedFlags(safeFiles);
  assert.equal(safe.ok, true, JSON.stringify(safe.findings));
  assert.equal(safe.scannedFiles, 3);
});

test('scanApexLiveHostBypass catches LIVE-list bypasses (including fake isLiveHost & RegExp) and skips generic domain lists', () => {
  const brokenFiles = [
    {
      path: 'apps/web-build/paths.ts',
      content: [
        'export function appUrl(host: string, live: readonly string[]): boolean {',
        '  return live.some((h) => host === h || host.endsWith(`.${h}`));',
        '}',
      ].join('\n'),
    },
    {
      path: 'pillars/shield/fence.ts',
      content: [
        'const matches = (h: string, d: string): boolean => h === d || h.endsWith(`.${d}`);',
        'export function blocked(host: string, liveDenyList: () => readonly string[]): boolean {',
        '  return liveDenyList().some((d) => matches(host, d));',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/net/loop-bypass.ts',
      content: [
        'export function check(host: string, liveHosts: readonly string[]): boolean {',
        "  for (const h of liveHosts) { if (host === h || host.endsWith('.' + h)) return true; }",
        '  return false;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/net/fake-helper.ts',
      content: [
        'export function isLiveHost(): boolean { return true; }',
        "export const leak = (host: string, live: readonly string[]): boolean => live.some(function (h) { return host === h || host.endsWith('.' + h); });",
      ].join('\n'),
    },
    {
      path: 'src/net/regex-bypass.ts',
      content: [
        'export function matchApex(host: string, liveApex: string): boolean {',
        "  return new RegExp('(^|\\\\.)' + liveApex + '$').test(host);",
        '}',
      ].join('\n'),
    },
  ];

  const broken = scanApexLiveHostBypass(brokenFiles);
  assert.equal(broken.ok, false);
  assert.equal(broken.findings.length, 5);
  assert.equal(broken.findings[0]?.rule, 'APEX_LIVE_HOST_BYPASS');
  assert.equal(broken.findings[0]?.path, 'apps/web-build/paths.ts');
  assert.equal(broken.findings[0]?.line, 2);
  assert.match(broken.findings[0]?.snippet ?? '', /live\.some/);
  assert.match(broken.findings[0]?.fix ?? '', /isLiveHost/);

  // Ordinary domain allow-lists + canonical exact-apex live-hosts.ts MUST NOT hit!
  const cleanFiles = [
    {
      path: 'packages/db/live-hosts.ts',
      content: [
        'export function isLiveHost(host: string, live: readonly string[]): boolean {',
        "  const exact = new Set(live.filter((h) => h.split('.').length === 2));",
        "  return live.some((h) => (exact.has(h) ? host === h : host === h || host.endsWith('.' + h)));",
        '}',
      ].join('\n'),
    },
    {
      path: 'features/mail/domains.ts',
      content: [
        'export const isMailDomain = (host: string, mailDomains: readonly string[]): boolean =>',
        "  mailDomains.some((d) => host === d || host.endsWith('.' + d));",
      ].join('\n'),
    },
    {
      path: 'media/rtmp.ts',
      content: [
        'export const isIngest = (host: string, rtmpHosts: readonly string[]): boolean =>',
        "  rtmpHosts.some((h) => host === h || host.endsWith('.' + h));",
      ].join('\n'),
    },
    {
      path: 'src/net/caller.ts',
      content: "import { isLiveHost } from '../packages/db/live-hosts.ts';\nexport const blocks = (h: string, l: readonly string[]) => isLiveHost(h, l);\n",
    },
  ];

  const clean = scanApexLiveHostBypass(cleanFiles);
  assert.equal(clean.ok, true, JSON.stringify(clean.findings));

  // Custom canonicalHelper respected: file defining custom helper with exact-apex guard passes; without it fails.
  const customOk = scanApexLiveHostBypass(
    [{
      path: 'src/custom-policy.ts',
      content: [
        'export function isProdHost(host: string, live: readonly string[]): boolean {',
        "  if (host.startsWith('dev.')) return false;",
        "  return live.some((h) => host === h || host.endsWith('.' + h));",
        '}',
      ].join('\n'),
    }],
    'isProdHost',
  );
  assert.equal(customOk.ok, true);
  const canonicalEntry = cleanFiles[0];
  assert.ok(canonicalEntry !== undefined);
  assert.equal(scanApexLiveHostBypass([canonicalEntry], 'isProdHost').ok, false);
});
