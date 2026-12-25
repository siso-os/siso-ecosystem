// Reference OSS Adapter #2: `whatsapp-inbox` over an unmodified loopback WhatsApp companion-link service, twin -> live.
// Physics distilled from a battle-run MIT companion-link gateway (Go, multi-device protocol, 127.0.0.1-only HTTP API, v0.4 -> v0.7):
//   - the bytes decide the media type (PNG/JPEG signatures), never a name or header; 5 MiB and 20 megapixel caps;
//   - text 1..4000 chars, caption <= 1024 chars, text XOR image; sends go only to chats that already exist;
//   - human pace: >= 4 s between sends, <= 30 an hour, <= 150 a day; a 429 carries retryAfterMs; 503 = link down, not sent;
//   - v0.7 takes {key} (<= 80 chars, remembered 24 h per chat, only for sends that landed), answers the same words within
//     60 s with 409 duplicateOf, and queues a proactive send in quiet hours as 202 {qid, notBefore};
//   - this adapter owns idempotency too: one key -> one resolution; a key reused with another payload is refused; a definite
//     refusal (4xx, 503) releases the key; an ambiguous outcome (timeout, 502) releases it only when the gateway dedupes keys
//     (v0.7+) and poisons it otherwise (v0.4 had no key), so a retry can never double-send to a real person;
//   - inbound media is read under a byte cap (declared and streamed), hashed with SHA-256 and announced once.
import { createHash } from 'node:crypto';
import { parseJson } from '../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type WhatsAppCapability = 'whatsapp.read' | 'whatsapp.send' | 'whatsapp.media';
export type LinkState =
  | 'starting' | 'needs_qr' | 'pairing' | 'connecting' | 'connected' | 'disconnected' | 'logged_out' | 'banned' | 'outdated' | 'unknown';
export type MessageKind = 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'other';
export type WhatsAppErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'TOO_LARGE' | 'UNSUPPORTED_MEDIA' | 'RATE_LIMITED' | 'LINK_DOWN' | 'DUPLICATE_CONTENT'
  | 'IDEMPOTENCY_CONFLICT' | 'OUTCOME_UNKNOWN' | 'INTEGRITY' | 'UPSTREAM' | 'MISCONFIGURED';
export type SendKind = 'reply' | 'proactive';

export const WHATSAPP_LIMITS = {
  textMaxChars: 4000,
  captionMaxChars: 1024,
  imageMaxBytes: 5 * 1024 * 1024,
  imageMaxPixels: 20_000_000,
  mediaMaxBytes: 16 * 1024 * 1024,
  sendMinGapMs: 4_000,
  sendPerHour: 30,
  sendPerDay: 150,
  keyMaxChars: 80,
  duplicateWindowMs: 60_000,
  proactivePerChatPerDay: 4,
  idempotencyKeysKept: 4_096,
} as const;

