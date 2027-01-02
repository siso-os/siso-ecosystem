import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditHtmlLayerOrder,
  auditResetCascadeRegression,
  type ComputedControlSample,
} from './css-layer-order-guard.ts';

test('auditHtmlLayerOrder: body stylesheet links, preload-as-style, body reset style, comments, and no-head HTML', () => {
  const brokenHtml = [
    '<!doctype html>',
    '<html><head><title>App</title></head>',
    '<body><link rel="stylesheet" href="/assets/app.css"><link rel="icon" href="/favicon.ico"></body></html>',
  ].join('\n');
  const broken = auditHtmlLayerOrder(brokenHtml);
  assert.equal(broken.ok, false);
  assert.equal(broken.bodyStylesheetCount, 1);
  assert.deepEqual(broken.headDeclaredLayers, []);
  const v = broken.violations[0];
  assert.ok(v !== undefined);
  assert.equal(v.code, 'BODY_STYLESHEET_WITHOUT_HEAD_LAYER_ANCHOR');
  assert.equal(v.where, 'html:<body>');
  assert.match(v.detail, /1 stylesheet trigger/);
  assert.match(v.fix, /@layer reset/);

  const preloadBody = [
    '<html><head><title>App</title></head><body>',
    '<link rel="preload" as="style" href="/assets/app.css" onload="this.rel=\'stylesheet\'">',
    '</body></html>',
  ].join('\n');
  const preloadRes = auditHtmlLayerOrder(preloadBody);
  assert.equal(preloadRes.ok, false);
  assert.equal(preloadRes.bodyStylesheetCount, 1);
  assert.equal(preloadRes.violations[0]?.code, 'BODY_STYLESHEET_WITHOUT_HEAD_LAYER_ANCHOR');

  const bodyResetStyle = [
    '<html><head><link rel="stylesheet" href="/assets/kit.css"></head>',
    '<body><style>/* late reset */ @layer reset { button { all: unset; } }</style></body></html>',
  ].join('\n');
  const bodyResetRes = auditHtmlLayerOrder(bodyResetStyle);
  assert.equal(bodyResetRes.ok, false);
  assert.equal(bodyResetRes.bodyStylesheetCount, 1);

  const headStyleThenBodyReset = [
    '<html><head><style>.a { color: red; }</style></head>',
    '<body><style>@layer reset { button { all: unset; } }</style></body></html>',
  ].join('\n');
  assert.equal(auditHtmlLayerOrder(headStyleThenBodyReset).ok, false);

  const zeroHeadStylesWithBodyReset = '<html><head></head><body><style>@layer reset { * { margin: 0; } }</style></body></html>';
  assert.equal(auditHtmlLayerOrder(zeroHeadStylesWithBodyReset).ok, true);

  const bodyNormalStyleOnly = '<html><head><link rel="stylesheet" href="/a.css"></head><body><style>.normal { color: blue; }</style></body></html>';
  assert.equal(auditHtmlLayerOrder(bodyNormalStyleOnly).ok, true);

  const noHeadBodyHidesAnchor = '<body><style>@layer reset, base;</style><link rel="stylesheet" href="/a.css"></body>';
  const noHeadRes = auditHtmlLayerOrder(noHeadBodyHidesAnchor);
  assert.equal(noHeadRes.ok, false);
  assert.equal(noHeadRes.bodyStylesheetCount, 1);

  const splitCommentLink = '<html><head></head><body><link rel="style<!-- c -->sheet" href="/a.css"></body></html>';
  assert.equal(auditHtmlLayerOrder(splitCommentLink).ok, false);

  const fragmentOnly = '<style>@layer reset, base;</style><div>hi</div>';
  assert.equal(auditHtmlLayerOrder(fragmentOnly).ok, true);

  const fixedHtml = [
    '<html><head><style>@layer reset, /* keep clean */ base, kit, app, utilities, overrides;</style></head>',
    '<body><!-- <link rel="stylesheet" href="/ignored.css"> --><link href="/assets/app.css" rel="stylesheet"></body></html>',
  ].join('\n');
  const fixed = auditHtmlLayerOrder(fixedHtml);
  assert.equal(fixed.ok, true, JSON.stringify(fixed.violations));
  assert.equal(fixed.bodyStylesheetCount, 1);
  assert.deepEqual(fixed.headDeclaredLayers, ['reset', 'base', 'kit', 'app', 'utilities', 'overrides']);
});

