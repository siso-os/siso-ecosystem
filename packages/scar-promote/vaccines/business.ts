import { createHash } from 'node:crypto';
import type { ScarVaccine } from './vaccine.ts';

const rules = [
  'same-sku-multiline-return-clawback', 'offset-clears-deposit', 'mixed-payment-drawer-cash-only',
  'opening-balance-before-day', 'non-ceo-floor-on-undo', 'void-clears-promise', 'seller-scoped-debt',
] as const;

export interface ReleaseRun {
  readonly rc: number;
  readonly passed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly workers: string;
  readonly required: readonly string[];
  readonly executed: readonly string[];
  readonly planned: readonly (readonly [string, string])[];
  readonly completed: readonly (readonly [string, string])[];
}

export function releasePassed(run: ReleaseRun): boolean {
  const done = new Set(run.completed.map(pair => JSON.stringify(pair)));
  return run.rc === 0 && run.failed === 0 && Number.isSafeInteger(run.passed) && run.passed > 0 &&
    /^[1-9]\d*$/.test(run.workers) && Number.isSafeInteger(Number(run.workers)) &&
    ['ops', 'vaccines', ...run.required].every(name => name.length > 0 && run.executed.includes(name)) &&
    run.planned.length > 0 && run.planned.every(pair => pair[0] && pair[1] && done.has(JSON.stringify(pair)));
}

interface Ledger {
  readonly earned: readonly bigint[];
  readonly quantity: bigint;
  readonly returns: readonly { readonly units: bigint; readonly reversed: readonly bigint[] }[];
  readonly opening: bigint;
  readonly days: readonly { readonly incoming: bigint; readonly outgoing: bigint; readonly closing: bigint }[];
}

function reconciles(book: Ledger): boolean {
  let used = 0n;
  let balance = book.opening;
  return book.quantity > 0n && book.earned.length > 0 && book.returns.every(row => {
    const previous = used;
    used += row.units;
    return row.units > 0n && used <= book.quantity && row.reversed.length === book.earned.length &&
      book.earned.every((amount, i) =>
        row.reversed[i] === amount * used / book.quantity - amount * previous / book.quantity);
  }) && book.days.length > 0 && book.days.every(day => {
    balance += day.incoming - day.outgoing;
    return day.closing === balance;
  });
}

function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface CacheEvidence {
  readonly events: readonly string[];
  readonly initialized: readonly string[];
  readonly closedOnError: readonly string[];
  readonly catalogs: readonly string[];
  readonly serializedPlan: string;
  readonly planHash: string;
  readonly outputs: Readonly<Record<string, Uint8Array>>;
  readonly stamp: Readonly<Record<string, string>>;
}

function safeCache(c: CacheEvidence): boolean {
  const publication = c.events.slice(c.events.indexOf('lock'));
  const files = Object.keys(c.outputs);
  return c.events.includes('park') && c.events.every((event, i) => event !== 'park' ||
    c.events.slice(Math.max(0, i - 2), i).join(' ') === 'ready-empty resets-active') &&
    c.initialized.length > 0 && c.initialized.every(pool => c.closedOnError.includes(pool)) &&
    ['pg_sequence', 'pg_rewrite', 'pg_db_role_setting'].every(name => c.catalogs.includes(name)) &&
    c.serializedPlan.length > 0 && c.planHash === digest(c.serializedPlan) &&
    /^lock invalidate (?:write )+publish unlock$/.test(publication.join(' ')) &&
    c.events.filter(e => e === 'lock').length === 1 && c.events.filter(e => e === 'write').length === files.length &&
    files.length > 0 && files.length === Object.keys(c.stamp).length &&
    Object.entries(c.outputs).every(([file, bytes]) => c.stamp[file] === digest(bytes));
}

export interface BusinessEvidence {
  readonly release: ReleaseRun;
  readonly ledger: Ledger;
  readonly cache: CacheEvidence;
  readonly retention: { readonly recent: number; readonly removed: number; readonly exit: number };
  readonly origin: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly links: Readonly<Record<string, string>>;
  readonly starts: readonly number[];
  readonly failures: readonly number[];
  readonly threshold: number;
  readonly halted: boolean;
  readonly polls: readonly { readonly timestamp: number; readonly id: string }[];
  readonly selected: string;
  readonly rejectedRenamedField: boolean;
  readonly briefingAgeHours: number;
  readonly briefingExit: number;
  readonly policies: readonly { readonly layer: string; readonly allowed: readonly string[]; readonly blocked: readonly string[] }[];
  readonly engine: string;
  readonly mutants: readonly { readonly id: string; readonly rule: string; readonly killed: boolean }[];
  readonly writes: readonly { readonly resource: string; readonly field: string; readonly writer: string; readonly operation: string }[];
}