export class WhatsAppAdapterError extends Error {
  readonly code: WhatsAppErrorCode;
  readonly retryAfterMs: number | null;
  constructor(code: WhatsAppErrorCode, message: string, retryAfterMs: number | null = null) {
    super(`${code}: ${message}`);
    this.name = 'WhatsAppAdapterError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface WhatsAppHealth { readonly state: LinkState; readonly connected: boolean }
export interface WhatsAppChat {
  readonly id: string; readonly name: string; readonly isGroup: boolean; readonly lastTs: number; readonly unread: number;
}
export interface WhatsAppMessage {
  readonly id: string; readonly chatId: string; readonly fromMe: boolean; readonly ts: number;
  readonly kind: MessageKind; readonly text: string; readonly mime: string | null; readonly hasMedia: boolean;
}
export interface SentReceipt {
  readonly status: 'sent' | 'queued'; readonly messageId: string | null; readonly queueId: string | null; readonly notBeforeMs: number | null;
  readonly chatId: string; readonly kind: 'text' | 'image'; readonly idempotencyKey: string; readonly sha256: string | null;
}
export interface SendOptions { readonly kind?: SendKind }
export interface MediaReceipt {
  readonly chatId: string; readonly messageId: string; readonly mime: string;
  readonly byteLength: number; readonly sha256: string; readonly bytes: Uint8Array;
}
export type OutboxPayload = Readonly<Record<string, string | number | boolean>>;
export interface OutboxEvent {
  readonly topic: 'whatsapp.message.sent' | 'whatsapp.media.received';
  readonly idempotencyKey: string;
  readonly payload: OutboxPayload;
}
export interface ActorContext { readonly seatId: string; readonly capabilities: readonly string[] }

export interface WhatsAppInboxConfig {
  readonly mode: AdapterMode;
  /** Live only: the loopback gateway, e.g. http://127.0.0.1:5480. The token is read from the named env var, never passed. */
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly mediaMaxBytes?: number;
  /** Live: the gateway remembers keys (v0.7+, default true). Set false for a pre-0.7 gateway: ambiguous sends then poison the key. */
  readonly upstreamKeyDedupe?: boolean;
  /** Twin only: injected clock (ms) so pace limits are deterministic in tests. */
  readonly now?: () => number;
  readonly onOutboxEvent?: (ev: OutboxEvent) => void;
}

export interface WhatsAppInboxPort {
  health(actor: ActorContext): Promise<WhatsAppHealth>;
  listChats(actor: ActorContext): Promise<readonly WhatsAppChat[]>;
  listMessages(actor: ActorContext, chatId: string, limit?: number): Promise<readonly WhatsAppMessage[]>;
  sendText(actor: ActorContext, chatId: string, text: string, idempotencyKey: string, opts?: SendOptions): Promise<SentReceipt>;
  sendImage(
    actor: ActorContext, chatId: string, image: Uint8Array, caption: string, idempotencyKey: string, opts?: SendOptions,
  ): Promise<SentReceipt>;
  fetchMedia(actor: ActorContext, chatId: string, messageId: string, expectedSha256?: string): Promise<MediaReceipt>;
}

// ---- pure guards (shared by twin and live, so both refuse identically before any wire call) ----

function requireCap(actor: ActorContext, cap: WhatsAppCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new WhatsAppAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const startsWith = (b: Uint8Array, sig: readonly number[]): boolean => sig.every((v, i) => b[i] === v);
const u16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u32 = (b: Uint8Array, at: number): number => u16(b, at) * 65_536 + u16(b, at + 2);

/** Width x height from the image's own header: PNG IHDR, or the first JPEG SOF0..SOF15 frame (not DHT/JPG/DAC). */
function imageSize(b: Uint8Array, mime: 'image/png' | 'image/jpeg'): { readonly width: number; readonly height: number } | null {
  if (mime === 'image/png') return b.length >= 24 ? { width: u32(b, 16), height: u32(b, 20) } : null;
  let at = 2;
  let segments = 0;
  while (segments < 4_096 && at + 9 < b.length && b[at] === 0xff) {
    segments += 1;
    const marker = b[at + 1] ?? 0;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { width: u16(b, at + 7), height: u16(b, at + 5) };
    at += 2 + u16(b, at + 2);
  }
  return null;
}

export interface CheckedImage { readonly mime: 'image/png' | 'image/jpeg'; readonly width: number; readonly height: number; readonly sha256: string }

/** The bytes decide: a PNG or JPEG signature, a readable header, and both byte and pixel caps. */
export function checkOutgoingImage(b: Uint8Array): CheckedImage {
  if (b.byteLength > WHATSAPP_LIMITS.imageMaxBytes) {
    throw new WhatsAppAdapterError('TOO_LARGE', `image is ${b.byteLength} bytes (max ${WHATSAPP_LIMITS.imageMaxBytes}).`);
  }
  const mime = startsWith(b, PNG_SIG) ? 'image/png' : startsWith(b, [0xff, 0xd8, 0xff]) ? 'image/jpeg' : null;
  if (mime === null) throw new WhatsAppAdapterError('UNSUPPORTED_MEDIA', 'only PNG or JPEG images can be sent (judged by bytes).');
  const size = imageSize(b, mime);
  if (size === null || size.width < 1 || size.height < 1) throw new WhatsAppAdapterError('UNSUPPORTED_MEDIA', 'image header is unreadable.');
  if (size.width * size.height > WHATSAPP_LIMITS.imageMaxPixels) {
    throw new WhatsAppAdapterError('TOO_LARGE', `image has ${size.width * size.height} pixels (max ${WHATSAPP_LIMITS.imageMaxPixels}).`);
  }
  return { mime, width: size.width, height: size.height, sha256: sha256Hex(b) };
}

function checkText(text: string): void {
  if (text.trim().length === 0 || text.length > WHATSAPP_LIMITS.textMaxChars) {
    throw new WhatsAppAdapterError('BAD_INPUT', `text required (1..${WHATSAPP_LIMITS.textMaxChars} chars).`);
  }
}

function checkCaption(caption: string): void {
  if (Array.from(caption).length > WHATSAPP_LIMITS.captionMaxChars) {
    throw new WhatsAppAdapterError('BAD_INPUT', `caption too long (max ${WHATSAPP_LIMITS.captionMaxChars} characters).`);
  }
}

function checkKey(key: string): void {
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(key)) throw new WhatsAppAdapterError('BAD_INPUT', 'idempotencyKey must be 8..80 of [A-Za-z0-9._:-].');
}

// ---- idempotency ledger: one key -> one wire send; ambiguous outcomes poison the key ----

class AmbiguousOutcome extends Error {}

interface LedgerEntry { readonly fingerprint: string; readonly result: Promise<SentReceipt>; readonly poisoned: boolean }

function createLedger(poisonAmbiguous: boolean): (key: string, fingerprint: string, run: () => Promise<SentReceipt>) => Promise<SentReceipt> {
  const entries = new Map<string, LedgerEntry>();
  return (key, fingerprint, run) => {
    const prior = entries.get(key);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) {
        return Promise.reject(new WhatsAppAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" was already used for a different send.`));
      }
      if (prior.poisoned) {
        return Promise.reject(new WhatsAppAdapterError('OUTCOME_UNKNOWN', `key "${key}" had an ambiguous outcome; verify the chat before resending.`));
      }
      return prior.result;
    }
    if (entries.size >= WHATSAPP_LIMITS.idempotencyKeysKept) {
      for (const oldest of entries.keys()) { entries.delete(oldest); break; }
    }
    const state = { poisoned: false };
    const result = Promise.resolve().then(run).catch((e: unknown) => {
      if (e instanceof AmbiguousOutcome && poisonAmbiguous) {
        state.poisoned = true;
        throw new WhatsAppAdapterError('OUTCOME_UNKNOWN', `send for key "${key}" may or may not have landed: ${e.message}`);
      }
      entries.delete(key);
      if (e instanceof AmbiguousOutcome) {
        throw new WhatsAppAdapterError('OUTCOME_UNKNOWN', `send for key "${key}" may have landed; retry with the SAME key (gateway dedupes): ${e.message}`);
      }
      throw e;
    });
    entries.set(key, { fingerprint, result, get poisoned() { return state.poisoned; } });
    return result;
  };
}

function createMediaAnnouncer(onOutboxEvent: ((ev: OutboxEvent) => void) | undefined): (r: MediaReceipt) => void {
  const announced = new Set<string>();
  return (r) => {
    const idempotencyKey = `media:${r.chatId}:${r.messageId}:${r.sha256}`;
    if (announced.has(idempotencyKey)) return;
    announced.add(idempotencyKey);
    onOutboxEvent?.({
      topic: 'whatsapp.media.received', idempotencyKey,
      payload: { chatId: r.chatId, messageId: r.messageId, mime: r.mime, byteLength: r.byteLength, sha256: r.sha256 },
    });
  };
}

function sentEvent(r: SentReceipt, messageId: string): OutboxEvent {
  const payload: Record<string, string | number | boolean> = { chatId: r.chatId, messageId, kind: r.kind };
  if (r.sha256 !== null) payload['sha256'] = r.sha256;
  return { topic: 'whatsapp.message.sent', idempotencyKey: r.idempotencyKey, payload };
}

function verifyIntegrity(sha: string, expected: string | undefined): void {
  if (expected !== undefined && expected.toLowerCase() !== sha) {
    throw new WhatsAppAdapterError('INTEGRITY', `media SHA-256 ${sha} does not match expected ${expected}.`);
  }
}

// ---- twin: deterministic, offline, 100% synthetic; enforces the same pace and media physics as the gateway ----

/** A real 1x1 PNG (synthetic pixel) so twin media exercises the same hash path as live. */
export const TWIN_PNG_1X1 = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64',
));

