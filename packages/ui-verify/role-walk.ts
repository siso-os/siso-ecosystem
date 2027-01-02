// role-walk: open every screen a role is offered, signed in as that role, and every screen it must not have.
//   siso-walks role-walk --manifest roles.json --url http://127.0.0.1:3000 [--json]
// The screens come from the menu itself, so a new menu item is walked without anyone listing it. Every visit is a browser of its own, and
// it only reads: a request that is not GET, HEAD or OPTIONS is refused, and a link that signs out is not followed.
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { openChrome, type Browser, type CdpPage } from './chrome.ts';
import { isWaiting } from './cut-off.core.ts';
import { mayVisit } from './cut-off.ts';
import { judgeBlocked, judgeOffered, type Visit, type WalkProblem } from './role-walk.core.ts';
import { isDestructiveLabel } from './smoke.ts';

export interface WalkRole {
  readonly name: string;
  /** `name=value`, as the browser keeps them. A role without cookies or `signIn` is a visitor. */
  readonly cookies?: readonly string[];
  /** Signs in by hand, where a cookie is not enough. It runs before every visit, on a page of its own. */
  readonly signIn?: (page: CdpPage, base: string) => Promise<void>;
  /** Screens it must be able to open, on top of what its menu links to. */
  readonly offered?: readonly string[];
  readonly blocked?: readonly string[];
}
export interface RoleWalkOptions {
  readonly base: string;
  readonly roles: readonly WalkRole[];
  /** Where the menu is. `/` by default. */
  readonly home?: string;
  /** The links that are the menu. Empty: only `offered` counts. */
  readonly menu?: string;
  /** How this app says no, when it is neither a status nor in a heading. Matched against each line. */
  readonly denied?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly limitMs?: number;
}
export interface WalkFinding extends WalkProblem { readonly role: string; readonly path: string }
export interface WalkReport {
  readonly schema: 'siso.role-walk/1';
  readonly ok: boolean;
  readonly roles: readonly { readonly role: string; readonly offered: readonly string[]; readonly blocked: readonly string[] }[];
  readonly findings: readonly WalkFinding[];
}
export const DEFAULT_MENU = 'nav a[href], [role="navigation"] a[href], aside a[href]';
const READS = new Set(['GET', 'HEAD', 'OPTIONS']), DATA = new Set(['Fetch', 'XHR']), OPEN_ENDED = new Set(['EventSource', 'WebSocket', 'Ping', 'Media']);
const AT_ONCE = 4, LOOK_MS = 100, STILL_LOOKS = 5;

const look = (menu: string): string => `(() => {
  const tidy = (t) => (t || '').split('\\n').map((l) => l.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const seen = (e) => e.checkVisibility() && e.getBoundingClientRect().width > 0;
  const all = (css) => [...document.querySelectorAll(css)];
  return {
    landed: location.href, lines: tidy(document.body && document.body.innerText),
    names: [document.title, ...all('h1, h2, [role="heading"]').filter(seen).map((e) => e.innerText)].flatMap(tidy),
    things: all('input, button, select, textarea, img, video, canvas').filter(seen).length,
    password: all('input[type="password"]').some(seen),
    links: ${menu === '' ? '[]' : `all(${JSON.stringify(menu)})
      .map((a) => ({ to: a.href, label: (a.innerText || a.getAttribute('aria-label') || '').trim() }))`},
  };
})()`;
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one) => typeof one === 'string') : []);
interface Opened { readonly visit: Visit; readonly links: readonly string[] }

/** Collects what the browser says while a page opens: its status, what it asked for and did not get, and what broke. */
async function listen(page: CdpPage): Promise<{ status: () => number | null; busy: () => boolean; refused: string[]; crashes: string[] }> {
  const waiting = new Set<unknown>(), refused: string[] = [], crashes: string[] = [];
  const tree = (await page.send('Page.getFrameTree'))['frameTree'], frame = isRecord(tree) && isRecord(tree['frame']) ? tree['frame']['id'] : '';
  let status: number | null = null;
  page.on('Network.requestWillBeSent', (e) => { if (!OPEN_ENDED.has(String(e['type']))) waiting.add(e['requestId']); });
  for (const end of ['Network.loadingFinished', 'Network.loadingFailed']) page.on(end, (e) => { waiting.delete(e['requestId']); });
  page.on('Network.responseReceived', (e) => {
    const answer = e['response'];
    if (!isRecord(answer) || typeof answer['status'] !== 'number') return;
    if (e['type'] === 'Document' && e['frameId'] === frame) status = answer['status'];
    else if (DATA.has(String(e['type'])) && (answer['status'] === 401 || answer['status'] === 403 || answer['status'] >= 500)) {
      refused.push(`${answer['status']} ${new URL(String(answer['url'])).pathname}`);
    }
  });
  page.on('Runtime.exceptionThrown', (e) => {
    const details = e['exceptionDetails'], thrown = isRecord(details) ? details['exception'] : undefined;
    const said = isRecord(thrown) ? thrown['description'] : isRecord(details) ? details['text'] : undefined;
    crashes.push((typeof said === 'string' ? said : 'an error').split('\n')[0] ?? '');
  });
  await Promise.all([page.send('Network.enable'), page.send('Runtime.enable')]);
  return { status: () => status, busy: () => waiting.size > 0, refused, crashes };
}
async function signedIn(page: CdpPage, role: WalkRole, base: string): Promise<void> {
  for (const cookie of role.cookies ?? []) {
    const at = cookie.indexOf('='), name = cookie.slice(0, at).trim();
    await page.send('Network.setCookie', { name, value: cookie.slice(at + 1).trim(), url: base,
      ...(/^__(?:Host|Secure)-/.test(name) ? { secure: true } : {}) });
  }
  await role.signIn?.(page, base);
}
async function open(browser: Browser, role: WalkRole, address: string, o: RoleWalkOptions, menu: string): Promise<Opened> {
  if (!browser.newCdpPage) throw new Error('this browser cannot be listened to');
  const page = await browser.newCdpPage({ width: 1280, height: 800 });
  try {
    await signedIn(page, role, o.base);
    const heard = await listen(page);
    await page.guard((request) => READS.has(request.method));
    const why = await page.open(address, o.limitMs ?? 20_000);
    let seen: Record<string, unknown> = {}, last = '', same = 0, waiting = true;
    // Still for half a second with nothing under way. A screen may show its frame first and send the person away after that.
    for (let left = (o.limitMs ?? 20_000) / 2 / LOOK_MS; left > 0 && same < STILL_LOOKS; left--) {
      await page.wait(LOOK_MS);
      const now = await page.read(look(menu));
      seen = isRecord(now) ? now : {};
      waiting = isWaiting({ lines: strings(seen['lines']), alerts: [] });
      const text = JSON.stringify(seen);
      same = text === last && !waiting && !heard.busy() ? same + 1 : 0;
      last = text;
    }
    const links = (Array.isArray(seen['links']) ? seen['links'] : []).filter(isRecord)
      .filter((link) => !isDestructiveLabel(String(link['label'])) && !/(?:log|sign)-?out/i.test(String(link['to']))).map((link) => String(link['to']));
    return { links, visit: {
      asked: address, why, status: heard.status(), landed: typeof seen['landed'] === 'string' ? seen['landed'] : address,
      names: strings(seen['names']), lines: strings(seen['lines']), things: Number(seen['things'] ?? 0), password: seen['password'] === true,
      waiting, crashes: heard.crashes, refused: [...new Set(heard.refused)],
    } };
  } finally { await page.close(); }
}

