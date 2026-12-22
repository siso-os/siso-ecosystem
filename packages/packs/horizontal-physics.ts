// Horizontal business physics: double-entry ledger, capability RBAC, outbox+idempotency, four-eyes approvals.
export class MoneyError extends Error { constructor(m: string) { super(m); this.name = "MoneyError"; } }
export class UnbalancedEntryError extends Error { constructor(m: string) { super(m); this.name = "UnbalancedEntryError"; } }
export class PhysicsError extends Error {
  readonly code: string;
  constructor(code: string, m: string) { super(`${code}: ${m}`); this.code = code; this.name = "PhysicsError"; }
}
export function minor(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new MoneyError(`${what}: money must be a number of minor units`);
  if (!Number.isInteger(value)) throw new MoneyError(`${what}: float money rejected (${value}); use integer minor units`);
  if (!Number.isSafeInteger(value) || value < 0) throw new MoneyError(`${what}: amount out of range (${value})`);
  return value;
}
export interface LedgerLine { readonly account: string; readonly debitMinor?: number; readonly creditMinor?: number }
export interface JournalEntry { readonly id: string; readonly currency: string; readonly lines: readonly LedgerLine[]; readonly memo?: string }
export interface Ledger { readonly currency: string; readonly entries: readonly JournalEntry[]; readonly balances: ReadonlyMap<string, number> }

export function emptyLedger(currency: string): Ledger {
  if (!/^[A-Z]{3}$/.test(currency)) throw new MoneyError(`currency ${currency} must be an ISO 4217 code`);
  return { currency, entries: [], balances: new Map() };
}

/** Post one balanced entry. Returns a new ledger; the old one is untouched. Re-posting an entry id is refused. */
export function postEntry(ledger: Ledger, entry: JournalEntry): Ledger {
  if (entry.currency !== ledger.currency) throw new MoneyError(`entry ${entry.id} is ${entry.currency}; ledger is ${ledger.currency}`);
  if (ledger.entries.some((e) => e.id === entry.id)) throw new PhysicsError("DUPLICATE_ENTRY", `entry ${entry.id} is already posted`);
  if (entry.lines.length < 2) throw new UnbalancedEntryError(`entry ${entry.id} needs at least two lines`);
  let debits = 0, credits = 0;
  const balances = new Map(ledger.balances);
  for (const [i, line] of entry.lines.entries()) {
    const what = `entry ${entry.id} line ${i} (${line.account})`;
    if (!/^[a-z][a-z0-9:_-]{0,63}$/.test(line.account)) throw new PhysicsError("BAD_ACCOUNT", `${what}: invalid account name`);
    const d = line.debitMinor === undefined ? 0 : minor(line.debitMinor, what);
    const c = line.creditMinor === undefined ? 0 : minor(line.creditMinor, what);
    if ((d === 0) === (c === 0)) throw new UnbalancedEntryError(`${what}: each line is exactly one positive debit or credit`);
    debits += d;
    credits += c;
    const balance = (balances.get(line.account) ?? 0) + d - c;
    if (!Number.isSafeInteger(balance)) throw new MoneyError(`${what}: balance out of range`);
    balances.set(line.account, balance);
  }
  if (!Number.isSafeInteger(debits) || !Number.isSafeInteger(credits)) throw new MoneyError(`entry ${entry.id}: totals overflow`);
  if (debits !== credits) throw new UnbalancedEntryError(`entry ${entry.id} is unbalanced: debits ${debits} !== credits ${credits}`);
  return { currency: ledger.currency, entries: [...ledger.entries, entry], balances };
}

/** The ledger-wide invariant: balances always sum to zero. */
export function trialBalance(ledger: Ledger): number {
  let sum = 0;
  for (const v of ledger.balances.values()) sum += v;
  return sum;
}

// ---- capability RBAC ----

export interface RoleDef { readonly grants: readonly string[]; readonly denies?: readonly string[] }
const CAP = /^[a-z][a-z0-9-]*\.([a-z][a-z0-9-]*|\*)$/;

