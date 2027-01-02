// Planted-fault and clean tests for the deterministic WCAG 2.2 AA accessibility gate (siso.a11y-gate/1).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseStrictJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-compliance.ts';
import {
  A11Y_GATE_SCHEMA,
  DEFAULT_A11Y_CONFIG,
  auditAccessibility,
  contrastRatio,
  parseA11yConfig,
  parseColor,
  relativeLuminance,
} from './index.ts';
import type { A11yGateConfig, Finding, SourceFile } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const src = (path: string, text: string): SourceFile => ({ path, text });

const CLEAN_HTML = src(
  'public/index.html',
  [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <title>Accessible Portal</title>',
    '    <style>',
    '      body { color: #111111; background-color: #ffffff; }',
    '      button:focus { outline: none; }',
    '      button:focus-visible { outline: 2px solid #005fcc; }',
    '    </style>',
    '  </head>',
    '  <body>',
    '    <main>',
    '      <h1>Portal Overview</h1>',
    '      <h2>Profile</h2>',
    '      <img src="/avatar.png" alt="Account avatar" />',
    '      <img src="/divider.svg" alt="" role="presentation" />',
    '      <label for="email">Email</label>',
    '      <input id="email" type="email" />',
    '      <label>Region <select><option>EU</option></select></label>',
    '      <textarea aria-label="Notes"></textarea>',
    '      <button type="button" aria-label="Close"><svg><path d="M0 0" /></svg></button>',
    '      <a href="/home">Home</a>',
    '    </main>',
    '  </body>',
    '</html>',
  ].join('\n'),
);

const CLEAN_TSX = src(
  'src/Card.tsx',
  [
    'export function Card({ count, onSelect }: { count: number; onSelect: () => void }) {',
    '  const items: Array<string> = [];',
    '  return (',
    '    <section>',
    '      <h2>Items ({items.length})</h2>',
    '      <h3>Details</h3>',
    '      <img src="/logo.png" alt="Brand mark" />',
    '      <img src="/bg.svg" alt="" aria-hidden="true" />',
    '      <button onClick={() => count > 0 && onSelect()} aria-label="Open menu"><MenuIcon /></button>',
    '      <button><SaveIcon /> Save</button>',
    '      <a href="/docs" title="Documentation"><BookIcon /></a>',
    '      <label htmlFor="search-box">Search</label>',
    '      <input id="search-box" type="search" />',
    '      <input type="hidden" name="csrf" value="tok" />',
    '      <div role="button" tabIndex={0} onClick={() => onSelect()} onKeyDown={(e) => e.key === "Enter" && onSelect()}>Trigger</div>',
    '    </section>',
    '  );',
    '}',
  ].join('\n'),
);

test('a11y: exact WCAG 2.2 relative luminance and contrastRatio math for hex and rgb inputs', () => {
  assert.deepEqual(parseColor('#fff'), { r: 255, g: 255, b: 255 });
  assert.deepEqual(parseColor('#000000'), { r: 0, g: 0, b: 0 });
  assert.deepEqual(parseColor('rgb(118, 118, 118)'), { r: 118, g: 118, b: 118 });
  assert.deepEqual(parseColor('rgba(255, 255, 255, 1)'), { r: 255, g: 255, b: 255 });
  assert.equal(parseColor('rgba(0, 0, 0, 0.5)'), null);
  assert.equal(parseColor('#12345'), null);

  assert.equal(relativeLuminance({ r: 0, g: 0, b: 0 }), 0);
  assert.equal(relativeLuminance({ r: 255, g: 255, b: 255 }), 1);

  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1);

  const passNormal = contrastRatio('#767676', '#ffffff');
  assert.ok(passNormal !== null && passNormal >= 4.5 && passNormal < 4.6);

  const failNormalPassLarge = contrastRatio('#777777', '#ffffff');
  assert.ok(failNormalPassLarge !== null && failNormalPassLarge < 4.5 && failNormalPassLarge >= 3.0);

  const failLarge = contrastRatio('#959595', '#ffffff');
  assert.ok(failLarge !== null && failLarge < 3.0);

  assert.equal(contrastRatio('rgb(0 0 0)', 'rgb(255 255 255)'), 21);
  assert.equal(contrastRatio('not-a-color', '#ffffff'), null);
});

