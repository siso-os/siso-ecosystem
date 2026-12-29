// pg-client: a PostgreSQL 16 client for production, with no dependency. (pg-wire.ts is the test tool: trust auth, one socket, no values.)
//   transport   TCP, or a unix socket directory; TLS is asked for with SSLRequest, always verified, and never falls back to plain text
//   login       SCRAM-SHA-256 only (RFC 5802, RFC 7677). Cleartext and MD5 are refused, and so is a server that skips the login when we
//               hold a password: the server's signature is the only proof that it is the right server
//   queries     Parse/Bind/Describe/Execute/Sync. A value travels beside the statement and is never written into it. Results are text
//   pool        at most `max` connections, first come first served, idle ones closed, and one that sat idle is asked before it is reused
// A query that runs out of time costs its connection, because what the server still sends for it can no longer be told from the next answer.
import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, isIP, type Socket } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { mapBounded } from '../contract/contract.api.ts';

const PROTOCOL_3 = 196_608;
const SSL_REQUEST = 80_877_103;
const MAX_PARAMS = 65_535;
/** SCRAM work factors outside this range are a server that is too weak to trust, or one trying to keep our CPU busy. */
const MIN_ITERATIONS = 4096, MAX_ITERATIONS = 1_000_000;
/** A login takes about five messages. */
const MAX_LOGIN_MESSAGES = 50;
/** The server is told to stop at the time limit; this is how much longer we wait for it to say that it did. */
const TIMEOUT_GRACE_MS = 5000;

export interface PgTls {
  /** PEM of the authority to trust instead of the system's. */
  readonly ca?: string;
  /** The name the certificate must carry, when it is not `host`. */
  readonly servername?: string;
}
export interface PgClientConfig {
  /** Where the server is: a host, or the directory of its unix socket. */
  readonly host?: string;
  readonly socketDir?: string;
  readonly port?: number;
  readonly user: string;
  readonly database: string;
  readonly password?: string;
  readonly tls?: boolean | PgTls;
  readonly applicationName?: string;
  readonly connectTimeoutMs?: number;
  /** The longest one statement may run. The server enforces it (`statement_timeout`) and the client stops waiting soon after. */
  readonly queryTimeoutMs?: number;
  /** The largest single message we accept from the server. */
  readonly maxMessageBytes?: number;
}
export type PgParam = string | number | bigint | boolean | Date | Uint8Array | null;
export type PgRow = Readonly<Record<string, string | null>>;
export interface PgQueryResult {
  readonly fields: readonly string[];
  readonly rows: readonly PgRow[];
  /** The server's own word for what it did, such as `INSERT 0 1`. */
  readonly command: string;
  readonly rowCount: number;
}
/** `I` outside a transaction, `T` inside one, `E` inside one that has failed. */
export type PgTxStatus = 'I' | 'T' | 'E';
export interface PgQueryable { query(text: string, params?: readonly PgParam[]): Promise<PgQueryResult> }
export interface PgTxClient extends PgQueryable { readonly txStatus: PgTxStatus }

export type PgClientErrorCode =
  | 'AUTH_REFUSED' | 'BAD_PARAM' | 'CONNECT_FAILED' | 'CONNECTION_LOST' | 'POOL_ENDED'
  | 'POOL_TIMEOUT' | 'PROTOCOL' | 'QUERY_TIMEOUT' | 'TLS_REFUSED' | 'TX_ABORTED';
/** Something went wrong on our side of the wire. What the server itself reports is a PgServerError. */
export class PgClientError extends Error {
  readonly code: PgClientErrorCode;
  constructor(code: PgClientErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? {} : { cause });
    this.name = 'PgClientError';
    this.code = code;
  }
}
/** An error the server reported. `code` is its SQLSTATE. `detail` can quote row values, so it stays out of the message. */
export class PgServerError extends Error {
  readonly code: string;
  readonly severity: string;
  readonly detail: string;
  readonly constraint: string;
  readonly table: string;
  readonly column: string;
  constructor(fields: ReadonlyMap<string, string>) {
    const at = (key: string): string => fields.get(key) ?? '';
    super(`${at('C') || 'XXXXX'}: ${at('M') || 'unknown error'}`);
    this.name = 'PgServerError';
    this.code = at('C') || 'XXXXX';
    this.severity = at('V') || at('S');
    this.detail = at('D');
    this.constraint = at('n');
    this.table = at('t');
    this.column = at('c');
  }
}