const matches = (pattern: string, cap: string): boolean => pattern === cap || (pattern.endsWith(".*") && cap.startsWith(pattern.slice(0, -1)));

/** Pass `known` (every capability the app checks) to catch a misspelt deny, which would otherwise deny nothing. */
export function validateRoles(roles: { readonly [role: string]: RoleDef }, known?: readonly string[]): string[] {
  const errs: string[] = [];
  for (const [r, def] of Object.entries(roles)) {
    for (const c of [...def.grants, ...(def.denies ?? [])]) {
      if (!CAP.test(c)) errs.push(`role ${r}: "${c}" is not <pack>.<verb> or <pack>.*`);
      else if (known !== undefined && !known.some((k) => matches(c, k))) errs.push(`role ${r}: "${c}" matches no known capability`);
    }
  }
  return errs;
}

/** Deny by default; any matching or malformed deny on any held role wins over every grant. Unknown roles hold nothing. */
export function can(roles: { readonly [role: string]: RoleDef }, held: readonly string[], capability: string): boolean {
  if (!CAP.test(capability) || capability.endsWith(".*")) return false;
  const defs = held.flatMap((r) => (Object.hasOwn(roles, r) ? [roles[r]] : [])).filter((d): d is RoleDef => d !== undefined);
  if (defs.some((d) => (d.denies ?? []).some((p) => !CAP.test(p) || matches(p, capability)))) return false;
  return defs.some((d) => d.grants.some((p) => matches(p, capability)));
}

// ---- unit of work: state + outbox, atomically, keyed by idempotency ----

export interface OutboxEvent { readonly seq: number; readonly key: string; readonly topic: string; readonly payload: unknown }
export interface Work<S, R> { readonly state: S; readonly result: R; readonly events: readonly { readonly topic: string; readonly payload: unknown }[] }
export interface UnitOfWork<S, R> {
  /** Run `work` once per idempotency key. A replay with the same request hash returns the first result. `work` must not
   *  commit again: the outer commit would overwrite the inner one's state. */
  commit(key: string, requestHash: string, work: (state: S) => Work<S, R>): { readonly replayed: boolean; readonly result: R };
  state(): S;
  /** Undelivered events in commit order (at-least-once: they stay until acknowledged). */
  pending(max: number): readonly OutboxEvent[];
  ack(seq: number): void;
}

export function createUnitOfWork<S, R>(initial: S): UnitOfWork<S, R> {
  let state = initial;
  let seq = 0;
  const outbox: OutboxEvent[] = [];
  const done = new Map<string, { readonly hash: string; readonly result: R }>();
  let busy = false;
  return {
    commit(key, requestHash, work) {
      if (key.length === 0 || key.length > 200) throw new PhysicsError("IDEMPOTENCY_KEY", "an idempotency key of 1..200 characters is required");
      if (requestHash.length === 0) throw new PhysicsError("IDEMPOTENCY_KEY", "a request hash is required, or a reused key hides a different request");
      if (busy) throw new PhysicsError("NESTED_COMMIT", `commit ${key} started inside another commit`);
      const prior = done.get(key);
      if (prior !== undefined) {
        if (prior.hash !== requestHash) throw new PhysicsError("IDEMPOTENCY_CONFLICT", `key ${key} was used for a different request`);
        return { replayed: true, result: prior.result };
      }
      busy = true;
      let out: Work<S, R>;
      try { out = work(state); } finally { busy = false; } // throws -> nothing below runs: state, outbox and key stay untouched
      const events = out.events.map((e, i) => ({ seq: seq + i + 1, key, topic: e.topic, payload: e.payload }));
      state = out.state;
      seq += events.length;
      outbox.push(...events);
      done.set(key, { hash: requestHash, result: out.result });
      return { replayed: false, result: out.result };
    },
    state: () => state,
    pending: (max) => outbox.slice(0, Math.max(0, Math.min(max, 1000))),
    ack(n) {
      const i = outbox.findIndex((e) => e.seq === n);
      if (i !== 0) throw new PhysicsError("OUTBOX_ORDER", `ack ${n} out of order (head is ${outbox[0]?.seq ?? "empty"})`);
      outbox.shift();
    },
  };
}

