// form-walk: type into every field of a page, one key at a time, and hold the field to what a person expects of it.
//   siso-walks form-walk --url http://127.0.0.1:3000/orders/new [<page>...] [--cookie-file <0600 file>] [--json]
// It waits half-way and at the end, because a save or a refresh that comes back late is what wipes a field. It presses no button and
// submits nothing, but the page's own saving while typing does go out, so it opens loopback and dev.* only.
import { isRecord } from '../contract/contract.api.ts';
import { openChrome, type Browser, type CdpPage } from './chrome.ts';
import { classifyOrigin } from './dev-fuzz-guard.ts';
import { judgeTyping, textFor, type FormProblem, type Sample } from './form-walk.core.ts';

export interface FormWalkOptions {
  readonly urls: readonly string[];
  readonly cookies?: readonly string[];
  /** Brings the page to the form, such as opening a dialog or signing in. */
  readonly prepare?: (page: CdpPage) => Promise<void>;
  /** How long a late answer may take to come back. */
  readonly settleMs?: number;
  readonly perPage?: number;
  readonly env?: NodeJS.ProcessEnv;
}
export interface FormFinding extends FormProblem { readonly url: string; readonly field: string }
export interface FormReport {
  readonly schema: 'siso.form-walk/1';
  readonly ok: boolean;
  readonly typed: number;
  /** Fields that were not typed into, and why. */
  readonly left: readonly string[];
  readonly findings: readonly FormFinding[];
}

const FIELDS = `[...document.querySelectorAll('input, textarea, [contenteditable=""], [contenteditable="true"]')]
  .filter((e) => e.checkVisibility() && e.getBoundingClientRect().width > 0 && !e.disabled && !e.readOnly)`;
const LIST = `${FIELDS}.map((e) => ({
  name: e.getAttribute('aria-label') || (e.labels && e.labels[0] && e.labels[0].innerText.trim()) || e.name || e.id || e.placeholder || e.tagName.toLowerCase(),
  type: e.isContentEditable ? 'editable' : e.tagName === 'TEXTAREA' ? 'textarea' : e.type, inputMode: e.inputMode || '', maxLength: e.maxLength ?? -1 }))`;
const START = (index: number): string => `(() => {
  const e = window.__field = ${FIELDS}[${index}];
  if (!e) return false;
  e.scrollIntoView({ block: 'center' });
  e.focus();
  if (e.isContentEditable) e.textContent = ''; else e.select();
  return document.activeElement === e;
})()`;
// A field that was replaced while the keyboard moved along with it is the same field to the person typing.
const SAMPLE = `(() => {
  const now = document.activeElement, was = window.__field;
  const typed = now && now !== document.body && (now.isContentEditable || 'value' in now) && (now === was || !was.isConnected);
  const e = typed ? window.__field = now : was, box = e.getBoundingClientRect();
  let caret = null;
  try { caret = e.selectionEnd ?? null; } catch { caret = null; }
  return { value: e.isContentEditable ? e.innerText : e.value, focused: Boolean(typed), caret, x: box.x, y: box.y };
})()`;
interface Field { readonly name: string; readonly type: string; readonly inputMode: string; readonly maxLength: number }
const fieldsOf = (value: unknown): Field[] => (Array.isArray(value) ? value : []).filter(isRecord).map((one) => ({
  name: String(one['name']).slice(0, 60), type: String(one['type']), inputMode: String(one['inputMode']), maxLength: Number(one['maxLength']),
}));

async function sample(page: CdpPage, expected: string): Promise<Sample> {
  // Two frames: the page has drawn what the key did.
  await page.send('Runtime.evaluate', { expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))', awaitPromise: true });
  const now = await page.read(SAMPLE), seen = isRecord(now) ? now : {};
  return {
    expected, value: typeof seen['value'] === 'string' ? seen['value'] : '', focused: seen['focused'] === true,
    caret: typeof seen['caret'] === 'number' ? seen['caret'] : null,
    x: Number(seen['x'] ?? 0), y: Number(seen['y'] ?? 0),
  };
}
async function typeInto(page: CdpPage, text: string, settleMs: number): Promise<Sample[]> {
  // The first key clears what was there. Shifts are measured from the moment before it.
  const samples: Sample[] = [{ ...(await sample(page, '')), value: '', caret: null }];
  const pauses = new Set([Math.ceil(text.length / 2), text.length]);
  for (let n = 1; n <= text.length; n++) {
    const key = text.charAt(n - 1);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
    samples.push(await sample(page, text.slice(0, n)));
    if (pauses.has(n)) { await page.wait(settleMs); samples.push(await sample(page, text.slice(0, n))); }
    // The next key would go nowhere, or to another field.
    if (samples.at(-1)?.focused !== true) break;
  }
  return samples;
}

