import { httpStatusOf, isAccessRefusal } from './refusal-guard.ts';

declare const intent: unique symbol;
export type IntentIdempotencyKey = string & { readonly [intent]: true };
export type CommandState = 'pending' | 'succeeded' | 'ambiguous' | 'auth-refused' | 'definitive-rejected';
export interface CommandInput {
  /** Stable account or session identifier. */
  readonly scope: string;
  readonly command: string;
  readonly version?: string | number;
  readonly payload: unknown;
}
export interface CommandAttempt {
  readonly key: IntentIdempotencyKey;
  readonly state: CommandState;
}
export interface CommandLedgerOptions {
  readonly mint?: () => string;
  /** If supplied, only these 409 codes confirm rejection. Other conflicts keep the original key. */
  readonly definitiveConflictCodes?: readonly string[];
}
export interface CommandLedger<T> {
  run(input: CommandInput, send: (attempt: CommandAttempt) => Promise<T>): Promise<T>;
  peek(input: CommandInput): CommandAttempt | undefined;
}

/** Canonical JSON for plain data. Reject lossy conversions that could merge different commands. */
export function canonicalCommandFingerprint(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, canonicalCommandFingerprint).join(',') + ']';
  if (typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('Command payload must be plain JSON data');
  }
  const fields = Object.keys(value).toSorted().map(key => JSON.stringify(key) + ':' + canonicalCommandFingerprint(Reflect.get(value, key)));
  return '{' + fields.join(',') + '}';
}

function failureState(error: unknown, codes?: readonly string[]): Exclude<CommandState, 'pending' | 'succeeded'> {
  if (isAccessRefusal(error)) return 'auth-refused';
  const status = httpStatusOf(error);
  if (status === 400 || status === 404 || status === 422) return 'definitive-rejected';
  if (status === 409) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (!codes || (typeof code === 'string' && codes.includes(code))) return 'definitive-rejected';
  }
  return 'ambiguous';
}

interface Entry<T> {
  readonly key: IntentIdempotencyKey;
  state: CommandState;
  flight?: Promise<T>;
}
const identity = ({ scope, command, version, payload }: CommandInput): string =>
  canonicalCommandFingerprint([scope, command, version ?? null, payload]);

/** Keep one ledger above component mounts. Send the key to a server that enforces idempotency. */
export function createCommandLedger<T = unknown>(options: CommandLedgerOptions = {}): CommandLedger<T> {
  const open = new Map<string, Entry<T>>();
  const mint = options.mint ?? (() => globalThis.crypto.randomUUID());
  return {
    peek: input => open.get(identity(input)),
    async run(input, send) {
      const id = identity(input);
      const entry: Entry<T> = open.get(id) ?? { key: mint() as IntentIdempotencyKey, state: 'pending' };
      if (entry.flight) return entry.flight;
      entry.state = 'pending';
      open.set(id, entry);
      // Publish the shared promise before invoking user code, including a synchronous throw or reentrant call.
      entry.flight = Promise.resolve().then(() => send(entry));
      try {
        const result = await entry.flight;
        entry.state = 'succeeded';
        return result;
      } catch (error) {
        entry.state = failureState(error, options.definitiveConflictCodes);
        throw error;
      } finally {
        delete entry.flight;
        if (entry.state === 'succeeded' || entry.state === 'definitive-rejected') open.delete(id);
      }
    },
  };
}
