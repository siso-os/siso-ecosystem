import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Browser, Page, PageRequest } from './chrome.ts';
import { judgeCut, type Seen } from './cut-off.core.ts';
import { formatCutReport, mayVisit, runCutOff } from './cut-off.ts';
import { runCli } from './siso-ui.ts';

const seen = (text: string, alert = ''): Seen => ({ lines: text.split('/').map((l) => l.trim()), alerts: alert === '' ? [] : [alert] });

const LOST_VI = 'Không tải được danh sách';

test('judgeCut: what the page said when its data did not arrive', () => {
  const top = 'Software by industry / 3,665 kinds of business, each with its own list';
  const trades = seen(`${top} / Shops / Nail salon / Law firm / Brewery`);
  const cases: readonly (readonly [string, Seen, Seen, string, string])[] = [
    ['a counter moved', seen(`${top} / 409`), seen(`${top} / 715`), 'same', ''],
    ['the list became nothing', trades, seen(`${top} / Shops / No industry by that name`), 'claims-nothing', 'No industry by that name'],
    ['small, but a claim', trades, { ...trades, lines: [...trades.lines, 'Nothing matches'] }, 'claims-nothing', 'Nothing matches'],
    ['a zero that was a number', seen('Every project and its parts, read each night / 173 / components read / All picked / 0'),
      seen('Every project and its parts, read each night / 0 / components read / All picked / 0 / Reading the census…'), 'claims-nothing', '0 components read'],
    ['it admits it', trades, seen(`${top} / The list did not load.`), 'says-so', 'The list did not load.'],
    ['it admits it in another language', trades, seen(`${top} / ${LOST_VI}`, LOST_VI), 'says-so', LOST_VI],
    ...['Something went wrong', 'You are offline', 'The service is unavailable', 'Failed to load the list', 'We could not get the list.', 'Please try again']
      .map((l) => [l, trades, seen(`${top} / ${l}`), 'says-so', l] as const),
    ...['Loading', 'Reading the list', 'Please wait', 'Almost…'].map((l) => [l, trades, seen(`${top} / ${l}`), 'stuck', l] as const),
    ...['0 found', 'There is nothing here', 'None'].map((l) => [l, trades, seen(`${top} / ${l}`), 'claims-nothing', l] as const),
    ['it waits for ever', trades, seen('Opening the hub…'), 'stuck', 'Opening the hub…'],
    ['nothing is left', trades, seen(''), 'blank', ''],
    ['a hole', trades, seen(top), 'silent', ''],
    ['never opened', seen('Opening…'), seen('Opening…'), 'unopened', 'Opening…'],
  ];
  for (const [name, normal, cut, verdict, line] of cases) {
    const r = judgeCut(normal, cut);
    assert.deepEqual([r.verdict, r.line, r.ok], [verdict, line, verdict === 'same' || verdict === 'says-so'], name);
  }
});

test('an alert that was there all along is no admission', () => {
  const notice = 'Order before noon and collect it after three';
  const normal = seen(`Stock / Bread, cakes and pies for the whole week / ${notice}`, notice);
  assert.equal(judgeCut(normal, seen(`Stock / ${notice}`, notice)).verdict, 'silent');
});

interface Site {
  /** What the page asks for: address, method and kind. */
  readonly asks: readonly (readonly [string, string, string])[];
  /** What it shows at each look, given whether every request was let through. */
  readonly shows: (look: number, whole: boolean) => string;
}
interface Fake { readonly openBrowser: () => Promise<Browser>; readonly sent: string[]; readonly looks: number[]; open: number; most: number; closed: number }
const WORDS = 'Bread, cakes and pies for the whole week / Order before noon / Collect after three';

