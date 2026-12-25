// What a host may plug into shared blocks without editing their source: nine typed slots, checked once at boot. A slot that is missing,
// half filled in, misspelled or in conflict is a finding, and one finding is enough to refuse the whole registry. Nothing is defaulted
// quietly: a list left out is empty, and region, policy and discovery root must be said.
import { isAbsolute, relative, resolve, win32 } from 'node:path';
import { isRecord, unknownKeys, unreachable } from '../contract/contract.api.ts';

/** What a panel or an ask may depend on. Whatever a panel reads from here belongs in its cache key. */
export type SlotContext = Readonly<Record<string, unknown>>;

export interface AuthAppSlot {
  readonly id: string;
  /** The NAME of the environment variable that holds the app's public URL, never the URL. */
  readonly publicUrlEnv: string;
  /** May command-line tools sign in through this app? Left out means no. */
  readonly toolLogin?: boolean;
  /** Is this session still good? */
  readonly revalidate?: (sessionId: string) => Promise<boolean>;
  readonly onRevoke?: (sessionId: string) => Promise<void>;
}
export interface AtlasPanelSlot {
  readonly id: string;
  /** Where the host page puts it. */
  readonly mount: string;
  readonly render: (context: SlotContext) => unknown;
  /** Changes whenever the rendered panel would. Required: without it a page cache serves an old panel. */
  readonly cacheKey: (context: SlotContext) => string;
}
export interface AccessRow { readonly description: string; readonly defaultRoles: readonly string[] }
export interface AccessExtensionSlot extends AccessRow {
  /** `area.verb`, such as `reports.export`. */
  readonly cap: string;
  /** Says that replacing the base table's row for this capability is meant. */
  readonly override?: boolean;
}
/** Capability to its row. */
export type AccessTable = Readonly<Record<string, AccessRow>>;

export interface RoleAgentSlot {
  /** The `askProviders` id that answers for this role. */
  readonly provider: string;
  /** Under the host root. No role's directory may be, or sit inside, another's. */
  readonly directory: string;
}
export interface AskProviderSlot { readonly id: string; readonly ask: (prompt: string, context: SlotContext) => Promise<string> }
/** Whole numbers above zero; money in minor units. */
export interface AgentBudgetSlot { readonly maxTurns: number; readonly dailyCostMinor: number }

export interface ErpColumn { readonly table: string; readonly column: string; readonly action: 'read' | 'write' }
export interface PolicyHooksSlot {
  readonly seedAllowed: (context: SlotContext) => boolean;
  readonly demoAllowed: (context: SlotContext) => boolean;
  readonly erpColumnPolicy: (column: ErpColumn, context: SlotContext) => boolean;
}
export type PolicyQuestion = { readonly kind: 'seed' | 'demo' } | ({ readonly kind: 'erp-column' } & ErpColumn);

export interface RegionConfigSlot {
  /** A BCP 47 tag this runtime has data for, such as `en-GB`. */
  readonly locale: string;
  /** An IANA name, such as `Europe/Paris`. */
  readonly timeZone: string;
  /** ISO 4217, such as `EUR`. */
  readonly currency: string;
  readonly localeStorageKey: string;
  readonly thousandWord?: string;
}
export interface WebhookSlot {
  readonly id: string;
  readonly event: string;
  /** The payload field a receiver uses to drop a repeat. */
  readonly idempotencyKeyField: string;
  /** Sent alone, after a person says yes, or not at all. */
  readonly leash: Leash;
}
export const LEASHES = ['alone', 'asks', 'never'] as const;
export type Leash = (typeof LEASHES)[number];
export interface HostTestSuiteSlot {
  readonly id: string;
  /** What it drives: `http`, `mcp`, `webhook`, ... */
  readonly transport: string;
  /** Under the host root, outside every shared root. */
  readonly path: string;
}

