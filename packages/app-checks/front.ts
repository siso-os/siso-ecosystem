// A front that stands before another service: its own secrets stay with it, and a service that goes quiet does not take the caller along.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { broken, cannotJudge, held, judged, LATE, within, type Verdict } from './verdict.ts';

export interface FrontApp {
  /** The app's own forwarding of this request to the service at `upstream` (an `http://127.0.0.1:port` address). */
  forward(request: Request, upstream: string): Promise<Response>;
}
export interface FrontWithSecrets extends FrontApp {
  /** Made-up values of what only the front may see: its session cookie, its device cookie, its bearer header. */
  readonly cookies: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
}

async function serving<T>(handle: (request: IncomingMessage, response: ServerResponse) => void, run: (at: string) => Promise<T>): Promise<T> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  try {
    if (address === null || typeof address === 'string') throw new Error('the stand-in service has no port');
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export function frontKeepsItsOwnSecrets(app: FrontWithSecrets): Promise<Verdict> {
  return judged('front-keeps-its-own-secrets', async () => {
    const seen: string[] = [];
    const cookie = [...Object.entries(app.cookies).map(([name, value]) => `${name}=${value}`), 'theirs=1'].join('; ');
    await serving((request, response) => { seen.push(JSON.stringify([request.url, request.headers])); response.end('ok'); }, async (at) => {
      await (await app.forward(new Request('https://front.test/api/thing', { headers: { ...app.headers, cookie } }), at)).arrayBuffer();
    });
    if (seen.length === 0) return cannotJudge('nothing reached the service behind');
    const all = seen.join('\n');
    const leaked = [...Object.entries(app.cookies), ...Object.entries(app.headers ?? {})].filter(([, value]) => all.includes(value)).map(([name]) => name);
    return leaked.length > 0 ? broken(`the service behind was handed the front's own ${leaked.join(', ')}`) : held('the service behind saw none of them');
  });
}

/** Three ways a service fails: it never answers, it dies half way through, and the caller gives up first. */
export function deadServiceDoesNotHoldTheCaller(app: FrontApp, budgetMs = 20_000): Promise<Verdict> {
  return judged('dead-service-does-not-hold-the-caller', async () => {
    let arrived = (): void => {}, dropped = (): void => {};
    return serving((request, response) => {
      if (request.url === '/fine') { response.end('hello'); return; }
      if (request.url === '/cut') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
        response.write('half', () => { response.destroy(); });
        return;
      }
      response.on('close', () => { dropped(); });
      arrived();
    }, async (at) => {
      const ask = (path: string, signal?: AbortSignal): Promise<string> =>
        app.forward(new Request(`https://front.test${path}`, signal === undefined ? {} : { signal }), at).then(async (r) => `${r.status} ${await r.text()}`);
      if (await within(budgetMs, ask('/fine')) !== '200 hello') return cannotJudge('a healthy answer did not come through');

      const gone = new AbortController();
      const got = new Promise<void>((resolve) => { arrived = resolve; });
      const left = new Promise<void>((resolve) => { dropped = resolve; });
      const abandoned = ask('/silent', gone.signal).catch(() => 'gave up');
      if (await within(budgetMs, got) === LATE) return cannotJudge('a request never reached the service');
      gone.abort();
      const noticed = await within(budgetMs, left);
      await within(budgetMs, abandoned);
      if (noticed === LATE) return broken('the caller gave up and the request to the service was left open');

      const cut = await within(budgetMs, ask('/cut').catch(() => 'failed'));
      if (cut === LATE) return broken('the service died half way and the caller was left waiting');
      if (cut === '200 half') return broken('half an answer was passed on as a whole one');
      const silent = await within(budgetMs, ask('/silent').catch(() => 'failed'));
      return silent === LATE ? broken(`a service that never answers holds the caller past ${budgetMs} ms: no time limit`)
        : held('each failure ends, and ends as a failure');
    });
  });
}