test('a11y: clean HTML and TSX pass with zero findings', () => {
  assert.deepEqual(auditAccessibility([CLEAN_HTML, CLEAN_TSX], DEFAULT_A11Y_CONFIG), []);
});

test('a11y: flags missing alt, whitespace-only alt, and mismatched decorative img markers', () => {
  const html = src(
    'src/Images.tsx',
    [
      'export const Images = () => (',
      '  <div>',
      '    <img src="/a.png" />',
      '    <img src="/b.png" alt="   " />',
      '    <img src="/c.png" alt="" />',
      '    <img src="/d.png" alt="Hero photo" role="presentation" />',
      '    <img src="/e.png" alt="Banner" aria-hidden="true" />',
      '  </div>',
      ');',
    ].join('\n'),
  );
  const found = auditAccessibility([html]);
  assert.equal(found.length, 5);
  assert.deepEqual(rules(found), ['a11y/img-alt', 'a11y/img-decorative']);
  assert.equal(found[0]?.at, 'src/Images.tsx:3');
});

test('a11y: flags icon-only or empty <button> and <a> without aria-label, title, or visible text', () => {
  const jsx = src(
    'src/Actions.tsx',
    [
      'export const Actions = () => (',
      '  <div>',
      '    <button><CloseIcon /></button>',
      '    <button><svg><path d="M1 1" /></svg></button>',
      '    <a href="/settings"><GearIcon /></a>',
      '    <button aria-label="  "><CloseIcon /></button>',
      '    <button><svg><title>Search</title><path d="M2 2" /></svg></button>',
      '    <a href="/profile"><img src="/me.png" alt="My profile" /></a>',
      '  </div>',
      ');',
    ].join('\n'),
  );
  const found = auditAccessibility([jsx]);
  assert.equal(found.length, 4);
  assert.deepEqual(rules(found), ['a11y/interactive-label']);
});

test('a11y: flags <input>, <select>, and <textarea> missing accessible label (placeholder alone fails)', () => {
  const html = src(
    'src/Form.tsx',
    [
      'export const Form = () => (',
      '  <form>',
      '    <input type="text" placeholder="Full name" />',
      '    <select name="country"><option>US</option></select>',
      '    <textarea rows={3}></textarea>',
      '    <input id="bound" type="email" />',
      '    <label htmlFor="bound">Email</label>',
      '    <input type="submit" value="Send" />',
      '  </form>',
      ');',
    ].join('\n'),
  );
  const found = auditAccessibility([html]);
  assert.equal(found.length, 3);
  assert.deepEqual(rules(found), ['a11y/form-label']);
});

test('a11y: flags clickable <div onClick> and <span onClick> missing role, tabIndex, or keyboard handler', () => {
  const jsx = src(
    'src/Clickable.tsx',
    [
      'export const Clickable = ({ fn }: { fn: () => void }) => (',
      '  <div>',
      '    <div onClick={() => fn()}>Bad div</div>',
      '    <span role="button" onClick={() => fn()}>Missing tabIndex and key</span>',
      '    <div role="button" tabIndex={-1} onClick={() => fn()} onKeyDown={() => fn()}>Negative tabIndex</div>',
      '    <div role="button" tabIndex={0} onClick={() => fn()} onKeyDown={() => fn()}>Good div</div>',
      '  </div>',
      ');',
    ].join('\n'),
  );
  const found = auditAccessibility([jsx]);
  assert.equal(found.length, 3);
  assert.deepEqual(rules(found), ['a11y/clickable-non-interactive']);
  assert.match(found[0]?.message ?? '', /interactive role, tabIndex>=0, keyboard handler/);
  assert.match(found[2]?.message ?? '', /tabIndex>=0/);
});