function fake(site: Site, fail: string | null = null): Fake {
  const browser: Browser = {
    newPage(size) { assert.deepEqual(size, { width: 390, height: 844 }); return Promise.resolve(page()); },
    close() { f.closed++; return Promise.resolve(); },
  };
  const f: Fake = { sent: [], looks: [], open: 0, most: 0, closed: 0, openBrowser: () => Promise.resolve(browser) };
  function page(): Page {
    let pass: (r: PageRequest) => boolean = () => assert.fail('nothing guards the page');
    let whole = true;
    const at = f.looks.push(0) - 1;
    f.open++;
    f.most = Math.max(f.most, f.open);
    return {
      guard: (decide) => { pass = decide; return Promise.resolve(); },
      open(_url, limitMs) {
        assert.equal(limitMs, 20_000);
        for (const [url, method, kind] of fail === null ? site.asks : []) {
          if (pass({ url, method, kind })) f.sent.push(`${method} ${url}`);
          else if (method === 'GET') whole = false;
        }
        return Promise.resolve(fail);
      },
      wait: () => { f.looks[at] = (f.looks[at] ?? 0) + 1; return Promise.resolve(); },
      // The real script runs, against a page of this text: its lines are untidy, and a line starting with "!" is an alert,
      // one starting with "~" is in the footer.
      read(script) {
        let lines = site.shows(f.looks[at] ?? 0, whole).split(' / ');
        const alerts = lines.filter((l) => l.startsWith('!')).map((l) => ({ innerText: `\n${l.slice(1)}  \n` }));
        const text = (): string => lines.map((l) => ` ${l.replace(/^[!~]/, '').replaceAll(' ', '   ')} `).join('\n\n');
        const setProperty = (...how: string[]): void => {
          assert.deepEqual(how, ['display', 'none', 'important']);
          lines = lines.filter((l) => !l.startsWith('~'));
        };
        const footer = { style: { setProperty } };
        const document = { body: { get innerText() { return text(); } }, querySelectorAll: (css: string) => (css === '.foot' ? [footer] : alerts) };
        const got: unknown = runInNewContext(script, { document });
        return Promise.resolve(JSON.parse(JSON.stringify(got)) as unknown);
      },
      close: () => { f.open--; return Promise.resolve(); },
    };
  }
  return f;
}
const HERE = 'http://127.0.0.1:4000';
const DATA = [`${HERE}/list.json`, 'GET', 'fetch'] as const;
const OTHER = ['https://sign-in.example.net/key.js', 'GET', 'script'] as const;
const verdicts = async (f: Fake, urls: readonly string[] = [`${HERE}/`]): Promise<string[]> =>
  (await runCutOff({ openBrowser: f.openBrowser, urls, env: {} })).findings.map((x) => `${x.cut} ${x.verdict}`);

test('forty letters are a page, thirty-nine are not', () => {
  const says = (normal: number, cut: number): string => judgeCut(seen('ab '.repeat(20).slice(0, normal)), seen('x'.repeat(cut))).verdict;
  assert.deepEqual([says(39, 40), says(40, 40), says(40, 39)], ['unopened', 'same', 'same']);
  const trades = seen('Bread Cakes Pies Rolls Buns Tarts Scones Loaves Flans');
  assert.deepEqual([40, 39].map((n) => judgeCut(trades, seen('x'.repeat(n))).verdict), ['silent', 'blank']);
});

test('each cut is tried where the page has something to refuse, and only there', async () => {
  const shows = (_look: number, whole: boolean): string => (whole ? WORDS : 'Nothing baked today');
  assert.deepEqual(await verdicts(fake({ asks: [DATA], shows })), ['data claims-nothing']);
  assert.deepEqual(await verdicts(fake({ asks: [OTHER], shows })), ['others claims-nothing']);
  assert.deepEqual(await verdicts(fake({ asks: [DATA, OTHER], shows: () => WORDS })), ['data same', 'others same']);
  assert.deepEqual(await verdicts(fake({ asks: [[`${HERE}/app.js`, 'GET', 'script']], shows })), []);
});

test('what the page script reads: tidy lines, and alerts in any language', async () => {
  const f = fake({ asks: [DATA], shows: (_look, whole) => (whole ? WORDS : `Order before noon / !${LOST_VI}`) });
  const { findings } = await runCutOff({ openBrowser: f.openBrowser, urls: [`${HERE}/`], env: {} });
  assert.deepEqual(findings, [{ url: `${HERE}/`, cut: 'data', refused: 1, verdict: 'says-so', ok: true, lost: 11, line: LOST_VI }]);
  const zero = fake({ asks: [DATA], shows: (_look, whole) => (whole ? `${WORDS} / 12 / loaves left` : `${WORDS} / 0 / loaves left`) });
  assert.equal((await runCutOff({ openBrowser: zero.openBrowser, urls: [`${HERE}/`], env: {} })).findings[0]?.line, '0 loaves left');
});

