// Read-only HTTP contracts for a loopback test server. Never follow a redirect or print response values.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { assertLoopbackOrigin } from './dev-fuzz-guard.ts';

function parseRoute(row: unknown) {
  if (!isRecord(row)) throw new Error('expected a route object');
  if (Object.keys(row).some(k => !['path', 'status', 'headers'].includes(k))) throw new Error('unknown route field');
  const { path, status, headers = {} } = row;
  if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[\\#\s]/.test(path)) throw new Error('expected a local route path');
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) throw new Error('expected an HTTP status');
  if (!isRecord(headers)) throw new Error('expected response headers');
  const expected = Object.entries(headers).map(([key, value]) => {
    if (!/^[a-z0-9-]+$/i.test(key) || typeof value !== 'string') throw new Error('invalid response header expectation');
    return { key, value };
  });
  return { path, status, expected };
}

async function checkRoute(origin: string, { path, status, expected }: ReturnType<typeof parseRoute>) {
  const failures: string[] = [];
  try {
    const response = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    if (response.status !== status) failures.push(`GET ${path}: expected ${status}, received ${response.status}`);
    for (const { key, value } of expected) {
      if (response.headers.get(key) !== value) failures.push(`GET ${path}: missing or incorrect ${key}`);
    }
  } catch {
    failures.push(`GET ${path}: request failed`);
  }
  return failures;
}

async function verify(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    url: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' },
  } });
  if (!values.url || !values.config) throw new Error('verify-routes requires --url ORIGIN --config FILE');
  const url = new URL(values.url);
  assertLoopbackOrigin(url.origin);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !/^(?:localhost|127\.[0-9.]+|\[::1\])$/.test(url.hostname)) throw new Error('expected a loopback origin');
  const raw: unknown = parseJson(readFileSync(values.config, 'utf8'));
  if (!isRecord(raw) || !Array.isArray(raw['routes']) || !raw['routes'].length) throw new Error('expected a nonempty routes array');
  const routes = raw['routes'].map(parseRoute);
  const failures: string[] = [];
  for (const route of routes) failures.push(...await checkRoute(url.origin, route));
  return { verdict: failures.length ? 'refused' : 'pass', checked: routes.length, failures };
}

export async function verifyRoutes(args: readonly string[]): Promise<number> {
  if (args.includes('--help')) {
    process.stdout.write('usage: siso verify-routes --url ORIGIN --config FILE [--json]\n');
    return 0;
  }
  const report = await verify(args).catch((error: unknown) => ({
    verdict: 'refused', checked: 0, failures: [error instanceof Error ? error.message : 'invalid contract'],
  }));
  const text = [`${report.verdict} (${report.checked} routes)`, ...report.failures].join('\n');
  process.stdout.write((args.includes('--json') ? JSON.stringify(report) : text) + '\n');
  return report.checked === 0 ? 2 : Number(report.verdict !== 'pass');
}
