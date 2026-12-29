// The loopback fence: test and sandbox code may talk to this machine and to nothing else. net.Socket.prototype.connect is where every
// TCP and TLS connection in Node starts (http, https, fetch, tls), so the target is judged there, before DNS: a refused host is never even
// looked up. dns.lookup and UDP sockets are fenced too. Unix sockets pass.
// Preload it for a child process: spawn(process.execPath, ['--import', LOOPBACK_FENCE_PRELOAD, 'app.ts']).
// It stops mistakes, not an attacker: native addons, child processes without the preload and dns.resolve* go round it. For hostile
// code use a network namespace (packages/host cap-box).
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

/** For `node --import`: the fence goes up before the app's first import. */
export const LOOPBACK_FENCE_PRELOAD = import.meta.resolve('./loopback-fence.preload.ts');

export class EgressBlockedError extends Error {
  override readonly name = 'EgressBlockedError';
  readonly code = 'EGRESS_BLOCKED';
  readonly host: string;
  readonly port: string;
  constructor(host: string, port: string) {
    super(`blocked a connection to ${host}${port === '' ? '' : `:${port}`}: only loopback is allowed here`);
    this.host = host;
    this.port = port;
  }
}
export interface LoopbackFenceOptions { readonly onBlocked?: (error: EgressBlockedError) => void }
export interface LoopbackFence { uninstall(): void }

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** 127.0.0.0/8, ::1, the same written as IPv6, and `localhost`. Anything else, 0.0.0.0 and `localhost.example.com` included, is not. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const family = net.isIP(bare);
  return family === 0 ? bare === 'localhost' : LOOPBACK.check(bare, family === 6 ? 'ipv6' : 'ipv4');
}

interface Target { readonly host: string; readonly port: string; readonly ownLookup: boolean }
const field = (o: unknown, key: string): unknown => (typeof o === 'object' && o !== null ? Reflect.get(o, key) : undefined);

/** Where a connect call goes, or null for a unix socket: connect(options), (port, host), (path), and the [options, callback] net.connect passes. */
function targetOf(args: readonly unknown[]): Target | null {
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) {
    if (typeof field(first, 'path') === 'string') return null;
    const host = field(first, 'host'), port = field(first, 'port');
    return {
      host: typeof host === 'string' && host !== '' ? host : 'localhost',
      port: typeof port === 'number' || typeof port === 'string' ? String(port) : '',
      ownLookup: typeof field(first, 'lookup') === 'function',
    };
  }
  if (typeof first === 'string' && !/^\s*\d+\s*$/.test(first)) return null;
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: String(first), ownLookup: false };
}

/** What the fence replaces methods on. */
type Fenced = net.Socket | dgram.Socket | typeof dns | typeof dns.promises;
type Restore = () => void;
type Fn = (this: unknown, ...args: unknown[]) => unknown;

/** Replaces one method, and puts it back only while it is still ours: something wrapped over it later keeps working. */
function wrap(owner: Fenced, name: string, make: (original: Fn) => Fn): Restore {
  const original: unknown = Reflect.get(owner, name);
  if (typeof original !== 'function') throw new TypeError(`cannot fence ${name}: this Node does not have it`);
  const fenced = make(function callOriginal(this: unknown, ...args) { return Reflect.apply(original, this, args); });
  Object.defineProperty(owner, name, { configurable: true, writable: true, enumerable: true, value: fenced });
  return () => {
    if (Reflect.get(owner, name) === fenced) Object.defineProperty(owner, name, { configurable: true, writable: true, enumerable: true, value: original });
  };
}

let active: LoopbackFence | null = null;

/** Fence this process. A second call returns the fence already up. */
export function installLoopbackFence(options: LoopbackFenceOptions = {}): LoopbackFence {
  if (active !== null) return active;
  const block = (host: string, port: string): EgressBlockedError => {
    const error = new EgressBlockedError(host, port);
    options.onBlocked?.(error);
    return error;
  };
  const mayLookUp = (host: unknown): boolean => typeof host !== 'string' || host === '' || net.isIP(host) !== 0 || isLoopbackHost(host);
  const udp = (original: Fn): Fn => function fencedUdp(...args) {
    // send(msg, [offset, length], port, address) and connect(port, address): the first argument is never the address, and none means loopback.
    const host = args.slice(1).findLast((a) => typeof a === 'string' && !/^\d+$/.test(a));
    if (typeof host === 'string' && !isLoopbackHost(host)) throw block(host, 'udp');
    return Reflect.apply(original, this, args);
  };

  const restores = [
    wrap(net.Socket.prototype, 'connect', (original) => function fencedConnect(...args) {
      const to = targetOf(args);
      // `localhost` through a caller's own lookup can be any address at all.
      const safe = to === null || (isLoopbackHost(to.host) && (net.isIP(to.host) !== 0 || !to.ownLookup));
      if (safe) return Reflect.apply(original, this, args);
      const error = block(to.host, to.port);
      // As a real refusal would arrive: on the socket, after the caller has had the chance to listen for it.
      if (this instanceof net.Socket) process.nextTick(() => { this.destroy(error); });
      return this;
    }),
    wrap(dns, 'lookup', (original) => function fencedLookup(...args) {
      if (mayLookUp(args[0])) return Reflect.apply(original, this, args);
      const error = block(String(args[0]), ''), done = args.at(-1);
      if (typeof done !== 'function') throw error;
      process.nextTick(() => { Reflect.apply(done, undefined, [error]); });
      return {};
    }),
    wrap(dns.promises, 'lookup', (original) => function fencedLookupPromise(...args) {
      return mayLookUp(args[0]) ? Reflect.apply(original, this, args) : Promise.reject(block(String(args[0]), ''));
    }),
    wrap(dgram.Socket.prototype, 'send', udp),
    wrap(dgram.Socket.prototype, 'connect', udp),
  ];
  // So that `import { lookup } from 'node:dns'` sees the fence as well.
  syncBuiltinESMExports();
  const fence: LoopbackFence = {
    uninstall() {
      if (active !== fence) return;
      for (const restore of restores) restore();
      syncBuiltinESMExports();
      active = null;
    },
  };
  active = fence;
  return fence;
}