export interface HostSlotsConfig {
  readonly authApps?: readonly AuthAppSlot[];
  readonly atlasPanels?: readonly AtlasPanelSlot[];
  readonly accessExtensions?: Readonly<Record<string, AccessExtensionSlot>>;
  /** By role. With askProviders and agentBudgets: all three or none. */
  readonly roleAgents?: Readonly<Record<string, RoleAgentSlot>>;
  readonly askProviders?: readonly AskProviderSlot[];
  /** By role. */
  readonly agentBudgets?: Readonly<Record<string, AgentBudgetSlot>>;
  readonly policyHooks: PolicyHooksSlot;
  readonly regionConfig: RegionConfigSlot;
  /** Where the host keeps its own blocks, relative to the host root. */
  readonly ownDiscoveryRoot: string;
  readonly webhooks?: readonly WebhookSlot[];
  readonly hostTestSuites?: readonly HostTestSuiteSlot[];
}
export interface HostSlotsOptions {
  /** Absolute. Needed before any slot may use an absolute path. */
  readonly hostRoot?: string;
  /** Shared block directories, relative to the host root, that a host test suite may not live in. */
  readonly sharedRoots?: readonly string[];
  /** The blocks' own capabilities, which accessExtensions add to. */
  readonly baseAccess?: AccessTable;
}
export interface HostSlotRegistry extends Required<HostSlotsConfig> {
  /** `baseAccess` with accessExtensions merged in. */
  readonly accessTable: AccessTable;
}

export type SlotFindingCode =
  | 'SLOT_MISSING' | 'SLOT_INVALID' | 'SLOT_UNKNOWN_KEY' | 'SLOT_DUPLICATE' | 'SLOT_PARTIAL' | 'SLOT_PATH_ESCAPE' | 'SLOT_NOT_ISOLATED';
export interface SlotFinding {
  readonly code: SlotFindingCode;
  /** Where, such as `webhooks[0].idempotencyKeyField`. */
  readonly path: string;
  readonly message: string;
}
export class SlotValidationError extends Error {
  override readonly name = 'SlotValidationError';
  readonly findings: readonly SlotFinding[];
  constructor(findings: readonly SlotFinding[]) {
    super(`host slots refused:\n${findings.map((f) => `  ${f.code} ${f.path}: ${f.message}`).join('\n')}`);
    this.findings = Object.freeze([...findings]);
  }
}

type Report = (code: SlotFindingCode, path: string, message: string) => void;
type Row = Readonly<Record<string, unknown>>;
/** Says what is wrong with a value, or null. */
type Check = (value: unknown) => string | null;
interface Fields { readonly required: Readonly<Record<string, Check>>; readonly optional?: Readonly<Record<string, Check>> }

const ID = /^[a-z][a-z0-9_-]*$/;
const CAP = /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_.-]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

const matches = (pattern: RegExp): Check => (v) => (typeof v === 'string' && pattern.test(v) ? null : `must match ${pattern.source}`);
const text: Check = (v) => (typeof v === 'string' && v.trim() !== '' ? null : 'must be a non-empty string');
const fn: Check = (v) => (typeof v === 'function' ? null : 'must be a function');
const flag: Check = (v) => (typeof v === 'boolean' ? null : 'must be true or false');
const count: Check = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? null : 'must be a whole number above zero');
const roles: Check = (v) => (Array.isArray(v) && v.length > 0 && v.every((r) => text(r) === null) ? null : 'must name at least one role');
const leash: Check = (v) => (LEASHES.some((l) => l === v) ? null : `must be one of ${LEASHES.join(', ')}`);

const accepts = (run: () => unknown): boolean => {
  try { return Boolean(run()); } catch (error) { if (error instanceof RangeError) return false; throw error; }
};
// Intl quietly falls back to the machine's own locale for a well-formed tag it does not know, so ask what it supports.
const locale: Check = (v) =>
  (typeof v === 'string' && accepts(() => Intl.DateTimeFormat.supportedLocalesOf(v).length > 0) ? null : 'must be a locale this runtime supports');
const timeZone: Check = (v) =>
  (typeof v === 'string' && accepts(() => new Intl.DateTimeFormat('en', { timeZone: v })) ? null : 'must be an IANA time zone');
const currency: Check = (v) =>
  (typeof v === 'string' && Intl.supportedValuesOf('currency').includes(v) ? null : 'must be an ISO 4217 code');