// ---- framing ----
interface Msg { readonly type: string; readonly body: Buffer }
const EMPTY = Buffer.alloc(0);
const int32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const int16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const cstr = (s: string): Buffer => {
  if (s.includes('\0')) throw new PgClientError('BAD_PARAM', 'text sent to PostgreSQL cannot hold a NUL character');
  return Buffer.from(`${s}\0`, 'utf8');
};
const frame = (type: string, body: Buffer): Buffer => Buffer.concat([Buffer.from(type, 'latin1'), int32(body.length + 4), body]);

/** Reads a message body, and refuses to read past its end. */
class Reader {
  readonly #body: Buffer;
  #at = 0;
  constructor(body: Buffer) { this.#body = body; }
  take(n: number): Buffer {
    if (n < 0 || this.#at + n > this.#body.length) throw new PgClientError('PROTOCOL', 'a message ended before its content did');
    this.#at += n;
    return this.#body.subarray(this.#at - n, this.#at);
  }
  int16(): number { return this.take(2).readUInt16BE(); }
  int32(): number { return this.take(4).readInt32BE(); }
  text(): string {
    const end = this.#body.indexOf(0, this.#at);
    if (end < 0) throw new PgClientError('PROTOCOL', 'a text field has no end');
    const out = this.take(end - this.#at).toString('utf8');
    this.#at++;
    return out;
  }
  rest(): Buffer { return this.take(this.#body.length - this.#at); }
}
function serverError(body: Buffer): PgServerError {
  const r = new Reader(body), fields = new Map<string, string>();
  for (let key = r.take(1); key[0] !== 0; key = r.take(1)) fields.set(key.toString('latin1'), r.text());
  return new PgServerError(fields);
}
function fieldNames(body: Buffer): string[] {
  const r = new Reader(body);
  return Array.from({ length: r.int16() }, () => { const name = r.text(); r.take(18); return name; });
}
function rowOf(body: Buffer, fields: readonly string[]): PgRow {
  const r = new Reader(body), n = r.int16();
  if (n !== fields.length) throw new PgClientError('PROTOCOL', `a row has ${n} values for ${fields.length} columns`);
  return Object.fromEntries(fields.map((name) => { const len = r.int32(); return [name, len === -1 ? null : r.take(len).toString('utf8')]; }));
}
/** Bytes go as bytes (bytea); everything else goes as the text PostgreSQL would read. */
function encodeParam(value: PgParam, index: number): { readonly binary: boolean; readonly bytes: Buffer | null } {
  if (value === null) return { binary: false, bytes: null };
  if (value instanceof Uint8Array) return { binary: true, bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength) };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new PgClientError('BAD_PARAM', `$${index + 1} is not a real date`);
    return { binary: false, bytes: Buffer.from(value.toISOString()) };
  }
  if (!['string', 'number', 'bigint', 'boolean'].includes(typeof value)) {
    throw new PgClientError('BAD_PARAM', `$${index + 1} is ${typeof value}: send text, a number, a boolean, a Date, bytes or null`);
  }
  const text = String(value);
  if (text.includes('\0')) throw new PgClientError('BAD_PARAM', `$${index + 1} holds a NUL character, which PostgreSQL text cannot`);
  return { binary: false, bytes: Buffer.from(text, 'utf8') };
}
function queryMessages(text: string, params: readonly PgParam[]): Buffer {
  if (params.length > MAX_PARAMS) throw new PgClientError('BAD_PARAM', `${params.length} values in one statement; the protocol allows ${MAX_PARAMS}`);
  const values = params.map((v, i) => encodeParam(v, i));
  const bind = Buffer.concat([
    cstr(''), cstr(''), int16(values.length), ...values.map((v) => int16(v.binary ? 1 : 0)),
    int16(values.length), ...values.flatMap((v) => (v.bytes ? [int32(v.bytes.length), v.bytes] : [int32(-1)])), int16(0),
  ]);
  return Buffer.concat([
    frame('P', Buffer.concat([cstr(''), cstr(text), int16(0)])), frame('B', bind), frame('D', Buffer.concat([Buffer.from('P'), cstr('')])),
    frame('E', Buffer.concat([cstr(''), int32(0)])), frame('S', EMPTY),
  ]);
}

// ---- SCRAM-SHA-256 ----
const derive = promisify(pbkdf2);
const hmac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();
/** The part of SASLprep that changes a password people really type: odd spaces, invisible characters and composed forms. */
const prepared = (password: string): string => password
  .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu, ' ')
  .replace(/\u00ad|\u034f|\u1806|[\u180b-\u180d]|[\u200b-\u200d]|\u2060|[\ufe00-\ufe0f]|\ufeff/gu, '')
  .normalize('NFKC');
const attributes = (message: string): ReadonlyMap<string, string> => new Map(message.split(',').map((part) => [part.slice(0, 1), part.slice(2)]));

export interface ScramExchange {
  readonly first: string;
  /** Answers the server's challenge with our proof. */
  respond(serverFirst: string): Promise<string>;
  /** Throws unless the server proved that it knows the password as well. */
  verify(serverFinal: string): void;
}
export function scramSha256(password: string, nonce: string = randomBytes(18).toString('base64')): ScramExchange {
  const refuse = (why: string): PgClientError => new PgClientError('AUTH_REFUSED', why);
  // PostgreSQL takes the user from the startup message and ignores `n=`.
  const bare = `n=,r=${nonce}`;
  let expected: Buffer | null = null;
  return {
    first: `n,,${bare}`,
    async respond(serverFirst) {
      const got = attributes(serverFirst);
      const theirs = got.get('r') ?? '', salt = Buffer.from(got.get('s') ?? '', 'base64'), rounds = Number(got.get('i'));
      if (!theirs.startsWith(nonce) || theirs.length === nonce.length) throw refuse('the server did not answer our nonce with its own');
      if (!Number.isInteger(rounds) || rounds < MIN_ITERATIONS || rounds > MAX_ITERATIONS) {
        throw refuse(`the server asked for ${got.get('i') ?? 'no'} SCRAM rounds`);
      }
      if (salt.length === 0) throw refuse('the server sent no salt');
      const salted = await derive(prepared(password), salt, rounds, 32, 'sha256');
      const clientKey = hmac(salted, 'Client Key');
      const final = `c=biws,r=${theirs}`, signed = `${bare},${serverFirst},${final}`;
      const signature = hmac(createHash('sha256').update(clientKey).digest(), signed);
      expected = hmac(hmac(salted, 'Server Key'), signed);
      return `${final},p=${Buffer.from(clientKey.map((byte, i) => byte ^ (signature[i] ?? 0))).toString('base64')}`;
    },
    verify(serverFinal) {
      const proof = Buffer.from(attributes(serverFinal).get('v') ?? '', 'base64');
      if (!expected || proof.length !== expected.length || !timingSafeEqual(proof, expected)) {
        throw refuse('the server could not prove that it knows the password');
      }
    },
  };
}

// ---- one connection ----
const connectFailed = (e: unknown): PgClientError =>
  e instanceof PgClientError ? e : new PgClientError('CONNECT_FAILED', e instanceof Error ? e.message : 'the socket failed', e);

async function openSocket(cfg: PgClientConfig, signal: AbortSignal): Promise<Socket> {
  const { host = '127.0.0.1', port = 5432 } = cfg;
  const socket = cfg.socketDir === undefined ? createConnection({ host, port }) : createConnection(join(cfg.socketDir, `.s.PGSQL.${port}`));
  const until = <T>(target: Socket, event: string): Promise<T> => new Promise<T>((resolve, reject) => {
    const stop = (): void => { target.destroy(); reject(new PgClientError('CONNECT_FAILED', 'no connection within the time limit')); };
    if (signal.aborted) { stop(); return; }
    const settle = (): void => { signal.removeEventListener('abort', stop); target.off('error', onError).off('close', onClose).off(event, onEvent); };
    const onError = (e: Error): void => { settle(); target.destroy(); reject(e); };
    const onClose = (): void => { settle(); reject(new PgClientError('CONNECT_FAILED', 'the server closed the connection')); };
    const onEvent = (value: T): void => { settle(); resolve(value); };
    signal.addEventListener('abort', stop, { once: true });
    target.once('error', onError).once('close', onClose).once(event, onEvent);
  });
  await until(socket, 'connect');
  socket.setNoDelay(true);
  if (!cfg.tls) return socket;
  if (cfg.socketDir !== undefined) { socket.destroy(); throw new PgClientError('TLS_REFUSED', 'PostgreSQL does not speak TLS on a unix socket'); }
  const answer = until<Buffer>(socket, 'data');
  socket.write(Buffer.concat([int32(8), int32(SSL_REQUEST)]));
  const said = await answer;
  // Anything after the one byte was sent before encryption began, so somebody in the middle may have written it (CVE-2021-23222).
  if (said.length !== 1 || said[0] !== 0x53) {
    socket.destroy();
    throw new PgClientError('TLS_REFUSED', said[0] === 0x53 ? 'plain text arrived ahead of the TLS handshake' : 'the server does not offer TLS');
  }
  const { ca, servername = host } = cfg.tls === true ? {} : cfg.tls;
  const secure = tlsConnect({
    socket, host: servername, minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }), ...(isIP(servername) ? {} : { servername }),
  });
  try {
    await until(secure, 'secureConnect');
  } catch (e) {
    socket.destroy();
    throw signal.aborted ? e : new PgClientError('TLS_REFUSED', e instanceof Error ? e.message : 'the handshake failed', e);
  }
  return secure;
}

