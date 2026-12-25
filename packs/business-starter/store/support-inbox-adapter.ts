// Reference OSS Adapter #1: `support-inbox` (Chatwoot MIT unmodified service) with seamless twin -> live switch.
import { parseJson } from '../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type SupportCapability = 'support.read' | 'support.reply' | 'support.assign';

export interface SupportMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly channel: 'whatsapp' | 'email' | 'web';
  readonly sender: 'customer' | 'agent';
  readonly body: string;
  readonly createdAt: string;
}

export interface SupportConversation {
  readonly id: string;
  readonly contactRef: string;
  readonly channel: 'whatsapp' | 'email' | 'web';
  readonly status: 'open' | 'resolved';
  readonly assigneeSeat: string | null;
  readonly messages: readonly SupportMessage[];
}

export interface OutboxEvent {
  readonly topic: 'support.conversation.created' | 'support.message.received';
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface SupportInboxConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly onOutboxEvent?: (ev: OutboxEvent) => void;
}

function requireCap(actor: ActorContext, cap: SupportCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new Error(`DENIED: seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

export interface SupportInboxPort {
  listConversations(actor: ActorContext): Promise<readonly SupportConversation[]>;
  reply(actor: ActorContext, conversationId: string, body: string, idempotencyKey: string): Promise<SupportMessage>;
  assign(actor: ActorContext, conversationId: string, assigneeSeat: string): Promise<SupportConversation>;
}

/** Deterministic offline twin fixture (100% synthetic, zero real PII) powering "Demo IS Genome v0". */
export function createSupportInboxTwin(onOutboxEvent?: (ev: OutboxEvent) => void): SupportInboxPort {
  const seenKeys = new Map<string, SupportMessage>();
  const store = new Map<string, SupportConversation>([
    ['conv-101', {
      id: 'conv-101', contactRef: 'contact-synthetic-01', channel: 'whatsapp', status: 'open', assigneeSeat: null,
      messages: [{
        id: 'msg-1', conversationId: 'conv-101', channel: 'whatsapp', sender: 'customer',
        body: 'Hi, can we move our Friday installation slot to 14:00?', createdAt: '2026-12-10T08:00:00Z',
      }],
    }],
  ]);

  return {
    async listConversations(actor) {
      requireCap(actor, 'support.read');
      return [...store.values()];
    },
    async reply(actor, conversationId, body, idempotencyKey) {
      requireCap(actor, 'support.reply');
      const dup = seenKeys.get(idempotencyKey);
      if (dup) return dup;
      const conv = store.get(conversationId);
      if (!conv) throw new Error(`NOT_FOUND: conversation "${conversationId}"`);
      const msg: SupportMessage = {
        id: `msg-${conv.messages.length + 1}`, conversationId, channel: conv.channel,
        sender: 'agent', body, createdAt: '2026-12-10T08:05:00Z',
      };
      store.set(conversationId, { ...conv, messages: [...conv.messages, msg] });
      seenKeys.set(idempotencyKey, msg);
      onOutboxEvent?.({ topic: 'support.message.received', idempotencyKey, payload: { conversationId, messageId: msg.id } });
      return msg;
    },
    async assign(actor, conversationId, assigneeSeat) {
      requireCap(actor, 'support.assign');
      const conv = store.get(conversationId);
      if (!conv) throw new Error(`NOT_FOUND: conversation "${conversationId}"`);
      const next: SupportConversation = { ...conv, assigneeSeat };
      store.set(conversationId, next);
      return next;
    },
  };
}

/** Unified adapter factory: flips seamlessly from twin -> live HTTP against unmodified Chatwoot API. */
export function createSupportInboxAdapter(cfg: SupportInboxConfig): SupportInboxPort {
  if (cfg.mode === 'twin') return createSupportInboxTwin(cfg.onOutboxEvent);
  const base = cfg.liveBaseUrl?.replace(/\/+$/, '');
  if (!base) throw new Error('MISCONFIGURED: live mode requires liveBaseUrl pointing to client Chatwoot service.');
  const token = cfg.apiTokenEnv ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token ? { api_access_token: token } : {}),
  });

  return {
    async listConversations(actor) {
      requireCap(actor, 'support.read');
      const res = await fetch(`${base}/api/v1/conversations`, {
        headers: headers(),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`UPSTREAM_${res.status}: failed listing conversations`);
      }
      const data = parseJson(await res.text()) as { readonly conversations: readonly SupportConversation[] };
      return data.conversations;
    },
    async reply(actor, conversationId, body, idempotencyKey) {
      requireCap(actor, 'support.reply');
      const res = await fetch(`${base}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': idempotencyKey },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`UPSTREAM_${res.status}: failed sending reply`);
      }
      const msg = parseJson(await res.text()) as SupportMessage;
      cfg.onOutboxEvent?.({ topic: 'support.message.received', idempotencyKey, payload: { conversationId, messageId: msg.id } });
      return msg;
    },
    async assign(actor, conversationId, assigneeSeat) {
      requireCap(actor, 'support.assign');
      const res = await fetch(`${base}/api/v1/conversations/${encodeURIComponent(conversationId)}/assign`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ assigneeSeat }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`UPSTREAM_${res.status}: failed assigning conversation`);
      }
      return parseJson(await res.text()) as SupportConversation;
    },
  };
}