const AUTH_APP: Fields = { required: { id: matches(ID), publicUrlEnv: matches(ENV_NAME) }, optional: { toolLogin: flag, revalidate: fn, onRevoke: fn } };
const PANEL: Fields = { required: { id: matches(ID), mount: text, render: fn, cacheKey: fn } };
const ACCESS: Fields = { required: { cap: matches(CAP), description: text, defaultRoles: roles }, optional: { override: flag } };
const ROLE_AGENT: Fields = { required: { provider: matches(ID), directory: text } };
const PROVIDER: Fields = { required: { id: matches(ID), ask: fn } };
const BUDGET: Fields = { required: { maxTurns: count, dailyCostMinor: count } };
const POLICY: Fields = { required: { seedAllowed: fn, demoAllowed: fn, erpColumnPolicy: fn } };
const REGION: Fields = { required: { locale, timeZone, currency, localeStorageKey: text }, optional: { thousandWord: text } };
const WEBHOOK: Fields = { required: { id: matches(ID), event: text, idempotencyKeyField: text, leash } };
const SUITE: Fields = { required: { id: matches(ID), transport: text, path: text } };
const SLOTS = [
  'authApps', 'atlasPanels', 'accessExtensions', 'roleAgents', 'askProviders', 'agentBudgets', 'policyHooks', 'regionConfig',
  'ownDiscoveryRoot', 'webhooks', 'hostTestSuites',
] as const satisfies readonly (keyof HostSlotsConfig)[];

/** A literal, not a class instance: the registry freezes a copy, and a copy would lose what an instance inherits. */
const isPlain = (v: unknown): v is Row => isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

function checkRow(row: unknown, path: string, { required, optional = {} }: Fields, report: Report): Row | null {
  if (!isPlain(row)) {
    report(row === undefined ? 'SLOT_MISSING' : 'SLOT_INVALID', path, 'must be a plain object');
    return null;
  }
  for (const [key, check] of Object.entries(required)) {
    const wrong = check(row[key]);
    if (wrong) report(row[key] === undefined ? 'SLOT_MISSING' : 'SLOT_INVALID', `${path}.${key}`, wrong);
  }
  for (const [key, check] of Object.entries(optional)) {
    const wrong = row[key] === undefined ? null : check(row[key]);
    if (wrong) report('SLOT_INVALID', `${path}.${key}`, wrong);
  }
  for (const key of unknownKeys(row, [...Object.keys(required), ...Object.keys(optional)])) {
    report('SLOT_UNKNOWN_KEY', `${path}.${key}`, 'is not a field of this slot');
  }
  return row;
}

/** The rows of a list slot, each `id` used once. */
function checkList(list: unknown, path: string, fields: Fields, report: Report): Row[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { report('SLOT_INVALID', path, 'must be a list'); return []; }
  const ids = new Set<unknown>();
  return Array.from(list, (item: unknown, i) => {
    const row = checkRow(item, `${path}[${i}]`, fields, report);
    if (row && typeof row['id'] === 'string' && ids.has(row['id'])) report('SLOT_DUPLICATE', `${path}[${i}].id`, `${row['id']} is used twice`);
    ids.add(row?.['id']);
    return row ?? {};
  });
}

/** The rows of a slot keyed by name. */
function checkMap(map: unknown, path: string, fields: Fields, report: Report): [key: string, row: Row][] {
  if (map === undefined) return [];
  if (!isPlain(map)) { report('SLOT_INVALID', path, 'must be a plain object'); return []; }
  return Object.entries(map).map(([key, item]) => {
    const wrong = matches(ID)(key);
    if (wrong) report('SLOT_INVALID', `${path}.${key}`, `the key ${wrong}`);
    return [key, checkRow(item, `${path}.${key}`, fields, report) ?? {}];
  });
}

const isInside = (parent: string, child: string): boolean => {
  const way = relative(parent, child);
  return way === '' || (!isAbsolute(way) && way.split(/[\\/]/)[0] !== '..');
};