export class PgConnection implements PgTxClient {
  readonly #socket: Socket;
  readonly #cfg: PgClientConfig;
  readonly #queue: Msg[] = [];
  readonly #closed: Promise<void>;
  #chunks: Buffer[] = [];
  #held = 0;
  /** Bytes we need before the next message is whole. Joining chunks only then keeps a large message from being copied once per chunk. */
  #need = 5;
  #waiter: { readonly resolve: (m: Msg) => void; readonly reject: (e: Error) => void } | null = null;
  #dead: Error | null = null;
  #busy = false;
  #turn: Promise<void> = Promise.resolve();
  #tx: PgTxStatus = 'I';
  #onClosed: (() => void) | null = null;

  private constructor(socket: Socket, cfg: PgClientConfig) {
    this.#socket = socket;
    this.#cfg = cfg;
    this.#closed = new Promise<void>((resolve) => { socket.once('close', () => { this.#onClosed?.(); resolve(); }); });
    socket.on('data', (chunk: Buffer) => { this.#receive(chunk); });
    socket.on('error', (e) => { this.#fail(new PgClientError('CONNECTION_LOST', e.message, e)); });
    socket.on('close', () => { this.#fail(new PgClientError('CONNECTION_LOST', 'the connection closed')); });
  }

  static async connect(cfg: PgClientConfig): Promise<PgConnection> {
    if (cfg.queryTimeoutMs !== undefined && !(cfg.queryTimeoutMs >= 1)) throw new PgClientError('BAD_PARAM', 'queryTimeoutMs must be at least 1');
    const signal = AbortSignal.timeout(cfg.connectTimeoutMs ?? 10_000);
    let socket: Socket;
    try { socket = await openSocket(cfg, signal); } catch (e) { throw connectFailed(e); }
    const conn = new PgConnection(socket, cfg);
    const stop = (): void => { conn.#fail(new PgClientError('CONNECT_FAILED', 'no login within the time limit')); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) stop();
      await conn.#login();
    } catch (e) {
      conn.destroy();
      throw e;
    } finally {
      signal.removeEventListener('abort', stop);
    }
    return conn;
  }

  get txStatus(): PgTxStatus { return this.#tx; }
  get alive(): boolean { return this.#dead === null; }
  /** Calls `fn` when the socket goes, which for a connection that is already gone is now. */
  whenClosed(fn: () => void): void { if (this.#socket.closed) fn(); else this.#onClosed = fn; }
  /** Settles when the socket is gone, whoever closed it. */
  get closed(): Promise<void> { return this.#closed; }

  #receive(chunk: Buffer): void {
    if (this.#dead) return;
    this.#chunks.push(chunk);
    this.#held += chunk.length;
    if (this.#held < this.#need) return;
    try { this.#chunks = [this.#split(Buffer.concat(this.#chunks))]; } catch (e) {
      this.#fail(e instanceof Error ? e : new PgClientError('PROTOCOL', 'unreadable bytes', e));
    }
  }
  /** Delivers every whole message and returns what is left over. */
  #split(bytes: Buffer): Buffer {
    const max = this.#cfg.maxMessageBytes ?? 64 * 1024 * 1024;
    let left = bytes;
    this.#need = 5;
    while (left.length >= 5) {
      const size = left.readInt32BE(1);
      if (size < 4 || size > max) throw new PgClientError('PROTOCOL', `the server announced a message of ${size} bytes`);
      if (left.length < size + 1) { this.#need = size + 1; break; }
      this.#deliver({ type: String.fromCharCode(left.readUInt8(0)), body: left.subarray(5, size + 1) });
      left = left.subarray(size + 1);
    }
    this.#held = left.length;
    return left;
  }
  #deliver(msg: Msg): void {
    // Notices, settings and notifications can arrive at any moment and answer no question.
    if (msg.type === 'N' || msg.type === 'S' || msg.type === 'A') return;
    if (!this.#busy) {
      // Nobody asked: this is the server saying goodbye, such as 57P01 when it restarts.
      this.#fail(msg.type === 'E' ? serverError(msg.body) : new PgClientError('PROTOCOL', `the server sent '${msg.type}' unasked`));
      return;
    }
    // The answer ends here, and whatever follows it in the same packet was not asked for.
    if (msg.type === 'Z') this.#busy = false;
    const waiter = this.#waiter;
    this.#waiter = null;
    if (waiter) waiter.resolve(msg); else this.#queue.push(msg);
  }
  #fail(e: Error): void {
    this.#dead ??= e;
    this.#socket.destroy();
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.reject(this.#dead);
  }
  #read(): Promise<Msg> {
    const next = this.#queue.shift();
    if (next) return Promise.resolve(next);
    if (this.#dead) return Promise.reject(this.#dead);
    return new Promise<Msg>((resolve, reject) => { this.#waiter = { resolve, reject }; });
  }
  #ready(body: Buffer): void {
    const status = body.toString('latin1');
    if (status !== 'I' && status !== 'T' && status !== 'E') throw new PgClientError('PROTOCOL', 'an unknown transaction status');
    this.#tx = status;
  }

  async #login(): Promise<void> {
    const { user, database, password, applicationName = 'bedrock', queryTimeoutMs = 30_000 } = this.#cfg;
    const settings = {
      user, database, application_name: applicationName, client_encoding: 'UTF8', DateStyle: 'ISO', statement_timeout: String(queryTimeoutMs),
    };
    const body = Buffer.concat([int32(PROTOCOL_3), ...Object.entries(settings).flatMap(([k, v]) => [cstr(k), cstr(v)]), Buffer.from([0])]);
    this.#busy = true;
    this.#socket.write(Buffer.concat([int32(body.length + 4), body]));
    const scram = password === undefined ? null : scramSha256(password);
    let step: 'start' | 'first' | 'final' | 'verified' = 'start', accepted = false;
    for (let messages = 0; messages < MAX_LOGIN_MESSAGES; messages++) {
      const msg = await this.#read();
      if (msg.type === 'E') throw serverError(msg.body);
      if (msg.type === 'K' && accepted) continue;
      if (msg.type === 'Z' && accepted) { this.#ready(msg.body); return; }
      if (msg.type !== 'R' || accepted) throw new PgClientError('PROTOCOL', `the server sent '${msg.type}' during login`);
      const r = new Reader(msg.body), kind = r.int32();
      if (kind === 0) {
        if (scram && step !== 'verified') throw new PgClientError('AUTH_REFUSED', 'the server let us in without proving that it knows the password');
        accepted = true;
      } else if (kind === 10 && step === 'start') {
        if (!scram) throw new PgClientError('AUTH_REFUSED', 'the server asks for a password and none is configured');
        const offered = r.rest().toString('utf8').split('\0');
        if (!offered.includes('SCRAM-SHA-256')) throw new PgClientError('AUTH_REFUSED', 'the server does not offer SCRAM-SHA-256');
        const first = Buffer.from(scram.first);
        this.#socket.write(frame('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(first.length), first])));
        step = 'first';
      } else if (kind === 11 && scram && step === 'first') {
        this.#socket.write(frame('p', Buffer.from(await scram.respond(r.rest().toString('utf8')))));
        step = 'final';
      } else if (kind === 12 && scram && step === 'final') {
        scram.verify(r.rest().toString('utf8'));
        step = 'verified';
      } else {
        const what = kind === 3 ? 'a cleartext password' : kind === 5 ? 'an MD5 password' : `login method ${kind}`;
        throw new PgClientError('AUTH_REFUSED', `the server asked for ${what}; only SCRAM-SHA-256 is accepted`);
      }
    }
    throw new PgClientError('PROTOCOL', 'the login never ended');
  }

  /** Runs one statement. Calls made at the same time wait for each other. */
  async query(text: string, params: readonly PgParam[] = [], o: { readonly timeoutMs?: number } = {}): Promise<PgQueryResult> {
    const before = this.#turn;
    let done = (): void => { throw new PgClientError('PROTOCOL', 'a turn ended before it began'); };
    this.#turn = new Promise<void>((resolve) => { done = resolve; });
    await before;
    try { return await this.#run(text, params, o.timeoutMs); } finally { done(); }
  }
  async #run(text: string, params: readonly PgParam[], timeoutMs?: number): Promise<PgQueryResult> {
    if (this.#dead) throw this.#dead;
    const messages = queryMessages(text, params);
    const limit = timeoutMs ?? (this.#cfg.queryTimeoutMs ?? 30_000) + TIMEOUT_GRACE_MS;
    const timer = setTimeout(() => { this.#fail(new PgClientError('QUERY_TIMEOUT', `no answer within ${limit} ms`)); }, limit);
    this.#busy = true;
    try {
      this.#socket.write(messages);
      return await this.#collect();
    } finally {
      clearTimeout(timer);
      this.#busy = false;
    }
  }
  /** Reads to the end of the answer, so an error leaves the connection ready for the next statement. */
  async #collect(): Promise<PgQueryResult> {
    let fields: readonly string[] = [], command = '', failure: PgServerError | null = null;
    const rows: PgRow[] = [];
    try {
      let msg = await this.#read();
      for (; msg.type !== 'Z'; msg = await this.#read()) {
        const { type, body } = msg;
        if (type === 'E') failure ??= serverError(body);
        else if (type === 'T') fields = fieldNames(body);
        else if (type === 'D') rows.push(rowOf(body, fields));
        else if (type === 'C') command = new Reader(body).text();
        else if (!'12nIs'.includes(type)) throw new PgClientError('PROTOCOL', `'${type}' is not an answer to a query (COPY is not supported)`);
      }
      this.#ready(msg.body);
    } catch (e) {
      const cause = e instanceof Error ? e : new PgClientError('PROTOCOL', 'the answer could not be read', e);
      this.#fail(cause);
      // The server's own reason, such as "terminating connection", says more than the closed socket after it.
      throw failure ?? cause;
    }
    if (failure) throw failure;
    return { fields, rows, command, rowCount: Number(/\d+$/.exec(command)?.[0] ?? 0) };
  }

  destroy(): void { this.#fail(new PgClientError('CONNECTION_LOST', 'the connection was closed here')); }
  async close(): Promise<void> {
    await this.#turn;
    if (!this.#dead) this.#socket.end(frame('X', EMPTY));
    await this.#closed;
  }
}

/** Runs `fn` in a transaction, or in a savepoint when the client is already in one. One client runs one transaction at a time. */
export async function inTransaction<C extends PgTxClient, T>(client: C, fn: (client: C) => Promise<T>): Promise<T> {
  const nested = client.txStatus !== 'I';
  await client.query(nested ? 'SAVEPOINT siso_tx' : 'BEGIN');
  let out: T;
  try {
    out = await fn(client);
    const end = await client.query(nested ? 'RELEASE SAVEPOINT siso_tx' : 'COMMIT');
    // Told to commit a transaction in which a statement failed, PostgreSQL rolls back and reports no error.
    if (!nested && end.command !== 'COMMIT') throw new PgClientError('TX_ABORTED', 'a statement failed earlier, so nothing was committed');
  } catch (e) {
    if (client.txStatus !== 'I') {
      const undo = nested ? ['ROLLBACK TO SAVEPOINT siso_tx', 'RELEASE SAVEPOINT siso_tx'] : ['ROLLBACK'];
      // The first error is the one to report. A lost connection also fails the rollback, and the server then rolls back by itself.
      try { for (const sql of undo) await client.query(sql); } catch (undoError) { if (e instanceof Error) e.cause ??= undoError; }
    }
    throw e;
  }
  return out;
}

// ---- pool ----
export interface PgPoolOptions {
  readonly max?: number;
  /** An unused connection is closed after this long. */
  readonly idleTimeoutMs?: number;
  /** How long a caller waits for a free connection before it is told there is none. */
  readonly acquireTimeoutMs?: number;
  /** A connection that sat unused for this long must answer a question before it is handed out. */
  readonly checkAfterMs?: number;
  readonly checkTimeoutMs?: number;
}
export interface PgPoolStats { readonly open: number; readonly idle: number; readonly waiting: number }
interface Idle { readonly conn: PgConnection; readonly since: number; readonly timer: NodeJS.Timeout }

export class PgPool implements PgQueryable {
  readonly #cfg: PgClientConfig;
  readonly #o: Required<PgPoolOptions>;
  readonly #idle: Idle[] = [];
  readonly #open = new Set<PgConnection>();
  readonly #waiting: (() => void)[] = [];
  #free: number;
  #ended: Promise<void> | null = null;

  constructor(cfg: PgClientConfig, o: PgPoolOptions = {}) {
    this.#cfg = cfg;
    this.#o = { max: 10, idleTimeoutMs: 30_000, acquireTimeoutMs: 10_000, checkAfterMs: 5000, checkTimeoutMs: 2000, ...o };
    if (!Number.isInteger(this.#o.max) || this.#o.max < 1) throw new PgClientError('BAD_PARAM', 'a pool needs room for at least one connection');
    this.#free = this.#o.max;
  }
  get stats(): PgPoolStats { return { open: this.#open.size, idle: this.#idle.length, waiting: this.#waiting.length }; }

  /** A place among the `max`. Whoever holds one may take an idle connection or open a new one. */
  #place(): Promise<void> {
    if (this.#ended) return Promise.reject(new PgClientError('POOL_ENDED', 'the pool was closed'));
    if (this.#free > 0) { this.#free--; return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => {
      const go = (): void => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(go), 1);
        reject(new PgClientError('POOL_TIMEOUT', `all ${this.#o.max} connections stayed busy for ${this.#o.acquireTimeoutMs} ms`));
      }, this.#o.acquireTimeoutMs);
      this.#waiting.push(go);
    });
  }
  #leave(): void {
    const next = this.#waiting.shift();
    if (next) next(); else this.#free++;
  }
  async #take(): Promise<PgConnection> {
    for (let idle = this.#idle.pop(); idle; idle = this.#idle.pop()) {
      clearTimeout(idle.timer);
      const { conn, since } = idle;
      if (conn.alive && performance.now() - since < this.#o.checkAfterMs) return conn;
      try {
        await conn.query('SELECT 1', [], { timeoutMs: this.#o.checkTimeoutMs });
        return conn;
      } catch { conn.destroy(); }
    }
    const conn = await PgConnection.connect(this.#cfg);
    this.#open.add(conn);
    conn.whenClosed(() => { this.#open.delete(conn); this.#forget(conn); });
    return conn;
  }
  #forget(conn: PgConnection): void {
    const at = this.#idle.findIndex((x) => x.conn === conn);
    if (at >= 0) for (const gone of this.#idle.splice(at, 1)) clearTimeout(gone.timer);
  }
  #giveBack(conn: PgConnection): void {
    // A transaction left open belongs to the caller that left it. The next one must not land inside it.
    if (this.#ended || !conn.alive || conn.txStatus !== 'I') { conn.destroy(); return; }
    const timer = setTimeout(() => { this.#forget(conn); void conn.close(); }, this.#o.idleTimeoutMs);
    timer.unref();
    this.#idle.push({ conn, since: performance.now(), timer });
  }

  /** Lends one connection to `fn` and takes it back when `fn` ends, however it ends. */
  async withClient<T>(fn: (client: PgConnection) => Promise<T>): Promise<T> {
    await this.#place();
    try {
      const conn = await this.#take();
      try { return await fn(conn); } finally { this.#giveBack(conn); }
    } finally {
      this.#leave();
    }
  }
  query(text: string, params: readonly PgParam[] = []): Promise<PgQueryResult> { return this.withClient((c) => c.query(text, params)); }
  transaction<T>(fn: (client: PgConnection) => Promise<T>): Promise<T> { return this.withClient((c) => inTransaction(c, fn)); }
  /** Lets no one else in, waits for the work that already has a place or is waiting for one, and closes every connection. */
  end(): Promise<void> {
    this.#ended ??= (async () => {
      while (this.#free < this.#o.max) { await new Promise<void>((resolve) => { this.#waiting.push(resolve); }); this.#leave(); }
      await mapBounded(this.#idle.splice(0), this.#o.max, ({ conn, timer }) => { clearTimeout(timer); return conn.close(); });
    })();
    return this.#ended;
  }
}