const origin = 'https://localhost';
const policy = { allowed: ['localhost'], blocked: ['auth', 'token', 'sign-in'] };
const priceWrite = { resource: 'catalogue', field: 'price', writer: 'pricing', operation: 'update' };
const baseline: BusinessEvidence = {
  release: { rc: 0, passed: 3, skipped: 0, failed: 0, workers: '2',
    required: ['core', 'ops', 'vaccines'], executed: ['core', 'ops', 'vaccines'],
    planned: [['checkout', 'wide'], ['checkout', 'small']], completed: [['checkout', 'small'], ['checkout', 'wide']] },
  ledger: { earned: [2000n, 3000n], quantity: 6n,
    returns: [{ units: 1n, reversed: [333n, 500n] }, { units: 5n, reversed: [1667n, 2500n] }],
    opening: 2n ** 53n, days: [{ incoming: 1n, outgoing: 0n, closing: 2n ** 53n + 1n },
      { incoming: 0n, outgoing: 2n, closing: 2n ** 53n - 1n }] },
  cache: { events: ['await', 'ready-empty', 'resets-active', 'park', 'lock', 'invalidate', 'write', 'write', 'publish', 'unlock'],
    initialized: ['coordinator', 'seed'], closedOnError: ['seed', 'coordinator'],
    catalogs: ['pg_sequence', 'pg_rewrite', 'pg_db_role_setting'],
    serializedPlan: '["truncate"]', planHash: digest('["truncate"]'),
    outputs: { runner: Buffer.from('run'), suite: Buffer.from('test') }, stamp: { runner: digest('run'), suite: digest('test') } },
  retention: { recent: 4, removed: 0, exit: 0 },
  origin, settings: { PUBLIC_HOST: origin, APP_HOST_URL: origin, APP_PUBLIC_URL: origin },
  links: { chat: origin, invite: origin, report: origin, sso: origin },
  starts: [10, 20], failures: [11, 12, 20, 21], threshold: 2, halted: false,
  polls: [{ timestamp: 2, id: 'new' }, { timestamp: 1, id: 'old' }],
  selected: 'new', rejectedRenamedField: true, briefingAgeHours: 25, briefingExit: 1,
  policies: [{ layer: 'client', ...policy }, { layer: 'gateway', ...policy }],
  engine: 'postgres',
  mutants: Array.from({ length: 30 }, (_, i) => ({ id: String(i), rule: rules[i % rules.length] ?? rules[0], killed: true })),
  writes: [priceWrite],
};

function vaccine(id: string, invariant: string, fault: Partial<BusinessEvidence>,
  accepts: (state: BusinessEvidence) => boolean): ScarVaccine<BusinessEvidence> {
  return {
    id: 'VAC-' + id, scarOrigin: id, invariant,
    brokenFixture: { ...baseline, ...fault }, fixedFixture: baseline,
    check: state => ({ ok: accepts(state) }),
  };
}

function sameOrigin(value: string, expected: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && url.origin === expected;
}

export const businessVaccines: readonly ScarVaccine<BusinessEvidence>[] = [
  vaccine('BOS-012', 'Retention succeeds with nothing eligible to prune',
    { retention: { recent: 4, removed: 0, exit: 1 } },
    ({ retention: r }) => r.recent >= 4 && r.removed === 0 && r.exit === 0),
  vaccine('BOS-013', 'Outbound links and deploy settings agree with PUBLIC_HOST',
    { settings: { PUBLIC_HOST: origin, APP_PUBLIC_URL: 'https://other' } },
    s => s.settings['PUBLIC_HOST'] === s.origin &&
      Object.entries(s.settings).every(([key, value]) => !/_(HOST|PUBLIC)_URL$/.test(key) || sameOrigin(value, s.origin)) &&
      ['chat', 'invite', 'report', 'sso'].every(key => sameOrigin(s.links[key] ?? '', s.origin))),
  vaccine('BOS-014', 'Only failures after the latest clean start halt imports',
    { halted: true }, s => {
      const watermark = Math.max(...s.starts);
      return Number.isFinite(watermark) && Number.isInteger(s.threshold) && s.threshold > 0 &&
        s.halted === (s.failures.filter(t => t > watermark).length >= s.threshold);
    }),
  vaccine('BOS-015', 'Newest poll, strict schema, fresh briefing and two link gates',
    { selected: 'old' }, s => {
      const newest = s.polls.toSorted((a, b) => b.timestamp - a.timestamp)[0];
      return newest !== undefined && s.polls.every(p => Number.isFinite(p.timestamp) && typeof p.id === 'string' && p.id.length > 0) &&
        newest.id === s.selected &&
        s.rejectedRenamedField && s.briefingAgeHours > 24 && Number.isInteger(s.briefingExit) && s.briefingExit !== 0 && sameOrigin(s.origin, s.origin) &&
        ['client', 'gateway'].every(layer => s.policies.some(p => p.layer === layer &&
          p.allowed.includes(new URL(s.origin).hostname) && !p.allowed.includes('*') &&
          policy.blocked.every(path => p.blocked.includes(path))));
    }),
  vaccine('BOS-016', 'Real PostgreSQL kills thirty distinct mutants across seven ledger rules',
    { mutants: baseline.mutants.slice(1) },
    s => s.engine === 'postgres' && s.mutants.every(m => m.id && m.killed && rules.some(r => r === m.rule)) &&
      new Set(s.mutants.map(m => m.id)).size >= 30 && rules.every(r => s.mutants.some(m => m.rule === r))),
  vaccine('BOS-017', 'One writer per external field and no sheet-wide clears',
    { writes: [...baseline.writes, { ...priceWrite, writer: 'publisher' }] },
    s => {
      const owners = new Map<string, string>();
      return s.writes.length > 0 && s.writes.every(w => {
        const key = JSON.stringify([w.resource, w.field]);
        if (!w.resource || !w.writer || !w.field || w.field === '*' || !['update', 'append'].includes(w.operation)) return false;
        if (owners.has(key)) return owners.get(key) === w.writer;
        owners.set(key, w.writer);
        return true;
      });
    }),
  vaccine('BOS-018', 'Release verdict requires clean exit, valid workers, suite coverage and completed viewports',
    { release: { ...baseline.release, rc: 1, passed: 0, skipped: 171 } }, s => releasePassed(s.release)),
  vaccine('BOS-019', 'Per-line cumulative reversals and exact opening and daily balances',
    { ledger: { ...baseline.ledger, returns: [{ units: 6n, reversed: [6000n] }] } }, s => reconciles(s.ledger)),
  vaccine('BOS-020', 'Lease rechecks, error cleanup, reset fingerprints and serialized bundle publication',
    { cache: { ...baseline.cache, catalogs: [] } }, s => safeCache(s.cache)),
];