test('auditHtmlLayerOrder: Tailwind v4, custom layerOrder, Vite head <link> CSS, @import layer() inversion, and multi-bundle reset', () => {
  const twHtml = [
    '<html><head><style>@layer theme, base, components, utilities;</style></head>',
    '<body><link rel="stylesheet" href="/assets/tw.css"></body></html>',
  ].join('\n');
  const twRes = auditHtmlLayerOrder(twHtml);
  assert.equal(twRes.ok, true, JSON.stringify(twRes.violations));
  assert.deepEqual(twRes.headDeclaredLayers, ['theme', 'base', 'components', 'utilities']);

  const twInverted = auditHtmlLayerOrder(
    '<html><head><style>@layer utilities, base, theme;</style></head><body><link rel="stylesheet" href="/a.css"></body></html>',
  );
  assert.equal(twInverted.ok, false);
  assert.equal(twInverted.violations[0]?.code, 'HEAD_LAYER_ORDER_INVERTED');
  assert.equal(twInverted.violations[0]?.where, 'html:<head>');
  assert.match(twInverted.violations[0]?.detail ?? '', /utilities before base|base before theme/);
  assert.match(twInverted.violations[0]?.fix ?? '', /@layer reset/);

  const twMinimal = auditHtmlLayerOrder(
    '<html><head><style>@layer theme, utilities;</style></head><body><link rel="stylesheet" href="/a.css"></body></html>',
  );
  assert.equal(twMinimal.ok, true);

  const customHtml = '<html><head><style>@layer tokens, surface, widgets;</style></head><body><link rel="stylesheet" href="/a.css"></body></html>';
  assert.equal(auditHtmlLayerOrder(customHtml, [], { layerOrder: ['tokens', 'surface'] }).ok, true);
  assert.equal(auditHtmlLayerOrder(customHtml, [], { layerOrder: ['widgets', 'tokens'] }).ok, false);

  const viteHeadHtml = [
    '<html><head><link rel="stylesheet" href="/assets/main.css?v=1"></head>',
    '<body><link rel="stylesheet" href="/assets/lazy.css"></body></html>',
  ].join('');
  const viteCss = [{ name: 'dist/assets/main.css', content: '@layer reset, base, app;\n@layer reset { * { box-sizing: border-box; } }' }];
  const viteRes = auditHtmlLayerOrder(viteHeadHtml, viteCss);
  assert.equal(viteRes.ok, true, JSON.stringify(viteRes.violations));
  assert.deepEqual(viteRes.headDeclaredLayers, ['reset', 'base', 'app']);

  const mismatchedFirstCss = auditHtmlLayerOrder(viteHeadHtml, [
    { name: 'dist/assets/other.css', content: '@layer reset, base, app;' },
    { name: 'dist/assets/main.css', content: '.btn { color: red; }' },
  ]);
  assert.equal(mismatchedFirstCss.ok, false);

  const importBeforeAnchor = '<html><head><style>@import url(/k.css) layer(kit); @layer reset, kit;</style></head><body></body></html>';
  const importInv = auditHtmlLayerOrder(importBeforeAnchor);
  assert.equal(importInv.ok, false);
  assert.equal(importInv.violations[0]?.code, 'HEAD_LAYER_ORDER_INVERTED');
  assert.deepEqual(importInv.headDeclaredLayers, ['kit', 'reset']);

  const multiBundleNoAnchor = auditHtmlLayerOrder(
    '<html><head><link rel="stylesheet" href="/a.css"></head><body></body></html>',
    [
      { name: 'a.css', content: '@layer app { .x { color: red; } }' },
      { name: 'b.css', content: '@layer reset { button { all: unset; } }' },
    ],
  );
  assert.equal(multiBundleNoAnchor.ok, false);
  assert.equal(multiBundleNoAnchor.violations[0]?.code, 'LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR');
  assert.match(multiBundleNoAnchor.violations[0]?.detail ?? '', /@layer reset/);
  assert.match(multiBundleNoAnchor.violations[0]?.fix ?? '', /Pin `@layer reset/);

  const explicitLazy = auditHtmlLayerOrder('<html><head></head><body></body></html>', [], { hasLazyCssChunks: true });
  assert.equal(explicitLazy.ok, false);
  assert.equal(explicitLazy.violations[0]?.code, 'LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR');
});

test('auditHtmlLayerOrder: CSP style-src self <link> layer anchor, mounted prefixes, relative hrefs, and late/post-rule rejection', () => {
  const cspMountedHtml = [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/ui/shared/layers.css">',
    '<link rel="stylesheet" href="/ui/shared/reset.css">',
    '</head><body><div id="root"></div></body></html>',
  ].join('\n');
  const cspCss = [
    { name: 'apps/app-a/shared/layers.css', content: '@charset "utf-8";\n@layer reset, base, kit, app, utilities, overrides;\n' },
    { name: 'apps/app-a/shared/reset.css', content: '@layer reset { button { all: unset; } }\n' },
  ];
  const cspOk = auditHtmlLayerOrder(cspMountedHtml, cspCss, { htmlPath: 'apps/app-a/pages/index.html' });
  assert.equal(cspOk.ok, true, JSON.stringify(cspOk.violations));
  assert.deepEqual(cspOk.headDeclaredLayers, ['reset', 'base', 'kit', 'app', 'utilities', 'overrides']);

  const relHtml = '<html><head><link rel="stylesheet" href="../shared/layers.css"></head><body></body></html>';
  const relOk = auditHtmlLayerOrder(relHtml, cspCss, { htmlPath: 'apps/app-a/pages/index.html' });
  assert.equal(relOk.ok, true, JSON.stringify(relOk.violations));

  // Rule before @layer statement MUST NOT count as a valid prelude anchor.
  const lateStmtCss = [
    { name: 'apps/app-a/shared/layers.css', content: '.btn { color: red; }\n@layer reset, base, kit, app;\n' },
    { name: 'apps/app-a/shared/reset.css', content: '@layer reset { button { all: unset; } }\n' },
  ];
  const lateStmt = auditHtmlLayerOrder(cspMountedHtml, lateStmtCss, { htmlPath: 'apps/app-a/pages/index.html' });
  assert.equal(lateStmt.ok, false);
  assert.equal(lateStmt.violations[0]?.code, 'LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR');

  // Earlier <link> opening an @layer block before layers.css MUST fail.
  const wrongOrderHtml = [
    '<html><head>',
    '<link rel="stylesheet" href="/ui/shared/kit.css">',
    '<link rel="stylesheet" href="/ui/shared/layers.css">',
    '</head><body></body></html>',
  ].join('\n');
  const wrongOrder = auditHtmlLayerOrder(wrongOrderHtml, [
    { name: 'apps/app-a/shared/kit.css', content: '@layer kit { .btn { padding: 8px; } }\n' },
    { name: 'apps/app-a/shared/layers.css', content: '@layer reset, base, kit, app;\n' },
    { name: 'apps/app-a/shared/reset.css', content: '@layer reset { button { all: unset; } }\n' },
  ], { htmlPath: 'apps/app-a/pages/index.html' });
  assert.equal(wrongOrder.ok, false);
  assert.equal(wrongOrder.violations[0]?.code, 'LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR');
});

test('auditHtmlLayerOrder: unexpanded relative @import (./, ../, bare) inside/after @layer, respecting comments and escaped quotes', () => {
  const headAnchored = '<html><head><style>@layer reset, base, kit, app;</style></head><body><link rel="stylesheet" href="/m.css"></body></html>';

  const brokenCss = [
    '@layer reset { /* comment with } and "quote" */ button { all: unset; } }',
    '@layer kit {',
    '  .multiline { content: "line1\nline2"; }',
    "  @import './tokens.css';",
    "  @import 'bare-local.css';",
    '  @media (min-width: 640px) { .a { color: blue; } }',
    '}',
    '@import "../shared/theme.css";',
    "@import url('late-bare.css');",
    '@import url("https://cdn.example.test/font.css");',
  ].join('\n');

  const broken = auditHtmlLayerOrder(headAnchored, [{ name: 'src/styles/app.css', content: brokenCss }]);
  assert.equal(broken.ok, false);
  assert.equal(broken.violations.length, 4);
  assert.equal(broken.violations[0]?.where, 'src/styles/app.css:5');
  assert.match(broken.violations[0]?.detail ?? '', /inside an @layer block/);
  assert.equal(broken.violations[1]?.where, 'src/styles/app.css:6');
  assert.match(broken.violations[1]?.detail ?? '', /bare-local\.css/);
  assert.equal(broken.violations[2]?.where, 'src/styles/app.css:9');
  assert.match(broken.violations[2]?.detail ?? '', /after an @layer block/);
  assert.equal(broken.violations[3]?.where, 'src/styles/app.css:10');
  assert.match(broken.violations[3]?.fix ?? '', /Inline or hoist/);

  const cleanCss = [
    '@layer reset, base, kit;',
    "/* multi-line\n @import './commented.css'; */",
    "@import './hoisted-top.css';",
    '@layer kit {',
    '  .badge::after { content: "escaped \\" @import \'./in-string.css\'"; }',
    '  .btn { border-radius: 8px; padding: 0 16px; }',
    '}',
  ].join('\n');
  const clean = auditHtmlLayerOrder(headAnchored, [{ name: 'src/styles/clean.css', content: cleanCss }]);
  assert.equal(clean.ok, true, JSON.stringify(clean.violations));
});

test('auditResetCascadeRegression: kills empty, full-nuke, partial-styled primary buttons, slash-alpha, and bordered controls', () => {
  const empty = auditResetCascadeRegression([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.checked, 0);
  assert.equal(empty.violations[0]?.code, 'EMPTY_CONTROL_SAMPLES');
  assert.equal(empty.violations[0]?.selector, '<none>');
  assert.equal(empty.violations[0]?.role, 'none');
  assert.match(empty.violations[0]?.detail ?? '', /0 computed control samples/);
  assert.match(empty.violations[0]?.fix ?? '', /Capture computed styles/);

  const nuked: readonly ComputedControlSample[] = [
    { selector: 'button.a', role: 'primary-button', backgroundColor: 'rgba(0, 0, 0, 0)', borderRadius: '0px', paddingLeft: '0px', borderWidth: '0px' },
    { selector: 'button.b', role: 'primary-button', backgroundColor: 'transparent', borderRadius: 'none', paddingLeft: '0rem', borderWidth: '0px' },
    { selector: 'button.c', role: 'primary-button', backgroundColor: 'rgb(0 0 0 / 0%)', borderRadius: '0px 0px', paddingLeft: '0', borderWidth: '0px' },
    { selector: 'input.email', role: 'bordered-input', backgroundColor: 'rgb(255, 255, 255)', borderRadius: '6px', paddingLeft: '12px', borderWidth: '0px' },
    { selector: '.card-sel', role: 'selected-card', backgroundColor: 'rgb(24, 24, 27)', borderRadius: '10px', paddingLeft: '16px', borderWidth: '0px 0px' },
  ];
  const bad = auditResetCascadeRegression(nuked);
  assert.equal(bad.ok, false);
  assert.equal(bad.checked, 5);
  assert.equal(bad.violations.length, 5);
  assert.equal(bad.violations[0]?.code, 'PRIMARY_BUTTON_RESET_NUKE');
  assert.equal(bad.violations[0]?.selector, 'button.a');
  assert.equal(bad.violations[0]?.role, 'primary-button');
  assert.match(bad.violations[0]?.detail ?? '', /bg=rgba\(0, 0, 0, 0\)/);
  assert.match(bad.violations[0]?.fix ?? '', /Anchor `@layer reset`/);
  assert.equal(bad.violations[3]?.code, 'BORDERED_CONTROL_RESET_NUKE');
  assert.equal(bad.violations[3]?.selector, 'input.email');
  assert.equal(bad.violations[3]?.role, 'bordered-input');
  assert.match(bad.violations[3]?.detail ?? '', /collapsed borderWidth=0px/);
  assert.match(bad.violations[3]?.fix ?? '', /bordered inputs or cards/);

  // Partial-styled primary buttons & non-zero alpha MUST NOT false-positive (kills or-to-and & alpha mutants).
  const healthy: readonly ComputedControlSample[] = [
    { selector: 'btn.solid', role: 'primary-button', backgroundColor: 'rgb(37, 99, 235)', borderRadius: '0px', paddingLeft: '0px', borderWidth: '0px' },
    { selector: 'btn.rgba', role: 'primary-button', backgroundColor: 'rgba(37, 99, 235, 0.8)', borderRadius: '0px', paddingLeft: '0px', borderWidth: '0px' },
    { selector: 'btn.slash', role: 'primary-button', backgroundColor: 'rgb(37 99 235 / 50%)', borderRadius: '0px', paddingLeft: '0px', borderWidth: '0px' },
    { selector: 'btn.rounded', role: 'primary-button', backgroundColor: 'rgba(0, 0, 0, 0)', borderRadius: '8px', paddingLeft: '0px', borderWidth: '0px' },
    { selector: 'btn.padded', role: 'primary-button', backgroundColor: 'rgba(0, 0, 0, 0)', borderRadius: '0px', paddingLeft: '12px', borderWidth: '0px' },
    { selector: 'input.ok', role: 'bordered-input', backgroundColor: 'rgb(255, 255, 255)', borderRadius: '6px', paddingLeft: '12px', borderWidth: '1px' },
    { selector: '.card.ok', role: 'selected-card', backgroundColor: 'rgb(24, 24, 27)', borderRadius: '10px', paddingLeft: '16px', borderWidth: '2px' },
  ];
  const ok = auditResetCascadeRegression(healthy);
  assert.equal(ok.ok, true, JSON.stringify(ok.violations));
  assert.equal(ok.checked, 7);
});