export function createWhatsAppInboxTwin(cfg: Pick<WhatsAppInboxConfig, 'now' | 'onOutboxEvent' | 'mediaMaxBytes'> = {}): WhatsAppInboxPort {
  const now = cfg.now ?? Date.now;
  const ledger = createLedger(false);
  const announce = createMediaAnnouncer(cfg.onOutboxEvent);
  const mediaCap = cfg.mediaMaxBytes ?? WHATSAPP_LIMITS.mediaMaxBytes;
  const sendTimes: number[] = [];
  const recentWords = new Map<string, { readonly at: number; readonly id: string }>();
  const proactiveTimes = new Map<string, number[]>();
  const chats = new Map<string, WhatsAppChat>([
    ['chat-demo-01', { id: 'chat-demo-01', name: 'Demo customer', isGroup: false, lastTs: 1_796_890_000, unread: 1 }],
    ['chat-demo-team', { id: 'chat-demo-team', name: 'Demo team room', isGroup: true, lastTs: 1_796_889_000, unread: 0 }],
  ]);
  const messages = new Map<string, WhatsAppMessage[]>([
    ['chat-demo-01', [
      { id: 'wa-1', chatId: 'chat-demo-01', fromMe: false, ts: 1_796_889_900, kind: 'text', text: 'Is my order ready?', mime: null, hasMedia: false },
      { id: 'wa-2', chatId: 'chat-demo-01', fromMe: false, ts: 1_796_890_000, kind: 'image', text: '', mime: 'image/png', hasMedia: true },
    ]],
    ['chat-demo-team', []],
  ]);
  const media = new Map<string, Uint8Array>([['chat-demo-01/wa-2', TWIN_PNG_1X1]]);

  const pace = (): void => {
    const t = now();
    const last = sendTimes.at(-1);
    if (last !== undefined && t - last < WHATSAPP_LIMITS.sendMinGapMs) {
      throw new WhatsAppAdapterError('RATE_LIMITED', 'too fast', WHATSAPP_LIMITS.sendMinGapMs - (t - last));
    }
    const hour = sendTimes.filter((s) => t - s < 3_600_000).length;
    const day = sendTimes.filter((s) => t - s < 86_400_000).length;
    if (hour >= WHATSAPP_LIMITS.sendPerHour || day >= WHATSAPP_LIMITS.sendPerDay) throw new WhatsAppAdapterError('RATE_LIMITED', 'send ceiling reached');
  };

  /** Same order as the gateway: chat exists -> duplicate words (409) -> proactive daily rate -> human pace -> send. */
  const commit = (chatId: string, kind: 'text' | 'image', text: string, key: string, sha: string | null, sendKind: SendKind): SentReceipt => {
    const list = messages.get(chatId);
    if (list === undefined) throw new WhatsAppAdapterError('NOT_FOUND', `unknown chat "${chatId}": sends go only to existing chats.`);
    const t = now();
    const words = sha256Hex(`${chatId}\u0000${kind}\u0000${sha ?? ''}\u0000${text}`);
    const seen = recentWords.get(words);
    if (seen !== undefined && t - seen.at < WHATSAPP_LIMITS.duplicateWindowMs) {
      throw new WhatsAppAdapterError('DUPLICATE_CONTENT', `same words sent to this chat within a minute (duplicateOf ${seen.id}).`);
    }
    const proactive = (proactiveTimes.get(chatId) ?? []).filter((p) => t - p < 86_400_000);
    if (sendKind === 'proactive' && proactive.length >= WHATSAPP_LIMITS.proactivePerChatPerDay) {
      const oldest = proactive[0] ?? t;
      throw new WhatsAppAdapterError('RATE_LIMITED', 'proactive posts to this chat reached the daily rate', 86_400_000 - (t - oldest));
    }
    pace();
    sendTimes.push(t);
    if (sendKind === 'proactive') proactiveTimes.set(chatId, [...proactive, t]);
    const messageId = `wa-out-${sha256Hex(`${chatId}\u0000${key}`).slice(0, 16)}`;
    recentWords.set(words, { at: t, id: messageId });
    const isImage = kind === 'image';
    list.push({ id: messageId, chatId, fromMe: true, ts: Math.floor(t / 1000), kind, text, mime: isImage ? 'image/png' : null, hasMedia: isImage });
    const receipt: SentReceipt = {
      status: 'sent', messageId, queueId: null, notBeforeMs: null, chatId, kind, idempotencyKey: key, sha256: sha,
    };
    cfg.onOutboxEvent?.(sentEvent(receipt, messageId));
    return receipt;
  };

  return {
    async health(actor) {
      requireCap(actor, 'whatsapp.read');
      return { state: 'connected', connected: true };
    },
    async listChats(actor) {
      requireCap(actor, 'whatsapp.read');
      return [...chats.values()].toSorted((a, b) => b.lastTs - a.lastTs);
    },
    async listMessages(actor, chatId, limit = 60) {
      requireCap(actor, 'whatsapp.read');
      const list = messages.get(chatId);
      if (list === undefined) throw new WhatsAppAdapterError('NOT_FOUND', `unknown chat "${chatId}".`);
      return list.toSorted((a, b) => a.ts - b.ts).slice(-Math.max(1, Math.min(limit, 500)));
    },
    async sendText(actor, chatId, text, idempotencyKey, opts = {}) {
      requireCap(actor, 'whatsapp.send');
      checkKey(idempotencyKey);
      checkText(text);
      const sendKind = opts.kind ?? 'reply';
      const fp = sha256Hex(`text\u0000${chatId}\u0000${text}`);
      return ledger(idempotencyKey, fp, async () => commit(chatId, 'text', text, idempotencyKey, null, sendKind));
    },
    async sendImage(actor, chatId, image, caption, idempotencyKey, opts = {}) {
      requireCap(actor, 'whatsapp.send');
      requireCap(actor, 'whatsapp.media');
      checkKey(idempotencyKey);
      checkCaption(caption);
      const img = checkOutgoingImage(image);
      const fp = sha256Hex(`image\u0000${chatId}\u0000${img.sha256}\u0000${caption}`);
      return ledger(idempotencyKey, fp, async () => commit(chatId, 'image', caption, idempotencyKey, img.sha256, opts.kind ?? 'reply'));
    },
    async fetchMedia(actor, chatId, messageId, expectedSha256) {
      requireCap(actor, 'whatsapp.read');
      requireCap(actor, 'whatsapp.media');
      const bytes = media.get(`${chatId}/${messageId}`);
      if (bytes === undefined) throw new WhatsAppAdapterError('NOT_FOUND', `no media for ${chatId}/${messageId}.`);
      if (bytes.byteLength > mediaCap) throw new WhatsAppAdapterError('TOO_LARGE', `media is ${bytes.byteLength} bytes (cap ${mediaCap}).`);
      const sha256 = sha256Hex(bytes);
      verifyIntegrity(sha256, expectedSha256);
      const receipt: MediaReceipt = { chatId, messageId, mime: 'image/png', byteLength: bytes.byteLength, sha256, bytes };
      announce(receipt);
      return receipt;
    },
  };
}

