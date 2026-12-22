#!/usr/bin/env node
// Stands in for Chrome in chrome.test.ts: it speaks the same pipe. What happens on a page is named by the page's path.
import { createReadStream, createWriteStream } from 'node:fs';

const out = createWriteStream('', { fd: 4 });
/** In two pieces, cut in the middle of a letter, as a real pipe may do. */
const send = (message) => {
  const bytes = Buffer.from(`${JSON.stringify(message)}\0`);
  const middle = Math.max(1, bytes.indexOf('ế') + 1);
  out.write(bytes.subarray(0, middle));
  out.write(bytes.subarray(middle));
};
const told = [];
const held = new Map();
let pages = 0;

const ANSWERS = {
  'Browser.getVersion': () => ({ product: 'Pretend' }),
  'Target.createBrowserContext': () => ({ browserContextId: 'visitor' }),
  'Target.createTarget': () => ({ targetId: 'tab' }),
  'Target.attachToTarget': () => ({ sessionId: `page-${++pages}` }),
  'Page.navigate': (p) => (p.url.endsWith('/gone') ? { errorText: 'net::ERR_NAME_NOT_RESOLVED' } : { loaderId: p.url }),
  'Runtime.evaluate': (p) => ({
    told: { result: { value: told } },
    flags: { result: { value: process.argv.slice(2) } },
    words: { result: { value: 'Bánh mì, phở, chè: hết hàng, xin chờ một chút, tiếp tục' } },
    throws: { exceptionDetails: { text: 'Uncaught' }, result: {} },
  })[p.expression] ?? {},
};
const opened = (sessionId, loaderId) => send({ method: 'Page.lifecycleEvent', sessionId, params: { name: 'DOMContentLoaded', loaderId } });

function hear({ id, method, params, sessionId }) {
  told.push([method, params]);
  if (process.env.PRETEND_CHROME === 'dies') { process.stderr.write('starting\nno display to draw on\n', () => process.exit(3)); return; }
  if (process.env.PRETEND_CHROME === 'silent') return;
  const path = method === 'Page.navigate' ? new URL(params.url).pathname : '';
  if (path === '/early') opened(sessionId, params.url);
  if (method === 'Runtime.evaluate' && params.expression.startsWith('error:')) send({ id, error: { message: params.expression.slice(6) } });
  else send({ id, result: ANSWERS[method]?.(params) ?? {} });
  if (path === '/dialog') send({ method: 'Page.javascriptDialogOpening', sessionId, params: { message: 'Hello' } });
  if (method === 'Page.handleJavaScriptDialog') opened(sessionId, 'http://shop.test/dialog');
  if (path === '/list') {
    opened(sessionId, 'about:blank'); // an older page's news is not this page's
    held.set(sessionId, 2);
    send({ method: 'Fetch.requestPaused', sessionId, params: { requestId: 'r1', resourceType: 'Document', request: { url: params.url, method: 'GET' } } });
    send({ method: 'Fetch.requestPaused', sessionId, params: { requestId: 'r2', resourceType: 'XHR', request: { url: 'http://shop.test/data', method: 'POST' } } });
  }
  if (method.startsWith('Fetch.') && method !== 'Fetch.enable') {
    held.set(sessionId, held.get(sessionId) - 1);
    if (held.get(sessionId) === 0) opened(sessionId, 'http://shop.test/list');
  }
}

let rest = '';
createReadStream('', { fd: 3, encoding: 'utf8' }).on('data', (chunk) => {
  const lines = (rest + chunk).split('\0');
  rest = lines.pop();
  for (const line of lines) hear(JSON.parse(line));
}).on('end', () => process.exit(0));
