// Chrome over its own pipe: no package to install, and no port that anything else on the machine could reach.
//   SISO_CHROME_BIN=<path> (or BEDROCK_CHROMIUM) names the browser. Without it: a chrome-headless-shell, which starts quicker, then an installed one.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type CdpFields = Readonly<Record<string, unknown>>;
export interface PageSize { readonly width: number; readonly height: number; readonly mobile?: boolean | undefined }
export interface PageRequest { readonly url: string; readonly method: string; /** fetch, xhr, script, image, … */ readonly kind: string }
export interface Page {
  /** Every request passes here first. Answer false and it is refused, as if the network were gone. */
  guard(pass: (r: PageRequest) => boolean): Promise<void>;
  /** null when it opened, else why it did not. */
  open(url: string, limitMs: number): Promise<string | null>;
  wait(ms: number): Promise<void>;
  /** What the expression gives; undefined while the page is moving to another address. */
  read(expression: string): Promise<unknown>;
  close(): Promise<void>;
}
export interface CdpPage extends Page {
  /** Send a CDP command on this page's session and wait for its result. */
  send(method: string, params?: CdpFields): Promise<CdpFields>;
  /** Fire-and-forget a CDP command on this page's session. */
  say(method: string, params?: CdpFields): void;
  /** Subscribe to a CDP event on this page's session. Returns an unsubscribe function. */
  on(event: string, fn: (params: CdpFields) => void): () => void;
  /** Wait for a single occurrence of a CDP event on this page's session within limitMs. */
  once(event: string, limitMs: number): Promise<CdpFields>;
}
export interface Browser {
  newPage(size: PageSize): Promise<Page>;
  newCdpPage?(size: PageSize): Promise<CdpPage>;
  close(): Promise<void>;
}

const INSTALLED = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];
const SHELL = 'chrome-headless-shell';
const inside = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const newestFirst = (names: readonly string[]): string[] => names.toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }));

/** Where a chrome-headless-shell for this machine may be: on PATH, then the newest one that T3 Code, Puppeteer or Playwright keeps. */
function headlessShells(env: NodeJS.ProcessEnv, home: string): string[] {
  const t3 = join(home, '.t3/tools', SHELL, `${process.platform}-${process.arch}`);
  const puppeteer = join(home, '.cache/puppeteer', SHELL);
  const playwright = [join(home, '.cache/ms-playwright'), join(home, 'Library/Caches/ms-playwright')];
  return [
    ...(env['PATH'] ?? '').split(delimiter).filter((d) => d !== '').map((d) => join(d, SHELL)),
    ...newestFirst(inside(t3)).map((v) => join(t3, v, SHELL)),
    ...newestFirst(inside(puppeteer)).flatMap((v) => inside(join(puppeteer, v)).map((build) => join(puppeteer, v, build, SHELL))),
    ...playwright.flatMap((dir) => newestFirst(inside(dir).filter((v) => v.startsWith('chromium_headless_shell-')))
      .flatMap((v) => inside(join(dir, v)).flatMap((build) => [join(dir, v, build, SHELL), join(dir, v, build, 'headless_shell')]))),
  ];
}

export function findChrome(env: NodeJS.ProcessEnv = process.env, home = homedir(), there: (p: string) => boolean = existsSync): string {
  const named = [env['SISO_CHROME_BIN'], env['BEDROCK_CHROMIUM']].find((v) => v !== undefined && v.trim() !== '');
  if (named !== undefined) return named.trim();
  const found = [...headlessShells(env, home), ...INSTALLED].find(there);
  if (found === undefined) throw new Error('no Chrome or Chromium found: name one in SISO_CHROME_BIN or BEDROCK_CHROMIUM');
  return found;
}

type Fields = Readonly<Record<string, unknown>>;
interface Wire {
  /** Ask, and wait for the answer. */
  ask(method: string, params?: Fields, session?: string): Promise<Fields>;
  /** Say, and do not wait: the page may have dropped the request by itself, and then there is no answer worth having. */
  say(method: string, params: Fields, session?: string): void;
  readonly ears: Map<string, (method: string, params: Fields) => void>;
  end(why: string): void;
}
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const fields = (v: unknown): Fields => (isRecord(v) ? v : {});

