import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkA11y,
  checkContrastSample,
  compositeRgba,
  contrastRatio,
  isLargeText,
  judgeScreen,
  parseCssColor,
  relativeLuminance,
  type A11yNode,
  type ScreenProbe,
} from './index.ts';

describe('WCAG 2.1 colour parsing and contrast math', () => {
  it('parses #rgb, #rrggbb, #rrggbbaa, rgb(), and rgba() colours accurately', () => {
    assert.deepEqual(parseCssColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(parseCssColor('#09c'), { r: 0, g: 153, b: 204, a: 1 });
    assert.deepEqual(parseCssColor('#999999'), { r: 153, g: 153, b: 153, a: 1 });
    assert.deepEqual(parseCssColor('rgb(17, 34, 51)'), { r: 17, g: 34, b: 51, a: 1 });
    assert.deepEqual(parseCssColor('rgba(0, 0, 0, 0.4)'), { r: 0, g: 0, b: 0, a: 0.4 });
    assert.deepEqual(parseCssColor('rgb(255 255 255 / 50%)'), { r: 255, g: 255, b: 255, a: 0.5 });
    assert.equal(parseCssColor('not-a-color'), null);
  });

  it('computes exact WCAG 2.1 relative luminance and contrast ratios', () => {
    assert.equal(relativeLuminance({ r: 0, g: 0, b: 0 }), 0);
    assert.equal(relativeLuminance({ r: 255, g: 255, b: 255 }), 1);
    assert.equal(Number(contrastRatio('#000000', '#ffffff').toFixed(2)), 21);
    assert.equal(Number(contrastRatio('#999999', '#ffffff').toFixed(2)), 2.85);

    // Alpha compositing: rgba(0, 0, 0, 0.4) over #ffffff equals #999999 (2.85:1).
    const blended = compositeRgba({ r: 0, g: 0, b: 0, a: 0.4 }, { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(blended, { r: 153, g: 153, b: 153, a: 1 });
    assert.equal(Number(contrastRatio('rgba(0, 0, 0, 0.4)', '#ffffff').toFixed(2)), 2.85);
  });

  it('enforces large-text (>= 24px or bold >= 18.66px) and UI component 3.0:1 boundaries', () => {
    assert.equal(isLargeText(24, 400), true);
    assert.equal(isLargeText(23.9, 400), false);
    assert.equal(isLargeText(18.66, 700), true);
    assert.equal(isLargeText(18.66, 600), false);

    // #929292 on #ffffff = 3.11:1 -> passes large text & UI icon (>= 3.0:1), fails normal text (< 4.5:1).
    assert.equal(Number(contrastRatio('#929292', '#ffffff').toFixed(2)), 3.11);
    assert.equal(checkContrastSample({ selector: 'h1', foreground: '#929292', background: '#ffffff', fontSizePx: 24 }), null);
    assert.equal(checkContrastSample({ selector: 'h2', foreground: '#929292', background: '#ffffff', fontSizePx: 19, fontWeight: 700 }), null);
    assert.equal(checkContrastSample({ selector: 'svg.icon', foreground: '#929292', background: '#ffffff', uiComponent: true }), null);

    const normalFail = checkContrastSample({ selector: 'p.body', foreground: '#929292', background: '#ffffff', fontSizePx: 16 });
    assert.notEqual(normalFail, null);
    assert.equal(normalFail?.rule, 'a11y/contrast');
    assert.equal(normalFail?.ratio, 3.11);
    assert.equal(normalFail?.required, 4.5);

    // #979797 on #ffffff = 2.92:1 -> fails large text & UI icon (< 3.0:1).
    assert.equal(Number(contrastRatio('#979797', '#ffffff').toFixed(2)), 2.92);
    const largeFail = checkContrastSample({ selector: 'h1', foreground: '#979797', background: '#ffffff', fontSizePx: 28 });
    assert.equal(largeFail?.rule, 'a11y/contrast');
    assert.equal(largeFail?.ratio, 2.92);
    assert.equal(largeFail?.required, 3);
    assert.match(largeFail?.detail ?? '', /2\.92:1 < 3\.0:1/);

    const iconFail = checkContrastSample({ selector: 'svg.badge', foreground: '#979797', background: '#ffffff', uiComponent: true });
    assert.equal(iconFail?.rule, 'a11y/contrast');
    assert.match(iconFail?.detail ?? '', /2\.92:1 < 3\.0:1/);

    // Alpha-composited rgba over dark and light backgrounds.
    const darkPass = checkContrastSample({ selector: '.dark-copy', foreground: 'rgba(255, 255, 255, 0.85)', background: '#111111' });
    assert.equal(darkPass, null);

    const darkFail = checkContrastSample({ selector: '.dark-muted', foreground: 'rgba(255, 255, 255, 0.25)', background: '#111111' });
    assert.equal(darkFail?.rule, 'a11y/contrast');
    assert.ok((darkFail?.ratio ?? 99) < 3, `expected < 3:1, got ${String(darkFail?.ratio)}`);

    const lightAlphaFail = checkContrastSample({ selector: '.light-muted', foreground: 'rgba(0, 0, 0, 0.4)', background: '#ffffff' });
    assert.equal(lightAlphaFail?.rule, 'a11y/contrast');
    assert.equal(lightAlphaFail?.ratio, 2.85);
  });
});

describe('checkA11y clean fixture and planted-bug regressions', () => {
  it('passes a clean accessible fixture with 0 findings', () => {
    const html = `
      <!doctype html>
      <html lang="en">
        <body style="background:#ffffff;color:#111111">
          <main>
            <h1 style="color:#111111;font-size:32px">Checkout</h1>
            <p style="color:#333333;font-size:16px">Review your items before confirming.</p>
            <img src="banner.png" alt="Order summary illustration" />
            <img src="divider.svg" alt="" />
            <img src="sparkle.svg" aria-hidden="true" />
            <img src="bg.svg" role="presentation" />
            <form>
              <label for="email">Work email</label>
              <input id="email" type="email" />
              <label>Notes <textarea></textarea></label>
              <select aria-label="Shipping speed"><option>Standard</option></select>
              <button type="submit">Place order</button>
              <button type="button" aria-label="Save draft"><svg aria-hidden="true"></svg></button>
            </form>
            <a href="/help">Need help?</a>
            <div role="dialog" aria-label="Confirm order">
              <p id="dlg-msg">Ready to submit?</p>
              <button type="button" aria-label="Close dialog">×</button>
              <button type="button">Confirm</button>
            </div>
          </main>
        </body>
      </html>
    `;
    const report = checkA11y({ html });
    assert.equal(report.ok, true, JSON.stringify(report.findings, null, 2));
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.counts, { 'a11y/contrast': 0, 'a11y/missing-label': 0, 'a11y/keyboard-trap': 0 });
  });

  it('catches planted low-contrast text (#999999 on #ffffff = 2.85:1 < 4.5:1)', () => {
    const html = '<body style="background:#ffffff"><p id="muted" style="color:#999999;font-size:16px">Muted body copy</p></body>';
    const report = checkA11y({ html });
    assert.equal(report.ok, false);
    assert.equal(report.counts['a11y/contrast'], 1);
    const finding = report.findings[0];
    assert.equal(finding?.rule, 'a11y/contrast');
    assert.equal(finding?.selector, '#muted');
    assert.equal(finding?.ratio, 2.85);
    assert.match(finding?.detail ?? '', /2\.85:1 < 4\.5:1/);
    assert.match(finding?.fix ?? '', /4\.5:1/);
  });

  it('catches planted missing labels on icon-only button, unlabeled input, and non-decorative img', () => {
    const html = `
      <main>
        <button id="icon-btn"><svg><path d="M0 0h10v10z" /></svg></button>
        <input id="bare-input" type="text" placeholder="Search" />
        <img id="hero-img" src="/hero.png" />
        <a id="icon-link" href="/home"><span aria-hidden="true">🏠</span></a>
        <div id="custom-btn" role="button" tabindex="0"></div>
      </main>
    `;
    const report = checkA11y({ html });
    assert.equal(report.ok, false);
    assert.equal(report.counts['a11y/missing-label'], 5);
    const selectors = new Set(report.findings.filter((f) => f.rule === 'a11y/missing-label').map((f) => f.selector));
    assert.deepEqual(selectors, new Set(['#icon-btn', '#bare-input', '#hero-img', '#icon-link', '#custom-btn']));
  });

  it('catches planted keyboard traps: tabindex="5", clickable div, dialog without close exit, nested interactive controls', () => {
    const jsx = `
      <main>
        <button id="jumpy" tabindex="5">Skip ahead</button>
        <div id="fake-btn" onClick={() => openMenu()}>Open menu</div>
        <div id="trapped-modal" role="dialog" aria-label="Locked modal">
          <p>You cannot escape this modal with a keyboard.</p>
          <button type="button" disabled aria-label="Close">×</button>
          <button type="button">Upgrade now</button>
        </div>
        <a id="outer-link" href="/checkout">
          Checkout
          <button id="nested-btn" type="button">Apply coupon</button>
        </a>
        <button id="outer-btn" type="button">
          Save
          <a id="nested-link" href="/terms">Terms</a>
        </button>
      </main>
    `;
    const report = checkA11y({ html: jsx });
    assert.equal(report.ok, false);
    const traps = report.findings.filter((f) => f.rule === 'a11y/keyboard-trap');
    assert.equal(traps.length, 5, JSON.stringify(traps, null, 2));
    assert.deepEqual(
      new Set(traps.map((f) => f.selector)),
      new Set(['#jumpy', '#fake-btn', '#trapped-modal', '#nested-btn', '#nested-link']),
    );
  });

  it('audits structured A11yNode snapshots for all three rules', () => {
    const nodes: readonly A11yNode[] = [
      {
        tag: 'main',
        background: '#ffffff',
        children: [
          { tag: 'p', id: 'faint', text: 'Low contrast text', foreground: '#999999', fontSizePx: 16 },
          { tag: 'button', id: 'unlabelled-btn' },
          { tag: 'div', id: 'click-card', text: 'Card', clickable: true },
          {
            tag: 'div',
            id: 'dead-end-dialog',
            role: 'dialog',
            children: [{ tag: 'p', text: 'No close button' }],
          },
        ],
      },
    ];
    const report = checkA11y({ nodes });
    assert.equal(report.ok, false);
    assert.equal(report.counts['a11y/contrast'], 1);
    assert.equal(report.counts['a11y/missing-label'], 1);
    assert.equal(report.counts['a11y/keyboard-trap'], 2);
  });

  it('wires directly into judgeScreen so screen-rules fails on planted accessibility bugs', () => {
    const probe: ScreenProbe = {
      clientWidth: 1280,
      viewWidth: 1280,
      scrollWidth: 1280,
      seen: 5,
      textLength: 80,
      landmarks: ['main'],
      html: '<html><body style="background:#fff"><main>'
        + '<p id="low" style="color:#999999;font-size:16px">Faint text</p>'
        + '<button id="nameless"><svg></svg></button>'
        + '<button id="bad-tab" tabindex="3">Next</button>'
        + '</main></body></html>',
      texts: [],
      boxes: [],
      taps: [],
      broken: [],
      covered: [],
      unreadable: 0,
    };
    const findings = judgeScreen(probe, { viewport: 'desktop', route: '/checkout' });
    const rules = new Set(findings.map((f) => f.rule));
    assert.ok(rules.has('a11y/contrast'), JSON.stringify(findings));
    assert.ok(rules.has('a11y/missing-label'), JSON.stringify(findings));
    assert.ok(rules.has('a11y/keyboard-trap'), JSON.stringify(findings));
  });
});