// ---- approval state machine ----

export type ApprovalState = "draft" | "pending" | "approved" | "rejected" | "cancelled";
export type ApprovalAction = "submit" | "approve" | "reject" | "cancel";
export interface Approval {
  readonly id: string;
  readonly requester: string;
  readonly amountMinor: number;
  /** Exactly what is being approved, e.g. a hash of the request: the approval is good for nothing else. */
  readonly subject: string;
  readonly state: ApprovalState;
  readonly approvers: readonly string[];
  readonly history: readonly { readonly from: ApprovalState; readonly to: ApprovalState; readonly actor: string; readonly action: ApprovalAction }[];
}
export interface ApprovalPolicy {
  /** Capability an approver must hold, e.g. "cafe-ops.approve". */
  readonly capability: string;
  /** Above this amount two distinct approvers are required. */
  readonly dualAboveMinor: number;
}
export interface ApprovalActor { readonly id: string; readonly can: (capability: string) => boolean }

export function newApproval(id: string, requester: string, amountMinor: number, subject: string): Approval {
  if (subject.length === 0) throw new PhysicsError("APPROVAL_SUBJECT", `approval ${id} must name what is being approved`);
  return { id, requester, amountMinor: minor(amountMinor, `approval ${id}`), subject, state: "draft", approvers: [], history: [] };
}

/** Call this right before acting on an approval: it throws unless exactly this amount and subject were approved. */
export function assertApproved(a: Approval, amountMinor: number, subject: string): void {
  if (a.state === "approved" && a.amountMinor === amountMinor && a.subject === subject) return;
  throw new PhysicsError("APPROVAL_STALE", `${a.id} (${a.state}) does not cover ${amountMinor} for ${subject}`);
}

const TERMINAL = new Set<ApprovalState>(["approved", "rejected", "cancelled"]);

export function transition(a: Approval, action: ApprovalAction, actor: ApprovalActor, policy: ApprovalPolicy): Approval {
  const refuse = (why: string): never => { throw new PhysicsError("APPROVAL_REFUSED", `${a.id}: ${action} by ${actor.id} refused: ${why}`); };
  if (TERMINAL.has(a.state)) return refuse(`${a.state} is final`);
  const step = (to: ApprovalState, approvers = a.approvers): Approval =>
    ({ ...a, state: to, approvers, history: [...a.history, { from: a.state, to, actor: actor.id, action }] });
  switch (action) {
    case "submit":
      if (a.state !== "draft") return refuse("only a draft can be submitted");
      if (actor.id !== a.requester) return refuse("only the requester submits");
      return step("pending");
    case "cancel":
      if (actor.id !== a.requester) return refuse("only the requester cancels");
      return step("cancelled");
    case "reject":
      if (a.state !== "pending") return refuse("only a pending request can be rejected");
      if (!actor.can(policy.capability)) return refuse(`missing capability ${policy.capability}`);
      return step("rejected");
    case "approve": {
      if (a.state !== "pending") return refuse("only a pending request can be approved");
      if (!actor.can(policy.capability)) return refuse(`missing capability ${policy.capability}`);
      if (actor.id === a.requester) return refuse("four-eyes: a requester cannot approve their own request");
      if (a.approvers.includes(actor.id)) return refuse("already approved by this actor");
      const approvers = [...a.approvers, actor.id];
      const needed = a.amountMinor > minor(policy.dualAboveMinor, "dualAboveMinor") ? 2 : 1; // a broken limit throws
      if (approvers.length >= needed) return step("approved", approvers);
      return { ...a, approvers, history: [...a.history, { from: a.state, to: a.state, actor: actor.id, action }] };
    }
    default:
      return refuse("unknown action");
  }
}