async function ready(browser: Browser, url: string, o: FormWalkOptions): Promise<CdpPage> {
  if (!browser.newCdpPage) throw new Error('this browser cannot be typed into');
  const page = await browser.newCdpPage({ width: 1280, height: 800 });
  for (const cookie of o.cookies ?? []) {
    const at = cookie.indexOf('='), name = cookie.slice(0, at).trim();
    await page.send('Network.setCookie', { name, value: cookie.slice(at + 1).trim(), url, ...(/^__(?:Host|Secure)-/.test(name) ? { secure: true } : {}) });
  }
  const why = await page.open(url, 20_000);
  if (why !== null) { await page.close(); throw new Error(`${url} did not open: ${why}`); }
  await o.prepare?.(page);
  // A form drawn by a script is there when the number of fields has stopped changing.
  for (let left = 50, same = 0, last = -1; left > 0 && same < 5; left--) {
    await page.wait(100);
    const count = fieldsOf(await page.read(LIST)).length;
    same = count === last && count > 0 ? same + 1 : 0;
    last = count;
  }
  return page;
}
async function walkPage(browser: Browser, url: string, o: FormWalkOptions): Promise<{ typed: number; left: string[]; findings: FormFinding[] }> {
  const first = await ready(browser, url, o), fields = fieldsOf(await first.read(LIST)), most = o.perPage ?? 40;
  const landed = String(await first.read('location.pathname')), moved = !o.prepare && landed !== new URL(url).pathname;
  await first.close();
  // Without a session the fields found here would be those of the sign-in page, and they would pass.
  if (moved) return { typed: 0, left: [], findings: [{ rule: 'form-walk/moved', after: '', message: `sends the visitor to ${landed}`, url, field: '' }] };
  const left: string[] = [], findings: FormFinding[] = [];
  let typed = 0;
  for (const [index, field] of fields.entries()) {
    const text = textFor(field);
    if (!text || index >= most) {
      left.push(`${url} ${field.name}: ${text ? 'over the limit for one page' : `a ${field.type} field is not typed into`}`);
      continue;
    }
    // A fresh page for each field, so that one field's fault is not found again in the next.
    const page = await ready(browser, url, o);
    try {
      const began = await page.read(START(index)) === true;
      const problems = began ? judgeTyping(await typeInto(page, text, o.settleMs ?? 700))
        : [{ rule: 'form-walk/no-focus', after: '', message: 'cannot be given the keyboard' }];
      typed++;
      findings.push(...problems.map((one) => ({ ...one, url, field: field.name })));
    } finally { await page.close(); }
  }
  if (fields.length === 0) findings.push({ rule: 'form-walk/no-fields', after: '', message: 'shows no field to type into', url, field: '' });
  return { typed, left, findings };
}
export async function walkForms(o: FormWalkOptions, browser?: Browser): Promise<FormReport> {
  if (o.urls.length === 0) throw new Error('name at least one page');
  for (const url of o.urls) { const at = classifyOrigin(url, o.env); if (!at.allowed) throw new Error(at.reason); }
  const chrome = browser ?? await openChrome();
  try {
    let typed = 0;
    const left: string[] = [], findings: FormFinding[] = [];
    for (const url of o.urls) {
      const page = await walkPage(chrome, url, o);
      typed += page.typed;
      left.push(...page.left);
      findings.push(...page.findings);
    }
    return { schema: 'siso.form-walk/1', ok: findings.length === 0, typed, left, findings };
  } finally { if (!browser) await chrome.close(); }
}
export function formatForms(report: FormReport): string {
  return `${[...report.left.map((one) => `left ${one}`), ...report.findings.map((one) => `BAD  ${one.url} "${one.field}" ${one.message} (${one.rule})`),
    `${report.ok ? 'PASS' : 'FAIL'}: ${report.typed} field(s) typed into, ${report.findings.length} problem(s)`].join('\n')}\n`;
}