test('what is set aside is not read: an older shared footer is no loss, and a page of nothing but its footer is blank', async () => {
  const aside = async (shows: Site['shows'], css = ''): Promise<string | undefined> => {
    const { openBrowser } = fake({ asks: [OTHER], shows });
    return (await runCutOff({ openBrowser, urls: [`${HERE}/`], env: {}, aside: css })).findings[0]?.verdict;
  };
  const older: Site['shows'] = (_look, whole) => `${WORDS} / ~${whole ? 'Home Prices, Source Hub, Task Desk' : 'Models'}`;
  assert.equal(await aside(older), 'silent');
  assert.equal(await aside(older, '.foot'), 'same');
  assert.equal(await aside((_look, whole) => (whole ? `${WORDS} / ~Models` : '~Models'), '.foot'), 'blank');
  assert.equal(await aside((_look, whole) => (whole ? `${WORDS} / ~Models` : 'Bread, cakes and pies for the whole week / ~Models'), '.foot'), 'silent');
});

test('a page that opens slowly is not judged by its waiting words', async () => {
  // Both openings start with "Opening…". Read too early they look the same, and a page that never opens would pass.
  const slow = fake({ asks: [DATA], shows: (look, whole) => (whole && look > 7 ? WORDS : 'Opening the shop…') });
  assert.deepEqual(await verdicts(slow), ['data stuck']);
  const never = fake({ asks: [DATA, OTHER], shows: () => 'Opening the shop…' });
  assert.deepEqual(await verdicts(never), ['data unopened'], 'said once, and not tried again without its data');
  assert.equal(never.looks.length, 1);
});

test('a page that gives up after some seconds is given that long, and no longer', async () => {
  const late = (look: number): string => (look < 11 ? 'Opening the shop…' : 'The list did not load. / Try again');
  const patient = fake({ asks: [DATA], shows: (look, whole) => (whole ? WORDS : late(look)) });
  assert.deepEqual(await verdicts(patient), ['data says-so']);
  assert.deepEqual(patient.looks.filter((n) => n > 5), [11], 'it stops at the first honest answer');
  const never = fake({ asks: [DATA], shows: (_look, whole) => (whole ? WORDS : 'Opening the shop…') });
  await verdicts(never);
  assert.equal(Math.max(...never.looks), 18, 'nine seconds, half a second at a time');
});

test('it only reads: anything but GET and HEAD is refused, with or without the cut', async () => {
  const f = fake({ asks: [DATA, [`${HERE}/order`, 'POST', 'fetch'], [`${HERE}/ping`, 'HEAD', 'image']], shows: () => WORDS });
  await verdicts(f);
  assert.deepEqual([...new Set(f.sent)].toSorted(), [`GET ${HERE}/list.json`, `HEAD ${HERE}/ping`]);
});

test('a page that goes empty after a moment is caught', async () => {
  const f = fake({ asks: [DATA], shows: (look, whole) => (whole || look < 4 ? WORDS : 'Nothing here yet') });
  assert.deepEqual(await verdicts(f), ['data claims-nothing']);
});

test('an address that does not open is a finding, and the others are still looked at', async () => {
  const broken = fake({ asks: [DATA], shows: () => WORDS }, 'net::ERR_CONNECTION_REFUSED');
  const report = await runCutOff({ openBrowser: broken.openBrowser, urls: [`${HERE}/a`, `${HERE}/b`], env: {} });
  assert.deepEqual(report.findings.map((x) => [x.url, x.verdict, x.line, x.ok]),
    ['a', 'b'].map((p) => [`${HERE}/${p}`, 'unopened', 'net::ERR_CONNECTION_REFUSED', false]));
  assert.deepEqual([report.ok, broken.open, broken.closed], [false, 0, 1]);
});