/** The place a slot's path names, or null and a finding. By spelling only: it does not follow links on the disk. */
function placeOf(path: unknown, where: string, hostRoot: string | undefined, report: Report): string | null {
  if (path === undefined) { report('SLOT_MISSING', where, 'must be a path under the host root'); return null; }
  if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) { report('SLOT_INVALID', where, 'must be a non-empty path'); return null; }
  const base = resolve(hostRoot ?? '/');
  const outside = isAbsolute(path)
    ? hostRoot === undefined || !isInside(base, resolve(path))
    : win32.isAbsolute(path) || /^[A-Za-z]:/.test(path); // another system's absolute path, which this one would read as relative
  if (outside || path.split(/[\\/]/).includes('..')) {
    report('SLOT_PATH_ESCAPE', where, `${JSON.stringify(path)} leaves the host root`);
    return null;
  }
  return resolve(base, path);
}

function checkAccess(base: AccessTable, extensions: unknown, report: Report): void {
  const claimed = new Map<string, string>();
  for (const [key, row] of checkMap(extensions, 'accessExtensions', ACCESS, report)) {
    const cap = row['cap'], path = `accessExtensions.${key}.cap`;
    if (typeof cap !== 'string') continue;
    const other = claimed.get(cap);
    if (other !== undefined) report('SLOT_DUPLICATE', path, `${cap} is already added by ${other}`);
    else if (Object.hasOwn(base, cap) && row['override'] !== true) {
      report('SLOT_DUPLICATE', path, `${cap} is in the base table: say override: true if replacing it is meant`);
    }
    claimed.set(cap, key);
  }
}

function checkAgents(config: Row, hostRoot: string | undefined, report: Report): void {
  const agents = checkMap(config['roleAgents'], 'roleAgents', ROLE_AGENT, report);
  const providers = checkList(config['askProviders'], 'askProviders', PROVIDER, report);
  const budgets = checkMap(config['agentBudgets'], 'agentBudgets', BUDGET, report);
  const sizes = Object.entries({ roleAgents: agents.length, askProviders: providers.length, agentBudgets: budgets.length });
  if (sizes.every(([, n]) => n === 0)) return;
  for (const [slot, n] of sizes) if (n === 0) report('SLOT_PARTIAL', slot, 'roleAgents, askProviders and agentBudgets come together: all three or none');

  const ids = new Set(providers.map((p) => p['id']));
  const funded = new Set(budgets.map(([key]) => key));
  const configured = new Set(agents.map(([key]) => key));
  const places: { role: string; at: string }[] = [];
  for (const [role, agent] of agents) {
    if (!ids.has(agent['provider'])) report('SLOT_PARTIAL', `roleAgents.${role}.provider`, 'names no askProviders id');
    if (!funded.has(role)) report('SLOT_PARTIAL', `agentBudgets.${role}`, 'this role has an agent and no budget');
    if (text(agent['directory']) !== null) continue; // already a finding
    const at = placeOf(agent['directory'], `roleAgents.${role}.directory`, hostRoot, report);
    if (at === null) continue;
    const shared = places.find((p) => isInside(p.at, at) || isInside(at, p.at));
    if (shared) report('SLOT_NOT_ISOLATED', `roleAgents.${role}.directory`, `overlaps the directory of ${shared.role}`);
    places.push({ role, at });
  }
  for (const name of funded) if (!configured.has(name)) report('SLOT_PARTIAL', `roleAgents.${name}`, 'this role has a budget and no agent');
}

function checkSuites(suites: unknown, { hostRoot, sharedRoots = [] }: HostSlotsOptions, report: Report): void {
  const shared = sharedRoots.map((root) => placeOf(root, 'opts.sharedRoots', hostRoot, report));
  for (const [i, suite] of checkList(suites, 'hostTestSuites', SUITE, report).entries()) {
    if (text(suite['path']) !== null) continue; // already a finding
    const at = placeOf(suite['path'], `hostTestSuites[${i}].path`, hostRoot, report);
    if (at !== null && shared.some((root) => root !== null && isInside(root, at))) {
      report('SLOT_INVALID', `hostTestSuites[${i}].path`, 'is inside a shared block: a host keeps its suites in its own tree');
    }
  }
}