// ---- live: strict decoders over parseJson; every fetch bounded; every non-ok body cancelled ----

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const LINK_STATES: readonly LinkState[] = [
  'starting', 'needs_qr', 'pairing', 'connecting', 'connected', 'disconnected', 'logged_out', 'banned', 'outdated',
];
const KINDS: readonly MessageKind[] = ['text', 'image', 'video', 'audio', 'document', 'sticker'];

function decodeChat(v: unknown): WhatsAppChat | null {
  if (!isRec(v) || str(v['jid']) === '') return null;
  return { id: str(v['jid']), name: str(v['name']), isGroup: v['isGroup'] === true, lastTs: num(v['lastTs']), unread: num(v['unread']) };
}

function decodeMessage(v: unknown): WhatsAppMessage | null {
  if (!isRec(v) || str(v['id']) === '' || str(v['chat']) === '') return null;
  const kind = KINDS.find((k) => k === v['kind']) ?? 'other';
  const mime = str(v['mime']);
  return {
    id: str(v['id']), chatId: str(v['chat']), fromMe: v['fromMe'] === true, ts: num(v['ts']),
    kind, text: str(v['text']), mime: mime === '' ? null : mime, hasMedia: v['hasMedia'] === true,
  };
}

const listOf = <T>(v: unknown, decode: (x: unknown) => T | null): T[] => {
  const out: T[] = [];
  for (const item of Array.isArray(v) ? v : []) {
    const d = decode(item);
    if (d !== null) out.push(d);
  }
  return out;
};