function wire(write: Writable, read: Readable, limitMs: number): Wire {
  let next = 0;
  let ended = '';
  let rest = '';
  const waiting = new Map<number, { readonly ok: (v: Fields) => void; readonly no: (e: Error) => void }>();
  const ears: Wire['ears'] = new Map();
  const end = (why: string): void => {
    ended ||= why;
    for (const w of waiting.values()) w.no(new Error(ended));
    waiting.clear();
  };
  const hear = (line: string): void => {
    const m = fields(parseJson(line));
    if (typeof m['id'] !== 'number') { ears.get(text(m['sessionId']))?.(text(m['method']), fields(m['params'])); return; }
    const w = waiting.get(m['id']);
    waiting.delete(m['id']);
    if (isRecord(m['error'])) w?.no(new Error(text(m['error']['message'])));
    else w?.ok(fields(m['result']));
  };
  read.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = `${rest}${chunk}`.split('\0');
    rest = lines.pop() ?? '';
    for (const line of lines) hear(line);
  });
  write.on('error', (e) => { end(`Chrome does not listen: ${e.message}`); });
  const send = (id: number, method: string, params: Fields, sessionId?: string): void => {
    write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  };
  return {
    ears, end,
    say(method, params, session) { if (ended === '') send(++next, method, params, session); },
    ask: (method, params = {}, session) => new Promise((resolve, reject) => {
      if (ended !== '') { reject(new Error(ended)); return; }
      const id = ++next;
      const limit = setTimeout(() => { waiting.delete(id); reject(new Error(`Chrome did not answer ${method} in ${limitMs} ms`)); }, limitMs);
      waiting.set(id, {
        ok: (v) => { clearTimeout(limit); resolve(v); },
        no: (e) => { clearTimeout(limit); reject(e); },
      });
      send(id, method, params, session);
    }),
  };
}

const NO_WORKERS = 'if (navigator.serviceWorker) navigator.serviceWorker.register = () => new Promise(() => {});';