/** Everything wrong with a host's slots; empty means they may be used. Calls none of the host's functions. */
export function validateHostSlots(config: unknown, opts: HostSlotsOptions = {}): readonly SlotFinding[] {
  const findings: SlotFinding[] = [];
  const report: Report = (code, path, message) => { findings.push({ code, path, message }); };
  if (!isPlain(config)) return [{ code: 'SLOT_INVALID', path: 'config', message: 'must be a plain object' }];
  if (opts.hostRoot !== undefined && !isAbsolute(opts.hostRoot)) report('SLOT_INVALID', 'opts.hostRoot', 'must be an absolute path');
  for (const key of unknownKeys(config, SLOTS)) report('SLOT_UNKNOWN_KEY', key, 'is not a slot');
  checkList(config['authApps'], 'authApps', AUTH_APP, report);
  checkList(config['atlasPanels'], 'atlasPanels', PANEL, report);
  checkAccess(opts.baseAccess ?? {}, config['accessExtensions'], report);
  checkAgents(config, opts.hostRoot, report);
  checkRow(config['policyHooks'], 'policyHooks', POLICY, report);
  checkRow(config['regionConfig'], 'regionConfig', REGION, report);
  placeOf(config['ownDiscoveryRoot'], 'ownDiscoveryRoot', opts.hostRoot, report);
  checkList(config['webhooks'], 'webhooks', WEBHOOK, report);
  checkSuites(config['hostTestSuites'], opts, report);
  return findings;
}

/** A frozen copy of plain objects and lists, all the way down. Functions and anything else are kept as they are. */
function frozen<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map((v: unknown) => frozen(v))) as T;
  if (!isPlain(value)) return value;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, frozen(v)]))) as T;
}

/** `base` plus the host's capabilities, frozen. Throws SlotValidationError on a bad row, or a capability claimed twice without `override`. */
export function mergeAccessTable(base: AccessTable, extensions: Readonly<Record<string, AccessExtensionSlot>>): AccessTable {
  const findings: SlotFinding[] = [];
  checkAccess(base, extensions, (code, path, message) => { findings.push({ code, path, message }); });
  if (findings.length > 0) throw new SlotValidationError(findings);
  const added = Object.values(extensions).map(({ cap, description, defaultRoles }) => [cap, { description, defaultRoles }] as const);
  return frozen({ ...base, ...Object.fromEntries(added) });
}

/** The one place a host's slots become usable: a frozen registry, or a SlotValidationError that lists every finding. */
export function createSlotRegistry(config: HostSlotsConfig, opts: HostSlotsOptions = {}): HostSlotRegistry {
  const own = frozen(config); // copied first, so what is checked is what is used
  const findings = validateHostSlots(own, opts);
  if (findings.length > 0) throw new SlotValidationError(findings);
  const accessExtensions = own.accessExtensions ?? {};
  return frozen({
    authApps: own.authApps ?? [],
    atlasPanels: own.atlasPanels ?? [],
    accessExtensions,
    roleAgents: own.roleAgents ?? {},
    askProviders: own.askProviders ?? [],
    agentBudgets: own.agentBudgets ?? {},
    policyHooks: own.policyHooks,
    regionConfig: own.regionConfig,
    ownDiscoveryRoot: own.ownDiscoveryRoot,
    webhooks: own.webhooks ?? [],
    hostTestSuites: own.hostTestSuites ?? [],
    accessTable: mergeAccessTable(opts.baseAccess ?? {}, accessExtensions),
  });
}

/**
 * The one way to ask a host policy, for the write path and the UI alike: there is no argument that says who is asking, so the two cannot
 * get different rules. Only a plain `true` allows. A hook that throws throws here too, so the action does not happen.
 */
export function evaluatePolicy(hooks: PolicyHooksSlot, question: PolicyQuestion, context: SlotContext = {}): boolean {
  const ask = (): unknown => {
    switch (question.kind) {
      case 'seed': return hooks.seedAllowed(context);
      case 'demo': return hooks.demoAllowed(context);
      case 'erp-column': return hooks.erpColumnPolicy({ table: question.table, column: question.column, action: question.action }, context);
      default: return unreachable(question, 'policy question');
    }
  };
  return ask() === true; // an async hook returns a promise, which is truthy
}