async function failFor(res: Response, what: string): Promise<never> {
  let text = '';
  try { text = await res.text(); } catch (err) { text = err instanceof Error ? err.message : ''; }
  let parsed: unknown = null;
  try { parsed = parseJson(text); } catch { parsed = null; }
  const detail = isRec(parsed) ? str(parsed['error']) : '';
  const retry = isRec(parsed) && typeof parsed['retryAfterMs'] === 'number' ? parsed['retryAfterMs'] : null;
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new WhatsAppAdapterError('DENIED', msg);
  if (res.status === 404) throw new WhatsAppAdapterError('NOT_FOUND', msg);
  if (res.status === 409) {
    const dupOf = isRec(parsed) ? str(parsed['duplicateOf']) : '';
    throw new WhatsAppAdapterError('DUPLICATE_CONTENT', dupOf === '' ? msg : `${msg} duplicateOf ${dupOf}`);
  }
  if (res.status === 413) throw new WhatsAppAdapterError('TOO_LARGE', msg);
  if (res.status === 415) throw new WhatsAppAdapterError('UNSUPPORTED_MEDIA', msg);
  if (res.status === 429) throw new WhatsAppAdapterError('RATE_LIMITED', msg, retry);
  if (res.status >= 400 && res.status < 500) throw new WhatsAppAdapterError('BAD_INPUT', msg);
  if (res.status === 503) throw new WhatsAppAdapterError('LINK_DOWN', msg, retry);
  throw new WhatsAppAdapterError('UPSTREAM', msg);
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel();
    throw new WhatsAppAdapterError('TOO_LARGE', `media declares ${declared} bytes (cap ${cap}).`);
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const drain = async (): Promise<void> => {
    const r = await reader.read();
    if (r.done) return;
    total += r.value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new WhatsAppAdapterError('TOO_LARGE', `media stream exceeded ${cap} bytes.`);
    }
    chunks.push(r.value);
    return drain();
  };
  await drain();
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Unified adapter factory: flips seamlessly from twin -> live HTTP against the unmodified loopback gateway. */
export function createWhatsAppInboxAdapter(cfg: WhatsAppInboxConfig): WhatsAppInboxPort {
  if (cfg.mode === 'twin') return createWhatsAppInboxTwin(cfg);
  const base = cfg.liveBaseUrl?.replace(/\/+$/, '');
  if (base === undefined || base === '') throw new WhatsAppAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl (the loopback gateway).');
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
  });
  const ledger = createLedger(cfg.upstreamKeyDedupe === false);
  const announce = createMediaAnnouncer(cfg.onOutboxEvent);
  const mediaCap = cfg.mediaMaxBytes ?? WHATSAPP_LIMITS.mediaMaxBytes;
  const chatPath = (chatId: string): string => `${base}/chats/${encodeURIComponent(chatId)}`;

  const getJson = async (url: string, what: string): Promise<unknown> => {
    const res = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return failFor(res, what);
    return parseJson(await res.text());
  };

  type Wire = Readonly<Record<string, string>>;
  /**
   * One wire send. 200 {id, deduped?} = sent; 202 {qid, notBefore} = sealed in the gateway's quiet-hours outbox; 4xx and
   * 503 (link down, nothing sent) are definite refusals; a timeout, network error, other 5xx or a 200 without an id is
   * ambiguous: the message may have reached the person.
   */
  const wireSend = async (chatId: string, body: Wire, key: string, kind: 'text' | 'image', sha: string | null): Promise<SentReceipt> => {
    let res: Response;
    try {
      res = await fetch(`${chatPath(chatId)}/send`, {
        method: 'POST', headers: { ...headers(), 'idempotency-key': key }, body: JSON.stringify({ ...body, key }), signal: AbortSignal.timeout(5_000),
      });
    } catch (e) {
      throw new AmbiguousOutcome(e instanceof Error ? e.message : 'network failure');
    }
    if (res.status >= 500 && res.status !== 503) {
      await res.body?.cancel();
      throw new AmbiguousOutcome(`gateway answered HTTP ${res.status}`);
    }
    if (res.status !== 200 && res.status !== 202) return failFor(res, 'send refused');
    const data = parseJson(await res.text());
    const rec = isRec(data) ? data : {};
    const base0 = { chatId, kind, idempotencyKey: key, sha256: sha };
    if (res.status === 202) {
      const qid = str(rec['qid']);
      if (qid === '') throw new AmbiguousOutcome('gateway answered 202 without a queue id');
      return { ...base0, status: 'queued', messageId: null, queueId: qid, notBeforeMs: num(rec['notBefore']) };
    }
    const id = str(rec['id']);
    if (id === '') throw new AmbiguousOutcome('gateway answered 200 without a message id');
    return { ...base0, status: 'sent', messageId: id, queueId: null, notBeforeMs: null };
  };

  /** Announce only what reached the chat; a queued send is announced by whoever observes the drain. */
  const settle = (r: SentReceipt): SentReceipt => {
    if (r.status === 'sent' && r.messageId !== null) cfg.onOutboxEvent?.(sentEvent(r, r.messageId));
    return r;
  };

  return {
    async health(actor) {
      requireCap(actor, 'whatsapp.read');
      const data = await getJson(`${base}/health`, 'health failed');
      const link = isRec(data) && isRec(data['link']) ? data['link'] : {};
      const state = LINK_STATES.find((s) => s === link['state']) ?? 'unknown';
      return { state, connected: link['connected'] === true };
    },
    async listChats(actor) {
      requireCap(actor, 'whatsapp.read');
      const data = await getJson(`${base}/chats`, 'listing chats failed');
      return listOf(isRec(data) ? data['chats'] : null, decodeChat);
    },
    async listMessages(actor, chatId, limit = 60) {
      requireCap(actor, 'whatsapp.read');
      const n = Math.max(1, Math.min(Math.trunc(limit), 500));
      const data = await getJson(`${chatPath(chatId)}/messages?limit=${n}`, 'listing messages failed');
      return listOf(isRec(data) ? data['messages'] : null, decodeMessage);
    },
    async sendText(actor, chatId, text, idempotencyKey, opts = {}) {
      requireCap(actor, 'whatsapp.send');
      checkKey(idempotencyKey);
      checkText(text);
      const body = { text, kind: opts.kind ?? 'reply' };
      const fp = sha256Hex(`text\u0000${chatId}\u0000${text}`);
      return ledger(idempotencyKey, fp, async () => settle(await wireSend(chatId, body, idempotencyKey, 'text', null)));
    },
    async sendImage(actor, chatId, image, caption, idempotencyKey, opts = {}) {
      requireCap(actor, 'whatsapp.send');
      requireCap(actor, 'whatsapp.media');
      checkKey(idempotencyKey);
      checkCaption(caption);
      const img = checkOutgoingImage(image);
      const fp = sha256Hex(`image\u0000${chatId}\u0000${img.sha256}\u0000${caption}`);
      const body = { image: Buffer.from(image).toString('base64'), caption, kind: opts.kind ?? 'reply' };
      return ledger(idempotencyKey, fp, async () => settle(await wireSend(chatId, body, idempotencyKey, 'image', img.sha256)));
    },
    async fetchMedia(actor, chatId, messageId, expectedSha256) {
      requireCap(actor, 'whatsapp.read');
      requireCap(actor, 'whatsapp.media');
      const url = `${base}/media/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}`;
      const res = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return failFor(res, 'media download failed');
      const mime = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]?.trim() ?? 'application/octet-stream';
      const bytes = await readCapped(res, mediaCap);
      const sha256 = sha256Hex(bytes);
      verifyIntegrity(sha256, expectedSha256);
      const receipt: MediaReceipt = { chatId, messageId, mime, byteLength: bytes.byteLength, sha256, bytes };
      announce(receipt);
      return receipt;
    },
  };
}