async function openPage(w: Wire, size: PageSize): Promise<CdpPage> {
  const { browserContextId } = await w.ask('Target.createBrowserContext');
  const { targetId } = await w.ask('Target.createTarget', { url: 'about:blank', browserContextId });
  const session = text((await w.ask('Target.attachToTarget', { targetId, flatten: true }))['sessionId']);
  const ready = new Set<string>();
  const listeners = new Map<string, Set<(params: CdpFields) => void>>();
  let opened: () => void = () => {};
  let pass: (r: PageRequest) => boolean = () => true;
  let guarded = false;
  const subscribe = (event: string, fn: (params: CdpFields) => void): (() => void) => {
    let set = listeners.get(event);
    if (set === undefined) { set = new Set(); listeners.set(event, set); }
    set.add(fn);
    return () => { set?.delete(fn); if (set?.size === 0) listeners.delete(event); };
  };
  w.ears.set(session, (method, p) => {
    const subs = listeners.get(method);
    if (subs !== undefined && subs.size > 0) {
      for (const fn of subs) fn(p);
    }
    if (method === 'Fetch.requestPaused' && (guarded || subs === undefined || subs.size === 0)) {
      const r = fields(p['request']);
      const through = pass({ url: text(r['url']), method: text(r['method']), kind: text(p['resourceType']).toLowerCase() });
      if (through) w.say('Fetch.continueRequest', { requestId: p['requestId'] }, session);
      else w.say('Fetch.failRequest', { requestId: p['requestId'], errorReason: 'ConnectionFailed' }, session);
    } else if (method === 'Page.lifecycleEvent' && p['name'] === 'DOMContentLoaded') {
      ready.add(text(p['loaderId']));
      opened();
    } else if (method === 'Page.javascriptDialogOpening' && (subs === undefined || subs.size === 0)) {
      w.say('Page.handleJavaScriptDialog', { accept: false }, session); // it stops the whole page
    }
  });
  await w.ask('Page.enable', {}, session);
  await Promise.all([
    w.ask('Page.setLifecycleEventsEnabled', { enabled: true }, session),
    w.ask('Page.addScriptToEvaluateOnNewDocument', { source: NO_WORKERS }, session),
    w.ask('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 1,
      mobile: size.mobile === true,
    }, session),
  ]);
  return {
    send: (method, params = {}) => w.ask(method, params, session),
    say: (method, params = {}) => { w.say(method, params, session); },
    on: subscribe,
    once: (event, limitMs) => new Promise<CdpFields>((resolve, reject) => {
      const off = subscribe(event, (p) => { clearTimeout(timer); off(); resolve(p); });
      const timer = setTimeout(() => { off(); reject(new Error(`Chrome did not emit ${event} in ${String(limitMs)} ms`)); }, limitMs);
    }),
    async guard(decide) {
      guarded = true;
      pass = decide;
      await w.ask('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, session);
    },
    async open(url, limitMs) {
      const { errorText, loaderId } = await w.ask('Page.navigate', { url }, session);
      if (text(errorText) !== '') return text(errorText);
      return new Promise((resolve) => {
        const limit = setTimeout(() => { resolve(`not open after ${limitMs} ms`); }, limitMs);
        opened = () => { if (ready.has(text(loaderId))) { clearTimeout(limit); resolve(null); } };
        opened(); // it may have been quicker than the answer to our question
      });
    },
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    async read(expression) {
      const { result, exceptionDetails } = await w.ask('Runtime.evaluate', { expression, returnByValue: true }, session)
        .catch((e: unknown): Fields => { if (e instanceof Error && /context|navigated/.test(e.message)) return {}; throw e; });
      if (exceptionDetails !== undefined) throw new Error(`the page could not be read: ${text(fields(exceptionDetails)['text'])}`);
      return fields(result)['value'];
    },
    async close() {
      listeners.clear();
      w.ears.delete(session);
      await w.ask('Target.disposeBrowserContext', { browserContextId });
    },
  };
}

const FLAGS = [
  '--headless', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--mute-audio',
  '--disable-background-networking', '--disable-component-update', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-site-isolation-trials', // a frame from another company then stays in the page's own process, where its requests are seen
];
/** Starts a hidden Chrome with an empty profile of its own. Closing it, or this program ending, ends Chrome. */
export async function openChrome(
  path: string = findChrome(),
  limitMs = 30_000,
  extraFlags: readonly string[] = [],
): Promise<Browser> {
  const profile = mkdtempSync(join(tmpdir(), 'bedrock-ui-chrome-'));
  const child = spawn(path, [...FLAGS, ...extraFlags, `--user-data-dir=${profile}`], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const [, , , write, read] = child.stdio;
  if (!(write instanceof Writable && read instanceof Readable)) throw new Error('Chrome has no pipe');
  const w = wire(write, read, limitMs);
  let last = '';
  child.stderr?.setEncoding('utf8').on('data', (s: string) => { last = s.trim().split('\n').at(-1) ?? last; });
  const gone = new Promise<void>((resolve) => {
    child.once('error', (e) => { w.end(`Chrome did not start: ${e.message}`); resolve(); });
    child.once('exit', (code) => { w.end(`Chrome stopped (${code ?? 'killed'}): ${last}`); resolve(); });
  });
  const close = async (): Promise<void> => {
    w.say('Browser.close', {}); // asked first: it stops its helpers, which go on writing to the profile if it is only killed
    const hung = setTimeout(() => child.kill('SIGKILL'), 3000);
    await gone;
    clearTimeout(hung);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch (e) { process.stderr.write(`left behind: ${profile} (${String(e)})\n`); }
  };
  try { await w.ask('Browser.getVersion'); } catch (e) { await close(); throw e; }
  return { newPage: (size) => openPage(w, size), newCdpPage: (size) => openPage(w, size), close };
}