const short = (address: string, base: string): string => { const u = new URL(address, base); return u.pathname + u.search; };
/** The menu of this role: links to this app, each once. */
async function menuOf(browser: Browser, role: WalkRole, o: RoleWalkOptions): Promise<string[]> {
  const menu = o.menu ?? DEFAULT_MENU;
  if (menu === '') return [];
  const { links } = await open(browser, role, new URL(o.home ?? '/', o.base).href, o, menu);
  return links.filter((link) => new URL(link).origin === new URL(o.base).origin).map((link) => short(link, o.base));
}
async function walkRole(browser: Browser, role: WalkRole, o: RoleWalkOptions): Promise<{ offered: string[]; blocked: string[]; findings: WalkFinding[] }> {
  const own = o.denied === undefined ? null : new RegExp(o.denied, 'i');
  const offered = [...new Set([...(await menuOf(browser, role, o)), ...(role.offered ?? []).map((path) => short(path, o.base))])].toSorted();
  const blocked = [...new Set((role.blocked ?? []).map((path) => short(path, o.base)))].toSorted();
  const say = (path: string, problems: readonly WalkProblem[]): WalkFinding[] => problems.map((one) => ({ ...one, role: role.name, path }));
  const visits = [...offered.map((path) => ({ path, judge: judgeOffered })), ...blocked.map((path) => ({ path, judge: judgeBlocked }))];
  const findings = (await mapBounded(visits, AT_ONCE, async ({ path, judge }) =>
    say(path, judge((await open(browser, role, new URL(path, o.base).href, o, '')).visit, own)))).flat();
  // On the menu and forbidden at once: one of the two is wrong, whatever the screen does.
  for (const path of blocked.filter((one) => offered.includes(one)))
    findings.push(...say(path, [{ rule: 'role-walk/blocked-offered', message: 'is not for this role and is on its menu' }]));
  // With a session that has run out everything is blocked, so a role that opens nothing has proved nothing.
  if (offered.length === 0 && (role.cookies ?? role.signIn)) {
    const message = 'shows no menu to this role; name its screens in "offered"';
    findings.push(...say(o.home ?? '/', [{ rule: 'role-walk/nothing-offered', message }]));
  }
  return { offered, blocked, findings };
}
export async function walkRoles(o: RoleWalkOptions, browser?: Browser): Promise<WalkReport> {
  const no = mayVisit(o.base, o.env);
  if (no !== null) throw new Error(no);
  if (o.roles.length === 0 || new Set(o.roles.map((role) => role.name)).size < o.roles.length) throw new Error('name each role once, and at least one');
  const chrome = browser ?? await openChrome();
  try {
    const roles: { role: string; offered: string[]; blocked: string[] }[] = [], findings: WalkFinding[] = [];
    for (const role of o.roles) {
      const walked = await walkRole(chrome, role, o);
      roles.push({ role: role.name, offered: walked.offered, blocked: walked.blocked });
      findings.push(...walked.findings);
    }
    // A misspelt address is "blocked" for everybody. It means something only when somebody else can open it.
    const real = new Set(roles.flatMap((role) => role.offered));
    for (const { role, blocked } of roles) {
      for (const path of blocked.filter((one) => !real.has(one))) {
        findings.push({ role, path, rule: 'role-walk/blocked-unproven', message: 'is refused to this role, but no role here opens it, so it may not exist' });
      }
    }
    return { schema: 'siso.role-walk/1', ok: findings.length === 0, roles, findings };
  } finally { if (!browser) await chrome.close(); }
}
export function formatWalk(report: WalkReport): string {
  const roles = report.roles.map((one) => `${one.role}: ${one.offered.length} offered, ${one.blocked.length} blocked`);
  const bad = report.findings.map((one) => `BAD  ${one.role} ${one.path} ${one.message} (${one.rule})`);
  return `${[...roles, ...bad, report.ok ? 'PASS' : `FAIL: ${report.findings.length}`].join('\n')}\n`;
}
