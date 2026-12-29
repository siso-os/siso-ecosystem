// The loopback fence on real sockets: this machine answers, everything else is refused before DNS, over TCP, fetch, TLS and UDP.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import { lookup } from 'node:dns';
import { lookup as lookupAsync } from 'node:dns/promises';
import { once } from 'node:events';
import net from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import tls from 'node:tls';
import { isRecord } from '../contract/contract.api.ts';
import { makeTmp } from '../../test-support/support.ts';
import { EgressBlockedError, installLoopbackFence, isLoopbackHost, LOOPBACK_FENCE_PRELOAD } from './loopback-fence.ts';

// 198.51.100.0/24 is reserved for documentation: were the fence down, nobody would answer.
const OUTSIDE = '198.51.100.1';

function fenced(t: TestContext): string[] {
  const blocked: string[] = [];
  const fence = installLoopbackFence({ onBlocked: (e) => { blocked.push(`${e.host}:${e.port}`); } });
  t.after(() => { fence.uninstall(); });
  return blocked;
}
const refusal = async (socket: net.Socket): Promise<unknown> => {
  const [error]: unknown[] = await once(socket, 'error');
  return error;
};
async function listening(t: TestContext, where: string | number): Promise<net.Server> {
  const server = net.createServer((s) => { s.end('hi'); });
  t.after(() => { server.close(); });
  if (typeof where === 'string') server.listen(where); else server.listen(where, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

test('which hosts are loopback', () => {
  for (const host of ['127.0.0.1', '127.9.9.9', '::1', '[::1]', '::ffff:127.0.0.1', 'localhost', 'LOCALHOST']) assert.equal(isLoopbackHost(host), true, host);
  for (const host of [OUTSIDE, '0.0.0.0', '::', '::ffff:198.51.100.1', 'localhost.example.test', '127.0.0.1.example.test', '127.1', '']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

test('loopback TCP and unix sockets still connect', async (t) => {
  const blocked = fenced(t);
  const address = (await listening(t, 0)).address();
  assert.ok(typeof address === 'object' && address !== null);
  const path = join(makeTmp(t), 's');
  await listening(t, path);
  for (const socket of [
    net.connect(address.port, '127.0.0.1'), net.connect({ port: address.port, host: 'localhost', family: 4 }),
    new net.Socket().connect(address.port, '127.0.0.1'),
    net.connect(path), net.connect({ path }),
  ]) {
    const [data]: unknown[] = await once(socket, 'data');
    assert.equal(String(data), 'hi');
    socket.destroy();
  }
  assert.deepEqual(blocked, []);
});

test('every other TCP target is refused, whatever way it is asked for', async (t) => {
  const blocked = fenced(t);
  for (const open of [
    () => net.connect(443, OUTSIDE), () => net.connect({ port: 443, host: OUTSIDE }), () => new net.Socket().connect(443, OUTSIDE),
    () => tls.connect({ port: 443, host: OUTSIDE }), () => net.connect(443, 'api.example.test'),
    () => net.connect({ port: 443, host: 'localhost', lookup: (_h, _o, done) => { done(null, OUTSIDE, 4); } }),
  ]) assert.ok(await refusal(open()) instanceof EgressBlockedError, String(open));
  assert.deepEqual(blocked, [...Array.from({ length: 4 }, () => `${OUTSIDE}:443`), 'api.example.test:443', 'localhost:443']);
  await assert.rejects(fetch(`http://${OUTSIDE}/`), (e: unknown) => isRecord(e) && e['cause'] instanceof EgressBlockedError);
});

test('DNS and UDP are fenced, including names imported before the fence went up', async (t) => {
  fenced(t);
  const error = await new Promise((done) => { lookup('api.example.test', done); });
  assert.ok(error instanceof EgressBlockedError);
  await assert.rejects(lookupAsync('api.example.test'), EgressBlockedError);
  assert.equal((await lookupAsync('127.0.0.1')).address, '127.0.0.1');
  const socket = dgram.createSocket('udp4');
  t.after(() => { socket.close(); });
  assert.throws(() => { socket.send('x', 53, OUTSIDE); }, EgressBlockedError);
  assert.throws(() => { socket.connect(53, OUTSIDE); }, EgressBlockedError);
  await new Promise<void>((done, fail) => { socket.send('api.example.test', 9, '127.0.0.1', (e) => { if (e === null) done(); else fail(e); }); });
});

test('uninstall puts everything back, and a second install shares the first', () => {
  const current = (): unknown => Reflect.get(net.Socket.prototype, 'connect');
  const before = current();
  const fence = installLoopbackFence();
  assert.equal(installLoopbackFence(), fence);
  assert.notEqual(current(), before);
  fence.uninstall();
  assert.equal(current(), before);
});

test('preloaded, it is up before the app runs', () => {
  const app = `fetch('http://${OUTSIDE}/').catch((e) => { console.log(e.cause.code); })`;
  const ran = spawnSync(process.execPath, ['--import', LOOPBACK_FENCE_PRELOAD, '--input-type=module', '-e', app], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(ran.stdout.trim(), 'EGRESS_BLOCKED');
  assert.match(ran.stderr, /^loopback-fence: blocked a connection to 198\.51\.100\.1:80/m);
});
