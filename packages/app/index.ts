// The host owns transactions and business records. Hooks run synchronously inside its write boundary.
export type StoreRow = Readonly<Record<string, unknown>>;
export interface Ports {
  now(): number;
  random(): string;
  report(id: string, socket: string): void;
  /** Bound values only. The adapter translates ? placeholders for its driver. */
  sql?: (statement: string, ...args: (string | number | null)[]) => readonly StoreRow[];
}
export interface Words { en: string; vi: string }
export interface Evidence extends Words { at?: number; actor?: string; alert?: boolean }
export interface Step { number: number; sqlite: string; postgres?: string }
export interface Events {
  action: { phase: 'before' | 'after'; kinds: readonly string[]; replay?: boolean; approve?: () => void };
  outside: string;
  answer: string;
  trouble: { source: 'visitor' | 'server'; status?: number };
  job: { name: string; outcome: string };
  version: { phase: 'start' | 'worked' | 'rollback'; version: string };
  /** `before` inside the transaction that queues the message, `after` when the provider answers. */
  send: ({ phase: 'before' } & SendAsk) | { phase: 'after'; id: string; status: SendResult; providerId?: string };
  /** `before` a model call or paid job, with the most it can cost. `after` with what it did cost; 0 gives the money back. */
  spend: ({ phase: 'before' } & SpendAsk) | { phase: 'after'; id: string; amountMinor: number };
}
export type SendResult = 'sent' | 'delivered' | 'bounced' | 'failed' | 'dead_letter';
export interface SendAsk {
  id: string;
  channel: 'email' | 'whatsapp' | 'zalo' | 'sms' | 'webhook';
  audience: 'internal' | 'client' | 'prospect' | 'external';
  criticality: 'critical' | 'transactional' | 'bulk';
  recipient: string;
  /** The reader's IANA time zone. */
  timeZone: string;
  subject?: string;
  body: string;
  sender?: string;
  /** Left out counts as a first contact. */
  firstContact?: boolean;
  emergency?: boolean;
  tenant: { id: string; brand: string; otherBrands: readonly string[]; otherTenantIds?: readonly string[]; otherPeople?: readonly string[] };
}
export interface SpendAsk {
  id: string;
  /** Who or what pays: a tenant, a project, a whole app. */
  scope: string;
  kind: 'compute' | 'egress' | 'storage' | 'model' | 'other';
  /** Whole minor units, rounded up. */
  amountMinor: number;
  currency: string;
  /** What a prepaid wallet holds now, read in the same transaction. */
  wallet?: () => { availableMinor: number; currency: string };
}
/** A guard said no. Show the reasons; they never hold the words of a message or who it was for. */
export class Refused extends Error {
  override readonly name = 'Refused';
  readonly reasons: readonly string[];
  constructor(what: string, reasons: readonly string[]) {
    super(what + ' stopped: ' + reasons.join(', '));
    this.reasons = reasons;
  }
}
export type Socket = keyof Events;
export type Hooks = { [K in Socket]?: (value: Events[K], ports: Ports) => Events[K] | void };
export interface Plug {
  readonly id: string;
  readonly does: Words;
  readonly guard: boolean;
  /** An app may switch it off by name. Every other plug is always on. */
  readonly optional?: true;
  readonly sockets: Hooks;
  readonly tables?: readonly Step[];
  evidence(ports: Ports): readonly Evidence[];
  /** Gates run on the exact code shipped to the app. */
  check?(): boolean;
}
export interface RecordOfWork { id: string; does: Words; evidence: readonly Evidence[]; unavailable: boolean }
export const counts = 'CREATE TABLE IF NOT EXISTS foundation_count (id text primary key, total integer not null, at bigint not null);';
export function count(p: Ports, id: string): void {
  p.sql?.(
    'INSERT INTO foundation_count (id,total,at) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET total=foundation_count.total+1, at=excluded.at',
    id, p.now(),
  );
}
export function counted(p: Ports, id: string, text: Words): Evidence[] {
  const row = p.sql?.('SELECT total,at FROM foundation_count WHERE id=?', id)[0];
  if (!row || !Number(row['total'])) return [];
  const n = String(row['total']);
  return [{ en: text.en.replace('{n}', n), vi: text.vi.replace('{n}', n), at: Number(row['at']) }];
}
export function ordered(input: readonly Plug[]): Plug[] {
  const sorted = input.toSorted((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const [index, plug] of sorted.entries()) {
    if (!/^[a-z][a-z0-9-]*$/.test(plug.id) || sorted[index - 1]?.id === plug.id ||
      !plug.does.en.trim() || !plug.does.vi.trim() || typeof plug.guard !== 'boolean' ||
      !Object.keys(plug.sockets).length || typeof plug.evidence !== 'function') throw Error('Invalid plug: ' + plug.id);
    for (const [i, step] of (plug.tables ?? []).entries()) {
      if (step.number !== i + 1 || !step.sqlite.trim()) throw Error('Invalid migration: ' + plug.id);
    }
  }
  return sorted;
}
const switchedOff: Words = { en: 'Switched off by this app', vi: 'Ứng dụng này đã tắt' };
export function connect(input: readonly Plug[], ports: Ports, options: { readonly off?: readonly string[] } = {}) {
  const plugs = ordered(input), chosen = new Set(options.off), off = new Set(chosen), unreported = new Set<string>();
  for (const id of chosen) if (!plugs.find(plug => plug.id === id)?.optional) throw Error('Cannot switch off: ' + id);
  function failed(plug: Plug, socket: string): void {
    if (!plug.guard) off.add(plug.id);
    try { ports.report(plug.id, socket); } catch { unreported.add(plug.id); }
  }
  function run<K extends Socket>(socket: K, value: Events[K]): Events[K] {
    let next = value;
    for (const plug of plugs) {
      const hook = plug.sockets[socket];
      if (!hook || off.has(plug.id)) continue;
      try {
        const result = hook(next, ports);
        if (result !== undefined) {
          if (typeof result !== typeof next || result === null || typeof result === 'object' && 'then' in result) throw Error('Invalid socket result');
          next = result;
        }
      } catch (error) {
        failed(plug, socket);
        if (plug.guard) throw error;
      }
    }
    return next;
  }
  function describe(): RecordOfWork[] {
    return plugs.map((plug) => {
      if (chosen.has(plug.id)) return { id: plug.id, does: plug.does, evidence: [{ ...switchedOff, alert: true }], unavailable: true };
      let evidence: readonly Evidence[] = [], unavailable = off.has(plug.id) || unreported.has(plug.id);
      if (!unavailable) {
        try { evidence = plug.evidence(ports); } catch { failed(plug, 'evidence'); unavailable = true; }
      }
      return { id: plug.id, does: plug.does, evidence, unavailable };
    });
  }
  return { run, describe };
}