test('a11y: flags CSS and inline outline:none / outline:0 without :focus-visible replacement', () => {
  const badCss = src(
    'styles/bad.css',
    [
      'button:focus { outline: none; }',
      'a:focus { outline: 0; }',
      '.card:focus-visible { outline: none; }',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badCss]);
  assert.equal(badFound.length, 3);
  assert.deepEqual(rules(badFound), ['a11y/focus-outline']);

  const goodCss = src(
    'styles/good.css',
    [
      'button:focus { outline: none; }',
      'button:focus-visible { outline: 2px solid #005fcc; }',
      '.card:focus-visible { outline: none; box-shadow: 0 0 0 3px #005fcc; }',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([goodCss]), []);

  const inlineJsx = src('src/Inline.tsx', '<button style={{ outline: "none" }}>Press</button>');
  assert.deepEqual(rules(auditAccessibility([inlineJsx])), ['a11y/focus-outline']);
});

test('a11y: flags missing <main>, missing <html lang>, and skipped heading levels (h1 -> h3)', () => {
  const doc = src(
    'public/broken.html',
    [
      '<!doctype html>',
      '<html>',
      '  <body>',
      '    <h1>Title</h1>',
      '    <h3>Skipped h2</h3>',
      '    <h2>Valid drop back</h2>',
      '    <h5>Skipped h3 and h4</h5>',
      '  </body>',
      '</html>',
    ].join('\n'),
  );
  const found = auditAccessibility([doc]);
  assert.deepEqual(rules(found), ['a11y/heading-order', 'a11y/html-lang', 'a11y/missing-main']);
  assert.equal(found.filter((f) => f.rule === 'a11y/heading-order').length, 2);
});

test('a11y: flags WCAG AA contrast failures in CSS, CSS variables, inline styles, and config colorPairs', () => {
  const css = src(
    'styles/theme.css',
    [
      ':root { --muted: #999999; --surface: #ffffff; }',
      '.muted-text { color: var(--muted); background-color: var(--surface); }',
      '.large-ok { color: #777777; background-color: #ffffff; font-size: 24px; }',
      '.large-fail { color: #aaaaaa; background-color: #ffffff; font-size: 24px; }',
    ].join('\n'),
  );
  const foundCss = auditAccessibility([css]);
  assert.equal(foundCss.length, 2);
  assert.deepEqual(rules(foundCss), ['a11y/color-contrast']);

  const inlineHtml = src('src/Badge.tsx', '<span style={{ color: "#999999", backgroundColor: "#ffffff" }}>Badge</span>');
  assert.deepEqual(rules(auditAccessibility([inlineHtml])), ['a11y/color-contrast']);

  const cfg: A11yGateConfig = {
    schema: A11Y_GATE_SCHEMA,
    level: 'AA',
    colorPairs: [
      { name: 'body-ok', foreground: '#111111', background: '#ffffff', size: 'normal' },
      { name: 'body-fail', foreground: '#888888', background: '#ffffff', size: 'normal' },
      { name: 'ui-ok', foreground: '#777777', background: '#ffffff', size: 'ui' },
      { name: 'ui-fail', foreground: '#a0a0a0', background: '#ffffff', size: 'ui' },
      { name: 'bad-hex', foreground: '#zzz', background: '#ffffff', size: 'normal' },
    ],
    tokens: {},
  };
  const foundPairs = auditAccessibility([], cfg);
  assert.equal(foundPairs.length, 3);
  assert.deepEqual(rules(foundPairs), ['a11y/color-contrast', 'a11y/invalid-color']);
});

test('a11y: parseA11yConfig rejects unknown keys and bad schema', () => {
  const ok = parseA11yConfig({
    schema: A11Y_GATE_SCHEMA,
    level: 'AA',
    colorPairs: [{ name: 'primary', foreground: '#000000', background: '#ffffff', size: 'normal' }],
    tokens: { '--ink': '#111111' },
  });
  assert.deepEqual(ok.findings, []);

  assert.deepEqual(rules(parseA11yConfig({ schema: 'wrong/1' }).findings), ['a11y/config']);
  assert.deepEqual(rules(parseA11yConfig({ schema: A11Y_GATE_SCHEMA, extra: 1 }).findings), ['a11y/config']);
  assert.deepEqual(rules(parseA11yConfig({ schema: A11Y_GATE_SCHEMA, level: 'A' }).findings), ['a11y/config']);
});

test('a11y: PascalCase <Body> in TSX is a component, while intrinsic <body> in HTML and TSX is still checked', () => {
  const jsxComponent = src(
    'src/EmailCard.tsx',
    [
      'export function EmailCard() {',
      '  return (',
      '    <Body className="card">',
      '      <p>Hello</p>',
      '    </Body>',
      '  );',
      '}',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([jsxComponent]), []);

  const selfClosingBody = src('src/Section.tsx', 'export const Section = () => <Body />;');
  assert.deepEqual(auditAccessibility([selfClosingBody]), []);

  const jsxIntrinsicBody = src(
    'src/RootLayout.tsx',
    'export const RootLayout = () => <body><h1>Missing html and main</h1></body>;',
  );
  assert.deepEqual(rules(auditAccessibility([jsxIntrinsicBody])), ['a11y/html-lang', 'a11y/missing-main']);

  const upperHtmlBody = src(
    'public/upper.html',
    '<!doctype html><BODY><H1>Title</H1></BODY>',
  );
  assert.deepEqual(rules(auditAccessibility([upperHtmlBody])), ['a11y/html-lang', 'a11y/missing-main']);
});

test('a11y: headless <Select> delegates label checks to its trigger while raw <select> and unlabeled triggers still fail', () => {
  const cleanRadix = src(
    'src/Filters.tsx',
    [
      'export function Filters({ fieldId, labelId }: { fieldId: string; labelId: string }) {',
      '  return (',
      '    <div>',
      '      <Select>',
      '        <SelectTrigger aria-label="Status">',
      '          <SelectValue placeholder="All" />',
      '        </SelectTrigger>',
      '      </Select>',
      '      <Select>',
      '        <Select.Trigger aria-labelledby={labelId}>',
      '          <Select.Value />',
      '        </Select.Trigger>',
      '      </Select>',
      '      <label htmlFor={fieldId}>Region</label>',
      '      <Select>',
      '        <SelectTrigger id={fieldId} />',
      '      </Select>',
      '      <label>',
      '        Sort',
      '        <Select>',
      '          <SelectPrimitive.Trigger />',
      '        </Select>',
      '      </label>',
      '    </div>',
      '  );',
      '}',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([cleanRadix]), []);

  const badTriggers = src(
    'src/BadSelects.tsx',
    [
      'export function BadSelects({ compact }: { compact: boolean }) {',
      '  return (',
      '    <div>',
      '      <select name="raw"><option>A</option></select>',
      '      <Select><SelectTrigger><SelectValue placeholder="Pick" /></SelectTrigger></Select>',
      '      <Select aria-label="Wrong target"><SelectTrigger /></Select>',
      '      <Select><SelectTrigger aria-label="   " /></Select>',
      '      <Select options={[]} />',
      '      <Select>',
      '        {compact ? <SelectTrigger aria-label="Compact" /> : <SelectTrigger />}',
      '      </Select>',
      '    </div>',
      '  );',
      '}',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badTriggers]);
  assert.equal(badFound.length, 6);
  assert.deepEqual(rules(badFound), ['a11y/form-label']);

  const upperHtmlSelect = src(
    'public/form.html',
    '<!doctype html><html lang="en"><body><main><SELECT name="c"><OPTION>US</OPTION></SELECT></main></body></html>',
  );
  assert.deepEqual(rules(auditAccessibility([upperHtmlSelect])), ['a11y/form-label']);
});

test('a11y: dynamic JSX htmlFor={expr} pairs and return<label without whitespace work without masking unlabeled inputs', () => {
  const cleanDynamic = src(
    'src/Field.tsx',
    [
      'export function Field({ id, fieldId, prefix }: { id: string; fieldId: string; prefix: string }) {',
      '  const renderLabel = () => { return<label htmlFor={id}>Name</label>; };',
      '  const renderFieldLabel = () => { return <label htmlFor={fieldId}>Email</label>; };',
      '  return (',
      '    <form>',
      '      {renderLabel()}',
      '      <input id={id} type="text" />',
      '      {renderFieldLabel()}',
      '      <input id={fieldId} type="email" />',
      '      <label htmlFor={`${prefix}-code`}>Code</label>',
      '      <input id={`${prefix}-code`} type="text" />',
      '    </form>',
      '  );',
      '}',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([cleanDynamic]), []);

  const badDynamic = src(
    'src/BadField.tsx',
    [
      'export function BadField({ id, otherId }: { id: string; otherId: string }) {',
      '  const renderBare = () => { return<input type="text" />; };',
      '  return (',
      '    <form>',
      '      <input id={id} type="text" />',
      '      <label htmlFor={otherId}>Other</label>',
      '      <label htmlFor="id">Literal string does not match expr</label>',
      '      {renderBare()}',
      '    </form>',
      '  );',
      '}',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badDynamic]);
  assert.equal(badFound.length, 2);
  assert.deepEqual(rules(badFound), ['a11y/form-label']);

  const genericCall = src('src/Generic.tsx', 'export const x = <T,>(myReturn: (v: T) => T) => myReturn<input>(undefined as never);');
  assert.deepEqual(auditAccessibility([genericCall]), []);
});

test('a11y: CSS :is()/:where()/:not() comma splitting and :focus-within/:has(:focus-visible) preserve real focus failures', () => {
  const goodCss = src(
    'styles/modern-focus.css',
    [
      ':is(a, button, input):focus { outline: none; }',
      ':is(a, button, input):focus-visible { box-shadow: 0 0 0 2px #005fcc; }',
      ':where(a, button):focus { outline: none; }',
      ':where(a, button):focus-visible { outline: 2px solid #005fcc; }',
      '.field input:focus { outline: none; }',
      '.field:focus-within { box-shadow: 0 0 0 2px #005fcc; }',
      '.search input:focus { outline: none; }',
      '.search:has(:focus-visible) { outline: 2px solid #005fcc; }',
      '.combo :is(input, textarea):focus { outline: none; }',
      '.combo:has(input:focus-visible, textarea:focus-visible) { border-color: #005fcc; }',
      '.panel:focus { outline: none; }',
      '.panel:focus-within { box-shadow: 0 0 0 2px #005fcc; }',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([goodCss]), []);

  const badCss = src(
    'styles/bad-modern-focus.css',
    [
      ':focus { outline: none; }',
      ':is(a, button):focus { outline: none; }',
      'a:focus-visible { outline: 2px solid #005fcc; }',
      ':is(span, em):focus, .card:focus { outline: none; }',
      ':is(span, em):focus-visible { box-shadow: 0 0 0 2px #005fcc; }',
      '.field-input:focus { outline: none; }',
      '.field:focus-within { outline: 2px solid #005fcc; }',
      'button:focus:not(:focus-visible) { outline: none; }',
      '.negated:focus { outline: none; }',
      '.negated:has(:not(:focus-visible)) { outline: 2px solid #005fcc; }',
      '*:focus-within { outline: 2px solid #005fcc; }',
      'textarea:focus { outline: none; }',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badCss]);
  assert.equal(badFound.length, 7);
  assert.deepEqual(rules(badFound), ['a11y/focus-outline']);
});

test('a11y: CSS :focus self replacement passes with visible indicator and fails without one', () => {
  const goodCss = src(
    'styles/focus-self.css',
    [
      '.field-input:focus { outline: none; box-shadow: inset 0 0 0 1.5px rgb(var(--accent)), 0 0 0 4px rgb(var(--accent) / 0.14); }',
      '.field-select:focus { outline: 0; border-color: #005fcc; }',
      '.field-note:focus:not(:focus-visible) { outline: none; box-shadow: 0 0 0 2px #005fcc; }',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([goodCss]), []);

  const badCss = src(
    'styles/bad-focus-self.css',
    [
      '.field-input:focus { outline: none; }',
      '.field-select:focus { outline: none; box-shadow: none; }',
      '.field-note:focus { outline: none; color: #005fcc; }',
      '.field-mixed:focus, .plain { outline: none; box-shadow: 0 0 0 2px #005fcc; }',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badCss]);
  assert.equal(badFound.length, 4);
  assert.deepEqual(rules(badFound), ['a11y/focus-outline']);
  assert.deepEqual(
    badFound.map((f) => f.at),
    [
      'styles/bad-focus-self.css:1',
      'styles/bad-focus-self.css:2',
      'styles/bad-focus-self.css:3',
      'styles/bad-focus-self.css:4',
    ],
  );
});

test('a11y: CSS sibling :focus-visible descendant, combinator, and pseudo-element rings pass and keep mismatched controls failing', () => {
  const goodCss = src(
    'styles/focus-visible-sibling.css',
    [
      '.rail-btn:focus-visible { outline: none; }',
      '.rail-btn:focus-visible .rail-btn__icon { box-shadow: 0 0 0 2px #ffffff; }',
      '.card a.stretch:focus-visible { outline: none; }',
      '.card a.stretch:focus-visible::after { outline: 2px solid var(--brand); outline-offset: 2px; }',
      '.tab:focus-visible { outline: none; }',
      '.tab:focus-visible>.tab__ring { border: 2px solid #005fcc; }',
      '.toggle:focus-visible { outline: none; }',
      '.toggle:focus-visible + .toggle__track { box-shadow: 0 0 0 2px #005fcc; }',
      '.step:focus-visible { outline: none; }',
      '.step:focus-visible ~ .step__dot { outline: 2px solid #005fcc; }',
      '.nav-item { outline: none; }',
      '.nav-item:focus-visible .nav-item__pill { box-shadow: 0 0 0 2px #005fcc; }',
      '.chip:focus-visible { outline: none; }',
      '.chip:focus-visible:after { outline: 2px solid #005fcc; }',
      '.item:not(.disabled):focus-visible { outline: none; }',
      '.item:not(.disabled):focus-visible .item__dot { box-shadow: 0 0 0 2px #005fcc; }',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([goodCss]), []);

  const badCss = src(
    'styles/bad-focus-visible-sibling.css',
    [
      '.rail-btn:focus-visible { outline: none; }',
      '.rail-btn:focus-visible .rail-btn__icon { color: #ffffff; }',
      '.other-btn:focus-visible { outline: none; }',
      '.unrelated:focus-visible .other-btn__icon { box-shadow: 0 0 0 2px #ffffff; }',
      '.card a.stretch:focus-visible { outline: none; }',
      '.card a.stretch-alt:focus-visible::after { outline: 2px solid #005fcc; }',
      '.hovered:focus-visible { outline: none; }',
      '.hovered:focus-visible:hover .icon { box-shadow: 0 0 0 2px #005fcc; }',
      ':focus-visible .icon { box-shadow: 0 0 0 2px #005fcc; }',
      '.bare-btn { outline: none; }',
      '.negated-host:focus-visible { outline: none; }',
      '.negated-host:has(:focus-visible) { box-shadow: 0 0 0 2px #005fcc; }',
      '.child-host:focus-visible { outline: none; }',
      '.child-host:focus-visible .ring { box-shadow: 0 0 0 2px #005fcc; }',
      '.child-host:focus-visible .label { outline: none; }',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badCss]);
  assert.equal(badFound.length, 7);
  assert.deepEqual(rules(badFound), ['a11y/focus-outline']);
  assert.deepEqual(
    badFound.map((f) => f.at),
    [
      'styles/bad-focus-visible-sibling.css:1',
      'styles/bad-focus-visible-sibling.css:3',
      'styles/bad-focus-visible-sibling.css:5',
      'styles/bad-focus-visible-sibling.css:7',
      'styles/bad-focus-visible-sibling.css:10',
      'styles/bad-focus-visible-sibling.css:11',
      'styles/bad-focus-visible-sibling.css:15',
    ],
  );
});

test('a11y: CSS nesting flattens & selectors, supports nested @media and rings, and reports exact line on failure', () => {
  const goodCss = src(
    'styles/nested-focus.css',
    [
      '.panel {',
      '  & .search-box {',
      '    border: 1px solid var(--border);',
      '    & input {',
      '      width: 100%;',
      '      outline: none;',
      '    }',
      '  }',
      '  & .search-box:focus-within {',
      '    outline: 2px solid var(--ring);',
      '    outline-offset: 2px;',
      '  }',
      '}',
      '.rail-btn {',
      '  &:focus-visible {',
      '    outline: none;',
      '    & .rail-btn__icon {',
      '      box-shadow: 0 0 0 2px #ffffff;',
      '    }',
      '  }',
      '}',
      '.toolbar {',
      '  @media (min-width: 768px) {',
      '    & .action:focus-visible {',
      '      outline: 2px solid #005fcc;',
      '    }',
      '    & .action {',
      '      outline: none;',
      '    }',
      '  }',
      '}',
      '.group-a, .group-b {',
      '  & input { outline: none; }',
      '  &:focus-within { box-shadow: 0 0 0 2px #005fcc; }',
      '}',
    ].join('\n'),
  );
  assert.deepEqual(auditAccessibility([goodCss]), []);

  const badCss = src(
    'styles/bad-nested-focus.css',
    [
      '.panel {',
      '  & .search-box {',
      '    border: 1px solid #cccccc;',
      '    & input {',
      '      width: 100%;',
      '      outline: none;',
      '    }',
      '  }',
      '}',
      '.card {',
      '  & .title { color: #111111; }',
      '  outline: none;',
      '}',
      '.box {',
      '  @media (min-width: 768px) {',
      '    & button {',
      '      outline: none;',
      '    }',
      '  }',
      '}',
    ].join('\n'),
  );
  const badFound = auditAccessibility([badCss]);
  assert.equal(badFound.length, 3);
  assert.deepEqual(rules(badFound), ['a11y/focus-outline']);
  assert.deepEqual(
    badFound.map((f) => f.at),
    [
      'styles/bad-nested-focus.css:6',
      'styles/bad-nested-focus.css:12',
      'styles/bad-nested-focus.css:17',
    ],
  );
  assert.match(badFound[0]?.message ?? '', /\.panel \.search-box input/);
  assert.match(badFound[2]?.message ?? '', /\.box button/);
});

test('a11y CLI: exits 0 when clean, 1 on planted findings with JSON output, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-a11y-'));
  try {
    const run = (...argv: string[]): readonly [number, string] => {
      const out: string[] = [];
      return [
        main(argv, (t) => {
          out.push(t);
        }),
        out.join(''),
      ];
    };
    const cleanDir = join(dir, 'clean');
    const badDir = join(dir, 'bad');
    mkdirSync(cleanDir, { recursive: true });
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(cleanDir, 'index.html'), CLEAN_HTML.text);
    writeFileSync(join(cleanDir, 'Card.tsx'), CLEAN_TSX.text);
    writeFileSync(join(badDir, 'Broken.tsx'), 'export const X = () => <img src="/x.png" />;');

    assert.deepEqual(run('a11y', '--dir', cleanDir), [0, 'a11y: clean\n']);

    const [badCode, badOut] = run('a11y', '--dir', badDir, '--json');
    assert.equal(badCode, 1);
    const parsed = parseStrictJson(badOut);
    assert.equal(parsed.ok, true);
    const report = parsed.value as { readonly ok: boolean; readonly check: string; readonly findings: readonly Finding[] };
    assert.equal(report.ok, false);
    assert.equal(report.check, 'a11y');
    assert.deepEqual(rules(report.findings), ['a11y/img-alt']);

    const pairCfg = join(dir, 'pairs.json');
    writeFileSync(
      pairCfg,
      JSON.stringify({
        schema: A11Y_GATE_SCHEMA,
        level: 'AA',
        colorPairs: [{ name: 'low', foreground: '#999999', background: '#ffffff', size: 'normal' }],
      }),
    );
    assert.equal(run('a11y', '--config', pairCfg)[0], 1);

    assert.equal(run('a11y')[0], 2);
    assert.equal(run('a11y', '--dir', join(dir, 'missing'))[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
