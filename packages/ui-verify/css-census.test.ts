// Planted-fault tests for pure CSS parser, dead-code census, and surgical --fix mode.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCssCensus } from './css-census.ts';
import { parseCss, splitSelectorList } from './css-parse.ts';

test('splitSelectorList preserves commas inside :is() and strings', () => {
  const parts = splitSelectorList(':is(.a, .b), input[data-x="1,2"], .c');
  assert.deepEqual(parts.map((p) => p.text), [':is(.a, .b)', 'input[data-x="1,2"]', '.c']);
});

test('parseCss extracts @layer statement order and nested rules', () => {
  const ast = parseCss('@layer reset, base, components;\n@layer base { .btn { color: red; } }');
  assert.equal(ast.nodes.length, 2);
  assert.equal(ast.nodes[0]?.kind, 'at-rule');
  assert.equal(ast.nodes[1]?.kind, 'at-rule');
});

test('catches dead rule, dead selector, unused --foo, dead @keyframes, orphan sheet, empty sheet', () => {
  const cssFiles = [
    {
      path: 'styles/main.css',
      content: [
        '@layer reset, base, components;',
        ':root {',
        '  --used-color: #111;',
        '  --foo: #999;',
        '}',
        '@layer base {',
        '  .card {',
        '    color: var(--used-color);',
        '    animation: pulse 1s ease infinite;',
        '  }',
        '  .card, .ghost-card {',
        '    padding: 4px;',
        '  }',
        '  .unused-banner {',
        '    display: block;',
        '  }',
        '  .tier-gold {',
        '    border-color: gold;',
        '  }',
        '  input::-webkit-slider-thumb, input::-moz-range-thumb {',
        '    width: 12px;',
        '  }',
        '}',
        '@keyframes pulse {',
        '  from { opacity: 1; }',
        '  to { opacity: 0.5; }',
        '}',
        '@keyframes unused-spin {',
        '  from { transform: rotate(0deg); }',
        '  to { transform: rotate(360deg); }',
        '}',
      ].join('\n'),
    },
    {
      path: 'styles/orphan.css',
      content: '.only-here { color: red; }',
    },
    {
      path: 'styles/empty.css',
      content: '/* nothing here */',
    },
    {
      path: 'styles/layers-only.css',
      content: '@layer reset, base;',
    },
  ];

  const sources = [
    {
      path: 'src/index.html',
      content: '<link rel="stylesheet" href="styles/main.css">'
        + '<link rel="stylesheet" href="styles/empty.css">'
        + '<link rel="stylesheet" href="styles/layers-only.css">'
        + '<div class="card"></div>',
    },
    {
      path: 'src/tier.ts',
      content: 'export const tierClass = (x: string) => `tier-${x}`;',
    },
  ];

  const report = runCssCensus(cssFiles, sources, { fix: true });
  assert.equal(report.ok, false);

  const has = (kind: string, name: string): boolean =>
    report.findings.some((f) => f.kind === kind && f.name === name);

  assert.equal(has('dead-rule', '.unused-banner'), true, JSON.stringify(report.findings));
  assert.equal(has('dead-selector', '.ghost-card'), true, JSON.stringify(report.findings));
  assert.equal(has('unused-token', '--foo'), true, JSON.stringify(report.findings));
  assert.equal(has('dead-keyframes', 'unused-spin'), true, JSON.stringify(report.findings));
  assert.equal(has('orphan-sheet', 'styles/orphan.css'), true, JSON.stringify(report.findings));
  assert.equal(has('empty-sheet', 'styles/empty.css'), true, JSON.stringify(report.findings));
  // Layer-only anchor sheet must NOT be flagged as empty
  assert.equal(has('empty-sheet', 'styles/layers-only.css'), false);
  // Live items & runtime prefix must NOT be flagged
  assert.equal(has('unused-token', '--used-color'), false);
  assert.equal(has('dead-keyframes', 'pulse'), false);
  assert.equal(has('dead-rule', '.tier-gold'), false);

  // Verify --fix output preserves @layer order, vendor-pseudo selector list, and runtime prefix
  const fixedMain = report.fixedFiles.find((f) => f.path === 'styles/main.css');
  assert.ok(fixedMain);
  assert.equal(fixedMain.changed, true);
  assert.match(fixedMain.content, /@layer reset, base, components;/);
  assert.match(fixedMain.content, /@layer base \{/);
  assert.match(fixedMain.content, /input::-webkit-slider-thumb, input::-moz-range-thumb/);
  assert.match(fixedMain.content, /\.tier-gold/);
  assert.match(fixedMain.content, /--used-color/);
  assert.match(fixedMain.content, /@keyframes pulse/);
  // Dead code removed by --fix
  assert.doesNotMatch(fixedMain.content, /\.unused-banner/);
  assert.doesNotMatch(fixedMain.content, /\.ghost-card/);
  assert.doesNotMatch(fixedMain.content, /--foo:/);
  assert.doesNotMatch(fixedMain.content, /@keyframes unused-spin/);
});