test('ten pages are open at most, and the browser is closed at the end', async () => {
  const many = fake({ asks: [DATA], shows: () => WORDS });
  await verdicts(many, Array.from({ length: 14 }, (_, i) => `${HERE}/${i}`));
  assert.deepEqual([many.open, many.most, many.closed, many.looks.length], [0, 10, 1, 28]);
});

test('mayVisit: loopback, dev and our own named sites; a live host is refused whatever names it', async () => {
  const env = { BEDROCK_OWN_SITES: 'shop.example.org, app.example.org', SISO_LIVE_HOSTS: 'app.example.org' };
  assert.equal(mayVisit(`${HERE}/x`, {}), null);
  assert.equal(mayVisit('https://shop.example.org/list', env), null);
  assert.match(mayVisit('https://shop.example.org/', {}) ?? '', /BEDROCK_OWN_SITES/);
  assert.match(mayVisit('https://app.example.org/', env) ?? '', /LIVE is forbidden/);
  assert.match(mayVisit('https://me:pw@shop.example.org/', env) ?? '', /credentials/);
  assert.match(mayVisit('not an address', { BEDROCK_OWN_SITES: '' }) ?? '', /not an absolute URL/);
  const f = fake({ asks: [DATA], shows: () => WORDS });
  await assert.rejects(runCutOff({ openBrowser: f.openBrowser, urls: [`${HERE}/`, 'https://shop.example.org/'], env: {} }), /REFUSED https:\/\/shop/);
  assert.deepEqual(f.looks, [], 'refused before the first page opens');
  assert.equal((await runCutOff({ openBrowser: f.openBrowser, urls: ['https://shop.example.org/'], env })).ok, true, 'our own site, named');
});

test('the command: 0 when every page is honest, 1 when one is not, 2 when it could not look', async () => {
  const run = async (site: Site | null, ...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const code = await runCli(['cut-off', ...args], {
      out: (s) => { out += s; }, err: (s) => { err += s; }, fetch: () => assert.fail('no fetch'), makeDriver: () => assert.fail('no driver'),
      openBrowser: () => (site === null ? assert.fail('a browser was started') : fake(site).openBrowser()),
    });
    return { code, out, err };
  };
  const honest: Site = { asks: [DATA], shows: (_look, whole) => (whole ? WORDS : 'The list did not load.') };
  const good = await run(honest, '--url', `${HERE}/`, '--routes', '/a,/b');
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /^ok {3}http:\/\/127\.0\.0\.1:4000\/a without its data: says that something is missing \("The list did not load\."\)$/m);
  assert.match(good.out, /PASS: 2 page\(s\), 0 bad/);
  const bad = await run({ asks: [DATA], shows: (_look, whole) => (whole ? WORDS : 'Nothing here yet') }, '--url', `${HERE}/`, '--json');
  assert.equal(bad.code, 1);
  assert.match(bad.out, /"verdict": "claims-nothing"/);
  const footer: Site = { asks: [OTHER], shows: (_look, whole) => `${WORDS} / ~${whole ? 'Home Prices, Source Hub' : 'Models'}` };
  assert.equal((await run(footer, '--url', `${HERE}/`)).code, 1);
  assert.equal((await run(footer, '--url', `${HERE}/`, '--aside', '.foot')).code, 0);
  const refused = await run(null, '--url', 'https://shop.example.org/');
  assert.equal(refused.code, 2);
  assert.match(refused.err, /REFUSED/);
});

test('the report names the bad page, the cut and its words', () => {
  const finding = { url: `${HERE}/`, cut: 'others', refused: 2, verdict: 'stuck', ok: false, lost: 9, line: 'Opening…' } as const;
  const line = (what: string): string => `BAD  ${HERE}/ without ${what}: STAYS ON ITS WAITING WORDS ("Opening…")\n`;
  assert.equal(formatCutReport({ ok: false, checked: 3, findings: [{ ...finding, cut: 'data' }, finding] }),
    `${line('its data')}${line("other companies' servers")}FAIL: 3 page(s), 1 bad\n`);
  assert.match(formatCutReport({ ok: false, checked: 1, findings: [{ ...finding, verdict: 'unopened', line: '' }] }),
    /^BAD {2}http:\/\/127\.0\.0\.1:4000\/: DID NOT OPEN EVEN WITH EVERYTHING THERE\nFAIL/);
});
