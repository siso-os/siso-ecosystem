// Reference OSS Adapter: `crm` (Twenty AGPL-3.0 unmodified service over REST API) with twin -> live switch.
// Zero external dependencies; strict integer-minor-unit money (int-string+iso4217, read-only ledger sync).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson, sha256, textOf } from '../../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type CrmCapability = 'crm.read' | 'crm.write' | 'crm.export';
export type CrmErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'BAD_INPUT'
  | 'INVALID_TRANSITION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'TIMEOUT'
  | 'UPSTREAM'
  | 'MISCONFIGURED';

export const DEAL_STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'closed_won', 'closed_lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];

export const TERMINAL_DEAL_STAGES: readonly DealStage[] = ['closed_won', 'closed_lost'];

export const DEAL_TRANSITIONS: Readonly<Record<DealStage, readonly DealStage[]>> = {
  lead: ['qualified', 'closed_lost'],
  qualified: ['proposal', 'negotiation', 'closed_lost'],
  proposal: ['negotiation', 'closed_won', 'closed_lost'],
  negotiation: ['proposal', 'closed_won', 'closed_lost'],
  closed_won: [],
  closed_lost: [],
};

export const DEAL_MONEY_CONTRACT = {
  touchesMoney: true,
  unit: 'integer-minor',
  wire: 'int-string+iso4217',
  floatsAllowed: false,
  ledgerSync: 'read-only',
} as const;

export class CrmError extends Error {
  readonly code: CrmErrorCode;
  readonly status: number | null;
  constructor(code: CrmErrorCode, message: string, status: number | null = null) {
    super(`${code}: ${message}`);
    this.name = 'CrmError';
    this.code = code;
    this.status = status;
  }
}

export interface MoneyAmount {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface CrmCompany {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly industry: string | null;
  readonly city: string | null;
  readonly employeeCount: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertCompanyInput {
  readonly id?: string;
  readonly name: string;
  readonly domain?: string | null;
  readonly industry?: string | null;
  readonly city?: string | null;
  readonly employeeCount?: number | null;
}

export interface CrmPerson {
  readonly id: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone: string | null;
  readonly jobTitle: string | null;
  readonly companyId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertContactInput {
  readonly id?: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone?: string | null;
  readonly jobTitle?: string | null;
  readonly companyId?: string | null;
}

export interface CrmDeal {
  readonly id: string;
  readonly name: string;
  readonly companyId: string | null;
  readonly contactId: string | null;
  readonly stage: DealStage;
  readonly amount: MoneyAmount;
  readonly closeDate: string | null;
  readonly ledgerSync: 'read-only';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateDealInput {
  readonly id?: string;
  readonly name: string;
  readonly companyId?: string | null;
  readonly contactId?: string | null;
  readonly stage?: DealStage;
  readonly amount: MoneyAmount;
  readonly closeDate?: string | null;
}

export type ExportFormat = 'csv' | 'json';

export interface PipelineExportOptions {
  readonly format: ExportFormat;
  readonly stage?: DealStage;
  readonly companyId?: string;
}

export interface PipelineExport {
  readonly format: ExportFormat;
  readonly contentType: string;
  readonly rowCount: number;
  readonly ledgerSync: 'read-only';
  readonly totalsByCurrency: Readonly<Record<string, string>>;
  readonly body: string;
}

export type CrmOutboxTopic = 'crm.contact.created' | 'crm.contact.updated' | 'crm.deal.stage_changed';

export interface CrmOutboxEvent {
  readonly topic: CrmOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface CrmFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'crm';
  readonly syntheticOnly: true;
  readonly companies: readonly CrmCompany[];
  readonly contacts: readonly CrmPerson[];
  readonly deals: readonly CrmDeal[];
}

export interface CrmConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly timeoutMs?: number;
  readonly fixturePath?: string;
  readonly fixture?: CrmFixture;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: CrmOutboxEvent) => void;
}

export interface CrmPort {
  listCompanies(actor: ActorContext): Promise<readonly CrmCompany[]>;
  upsertCompany(actor: ActorContext, input: UpsertCompanyInput): Promise<CrmCompany>;
  listContacts(actor: ActorContext): Promise<readonly CrmPerson[]>;
  upsertContact(actor: ActorContext, input: UpsertContactInput, idempotencyKey: string): Promise<CrmPerson>;
  listDeals(actor: ActorContext, stage?: DealStage): Promise<readonly CrmDeal[]>;
  createDeal(actor: ActorContext, input: CreateDealInput, idempotencyKey: string): Promise<CrmDeal>;
  moveDealStage(actor: ActorContext, dealId: string, nextStage: DealStage, idempotencyKey: string): Promise<CrmDeal>;
  exportPipeline(actor: ActorContext, options: PipelineExportOptions): Promise<PipelineExport>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TWIN_ISO = '2026-12-10T09:00:00Z';
const INT_MINOR_RE = /^(?:0|[1-9]\d*)$/;
const ISO_4217_RE = /^[A-Z]{3}$/;
const ISO_CURRENCIES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CSV_FORMULA_RE = /^(?:[\t\r\u00a0]|[ \n\f\v]*[=+\-@])/;
const DEFAULT_FIXTURE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'crm', 'fixture.json');

const STAGE_SET: ReadonlySet<string> = new Set<string>(DEAL_STAGES);
const TERMINAL_SET: ReadonlySet<string> = new Set<string>(TERMINAL_DEAL_STAGES);

function requireCap(actor: ActorContext, cap: CrmCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new CrmError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

export function isTerminalDealStage(stage: DealStage): boolean {
  return TERMINAL_SET.has(stage);
}

export function canTransitionDealStage(from: DealStage, to: DealStage): boolean {
  if (isTerminalDealStage(from)) return false;
  return DEAL_TRANSITIONS[from].includes(to);
}

function assertStage(value: unknown, fieldName: string): DealStage {
  if (typeof value !== 'string' || !STAGE_SET.has(value)) {
    throw new CrmError('BAD_INPUT', `${fieldName} must be one of ${DEAL_STAGES.join(', ')}.`);
  }
  return value as DealStage;
}

function assertNonEmpty(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CrmError('BAD_INPUT', `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalText(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new CrmError('BAD_INPUT', `${fieldName} must be a string or null.`);
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function assertOptionalEmail(value: unknown): string {
  const email = assertNonEmpty(value, 'email').toLowerCase();
  if (!EMAIL_RE.test(email)) throw new CrmError('BAD_INPUT', `invalid email "${email}".`);
  return email;
}

function assertCloseDate(value: unknown): string | null {
  const text = optionalText(value, 'closeDate');
  if (text === null) return null;
  if (!DATE_RE.test(text)) throw new CrmError('BAD_INPUT', 'closeDate must use YYYY-MM-DD format.');
  return text;
}

function assertEmployeeCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new CrmError('BAD_INPUT', 'employeeCount must be a non-negative safe integer or null.');
  }
  return value;
}

function assertIdempotencyKey(key: string): string {
  if (typeof key !== 'string' || !IDEM_KEY_RE.test(key)) {
    throw new CrmError('BAD_INPUT', 'idempotencyKey must be 1..128 characters of [A-Za-z0-9._:-].');
  }
  return key;
}

function assertTimeoutMs(value: number | undefined): number {
  const ms = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new CrmError('MISCONFIGURED', `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
  }
  return ms;
}

/** Strict integer-minor-unit validator (`int-string+iso4217`, floats and raw numbers refused). */
export function parseMoneyAmount(raw: unknown): MoneyAmount {
  if (!isRecord(raw)) {
    throw new CrmError('BAD_INPUT', 'amount must be an object with { amountMinor, currency }.');
  }
  const minor = raw['amountMinor'];
  if (typeof minor !== 'string') {
    throw new CrmError('BAD_INPUT', `amountMinor must be an integer string (got ${typeof minor}); floats and numbers are refused.`);
  }
  if (!INT_MINOR_RE.test(minor)) {
    throw new CrmError('BAD_INPUT', `amountMinor "${minor}" must be a non-negative integer minor-unit string with no decimals.`);
  }
  const currency = raw['currency'];
  if (typeof currency !== 'string' || !ISO_4217_RE.test(currency) || !ISO_CURRENCIES.has(currency)) {
    throw new CrmError('BAD_INPUT', `currency "${textOf(currency)}" must be a valid uppercase ISO-4217 code.`);
  }
  return { amountMinor: minor, currency };
}

/** Neutralize spreadsheet formula injection (CWE-1236) and apply RFC 4180 quoting. */
export function escapeCsvCell(value: string): string {
  const safe = CSV_FORMULA_RE.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function computeTotalsByCurrency(deals: readonly CrmDeal[]): Readonly<Record<string, string>> {
  const sums = new Map<string, bigint>();
  for (const deal of deals) {
    const prev = sums.get(deal.amount.currency) ?? 0n;
    sums.set(deal.amount.currency, prev + BigInt(deal.amount.amountMinor));
  }
  const out: Record<string, string> = {};
  for (const cur of [...sums.keys()].toSorted()) {
    out[cur] = (sums.get(cur) ?? 0n).toString();
  }
  return out;
}

function buildPipelineExport(
  deals: readonly CrmDeal[],
  companies: readonly CrmCompany[],
  contacts: readonly CrmPerson[],
  options: PipelineExportOptions,
): PipelineExport {
  const stageFilter = options.stage !== undefined ? assertStage(options.stage, 'stage') : undefined;
  const companyFilter = options.companyId !== undefined ? assertNonEmpty(options.companyId, 'companyId') : undefined;
  const companyNames = new Map(companies.map((c) => [c.id, c.name]));
  const contactEmails = new Map(contacts.map((p) => [p.id, p.email]));
  const filtered = deals.filter((d) =>
    (stageFilter === undefined || d.stage === stageFilter) &&
    (companyFilter === undefined || d.companyId === companyFilter),
  );
  const totalsByCurrency = computeTotalsByCurrency(filtered);

  if (options.format === 'json') {
    const payload = {
      schema: 'siso.crm-pipeline-export/1',
      ledgerSync: 'read-only',
      rowCount: filtered.length,
      totalsByCurrency,
      deals: filtered.map((d) => ({
        ...d,
        companyName: d.companyId !== null ? (companyNames.get(d.companyId) ?? null) : null,
        contactEmail: d.contactId !== null ? (contactEmails.get(d.contactId) ?? null) : null,
      })),
    };
    return {
      format: 'json',
      contentType: 'application/json; charset=utf-8',
      rowCount: filtered.length,
      ledgerSync: 'read-only',
      totalsByCurrency,
      body: JSON.stringify(payload, null, 2),
    };
  }

  if (options.format !== 'csv') {
    throw new CrmError('BAD_INPUT', 'export format must be "csv" or "json".');
  }

  const header = ['id', 'name', 'companyId', 'companyName', 'contactId', 'contactEmail', 'stage', 'amountMinor', 'currency', 'closeDate', 'ledgerSync'];
  const rows = [header.join(',')];
  for (const d of filtered) {
    const cName = d.companyId !== null ? (companyNames.get(d.companyId) ?? '') : '';
    const pEmail = d.contactId !== null ? (contactEmails.get(d.contactId) ?? '') : '';
    rows.push([
      d.id, d.name, d.companyId ?? '', cName, d.contactId ?? '', pEmail,
      d.stage, d.amount.amountMinor, d.amount.currency, d.closeDate ?? '', d.ledgerSync,
    ].map((cell) => escapeCsvCell(cell)).join(','));
  }
  return {
    format: 'csv',
    contentType: 'text/csv; charset=utf-8',
    rowCount: filtered.length,
    ledgerSync: 'read-only',
    totalsByCurrency,
    body: `${rows.join('\n')}\n`,
  };
}

// ---- idempotency ledger (shared across twin and live) ----

interface IdemEntry<T> {
  readonly fingerprint: string;
  readonly result: Promise<T>;
}

function createIdempotencyStore() {
  const entries = new Map<string, IdemEntry<unknown>>();
  return {
    run<T>(scope: string, key: string, fingerprint: string, execute: () => Promise<T>): Promise<T> {
      const slot = `${scope}:${key}`;
      const prior = entries.get(slot);
      if (prior !== undefined) {
        if (prior.fingerprint !== fingerprint) {
          return Promise.reject(new CrmError('IDEMPOTENCY_CONFLICT', `key "${key}" was already used with a different ${scope} payload.`));
        }
        return prior.result as Promise<T>;
      }
      const result = Promise.resolve().then(execute).catch((err: unknown) => {
        entries.delete(slot);
        throw err;
      });
      entries.set(slot, { fingerprint, result });
      return result;
    },
  };
}

function fingerprintPayload(value: Readonly<Record<string, string | number | null>>): string {
  const sorted: Record<string, string | number | null> = {};
  for (const key of Object.keys(value).toSorted()) {
    sorted[key] = value[key] ?? null;
  }
  return sha256(JSON.stringify(sorted));
}

// ---- strict boundary decoders (shared by fixture loader and Twenty REST live mode) ----

function decodeCompany(raw: unknown): CrmCompany {
  if (!isRecord(raw)) throw new CrmError('BAD_INPUT', 'company record must be an object.');
  const domainField = raw['domain'] ?? (isRecord(raw['domainName']) ? raw['domainName']['primaryLinkUrl'] : undefined);
  const createdAt = optionalText(raw['createdAt'], 'createdAt') ?? DEFAULT_TWIN_ISO;
  const updatedAt = optionalText(raw['updatedAt'], 'updatedAt') ?? createdAt;
  return {
    id: assertNonEmpty(raw['id'], 'company.id'),
    name: assertNonEmpty(raw['name'], 'company.name'),
    domain: optionalText(domainField, 'company.domain'),
    industry: optionalText(raw['industry'], 'company.industry'),
    city: optionalText(raw['city'], 'company.city'),
    employeeCount: assertEmployeeCount(raw['employeeCount']),
    createdAt,
    updatedAt,
  };
}

function decodePerson(raw: unknown): CrmPerson {
  if (!isRecord(raw)) throw new CrmError('BAD_INPUT', 'contact record must be an object.');
  const nameObj = isRecord(raw['name']) ? raw['name'] : undefined;
  const emailsObj = isRecord(raw['emails']) ? raw['emails'] : undefined;
  const phonesObj = isRecord(raw['phones']) ? raw['phones'] : undefined;
  const createdAt = optionalText(raw['createdAt'], 'createdAt') ?? DEFAULT_TWIN_ISO;
  const updatedAt = optionalText(raw['updatedAt'], 'updatedAt') ?? createdAt;
  return {
    id: assertNonEmpty(raw['id'], 'contact.id'),
    firstName: assertNonEmpty(raw['firstName'] ?? nameObj?.['firstName'], 'contact.firstName'),
    lastName: assertNonEmpty(raw['lastName'] ?? nameObj?.['lastName'], 'contact.lastName'),
    email: assertOptionalEmail(raw['email'] ?? emailsObj?.['primaryEmail']),
    phone: optionalText(raw['phone'] ?? phonesObj?.['primaryPhoneNumber'], 'contact.phone'),
    jobTitle: optionalText(raw['jobTitle'], 'contact.jobTitle'),
    companyId: optionalText(raw['companyId'], 'contact.companyId'),
    createdAt,
    updatedAt,
  };
}

function decodeDeal(raw: unknown): CrmDeal {
  if (!isRecord(raw)) throw new CrmError('BAD_INPUT', 'deal record must be an object.');
  const createdAt = optionalText(raw['createdAt'], 'createdAt') ?? DEFAULT_TWIN_ISO;
  const updatedAt = optionalText(raw['updatedAt'], 'updatedAt') ?? createdAt;
  return {
    id: assertNonEmpty(raw['id'], 'deal.id'),
    name: assertNonEmpty(raw['name'], 'deal.name'),
    companyId: optionalText(raw['companyId'], 'deal.companyId'),
    contactId: optionalText(raw['contactId'] ?? raw['pointOfContactId'], 'deal.contactId'),
    stage: assertStage(raw['stage'], 'deal.stage'),
    amount: parseMoneyAmount(raw['amount']),
    closeDate: assertCloseDate(raw['closeDate']),
    ledgerSync: 'read-only',
    createdAt,
    updatedAt,
  };
}

function validateFixtureObject(raw: unknown): CrmFixture {
  if (!isRecord(raw)) throw new CrmError('BAD_INPUT', 'CRM fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1') {
    throw new CrmError('BAD_INPUT', 'CRM fixture schema must be "siso.twin-fixture/1".');
  }
  if (raw['block'] !== 'crm') {
    throw new CrmError('BAD_INPUT', 'CRM fixture block must be "crm".');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new CrmError('BAD_INPUT', 'CRM fixture must declare syntheticOnly: true.');
  }
  if (!Array.isArray(raw['companies']) || !Array.isArray(raw['contacts']) || !Array.isArray(raw['deals'])) {
    throw new CrmError('BAD_INPUT', 'CRM fixture must contain companies, contacts, and deals arrays.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'crm',
    syntheticOnly: true,
    companies: raw['companies'].map((item) => decodeCompany(item)),
    contacts: raw['contacts'].map((item) => decodePerson(item)),
    deals: raw['deals'].map((item) => decodeDeal(item)),
  };
}

/** Load and strictly validate the synthetic CRM twin fixture from disk. */
export function loadCrmFixture(fixturePath: string = DEFAULT_FIXTURE_PATH): CrmFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  return validateFixtureObject(raw);
}

// ---- input normalization helpers ----

interface NormalizedCompanyInput {
  readonly id: string | null;
  readonly name: string;
  readonly domain: string | null;
  readonly industry: string | null;
  readonly city: string | null;
  readonly employeeCount: number | null;
}

function normalizeCompanyInput(input: UpsertCompanyInput): NormalizedCompanyInput {
  return {
    id: optionalText(input.id, 'id'),
    name: assertNonEmpty(input.name, 'name'),
    domain: optionalText(input.domain, 'domain'),
    industry: optionalText(input.industry, 'industry'),
    city: optionalText(input.city, 'city'),
    employeeCount: assertEmployeeCount(input.employeeCount),
  };
}

interface NormalizedContactInput {
  readonly id: string | null;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone: string | null;
  readonly jobTitle: string | null;
  readonly companyId: string | null;
}

function normalizeContactInput(input: UpsertContactInput): NormalizedContactInput {
  return {
    id: optionalText(input.id, 'id'),
    firstName: assertNonEmpty(input.firstName, 'firstName'),
    lastName: assertNonEmpty(input.lastName, 'lastName'),
    email: assertOptionalEmail(input.email),
    phone: optionalText(input.phone, 'phone'),
    jobTitle: optionalText(input.jobTitle, 'jobTitle'),
    companyId: optionalText(input.companyId, 'companyId'),
  };
}

interface NormalizedDealInput {
  readonly id: string | null;
  readonly name: string;
  readonly companyId: string | null;
  readonly contactId: string | null;
  readonly stage: DealStage;
  readonly amount: MoneyAmount;
  readonly closeDate: string | null;
}

function normalizeDealInput(input: CreateDealInput): NormalizedDealInput {
  return {
    id: optionalText(input.id, 'id'),
    name: assertNonEmpty(input.name, 'name'),
    companyId: optionalText(input.companyId, 'companyId'),
    contactId: optionalText(input.contactId, 'contactId'),
    stage: input.stage === undefined ? 'lead' : assertStage(input.stage, 'stage'),
    amount: parseMoneyAmount(input.amount),
    closeDate: assertCloseDate(input.closeDate),
  };
}

function contactFingerprint(n: NormalizedContactInput): string {
  return fingerprintPayload({
    id: n.id,
    firstName: n.firstName,
    lastName: n.lastName,
    email: n.email,
    phone: n.phone,
    jobTitle: n.jobTitle,
    companyId: n.companyId,
  });
}

function dealFingerprint(n: NormalizedDealInput): string {
  return fingerprintPayload({
    id: n.id,
    name: n.name,
    companyId: n.companyId,
    contactId: n.contactId,
    stage: n.stage,
    amountMinor: n.amount.amountMinor,
    currency: n.amount.currency,
    closeDate: n.closeDate,
  });
}

// ---- twin implementation ----

/** Deterministic offline twin backed by `twins/crm/fixture.json` (100% synthetic, zero network). */
export function createCrmTwin(
  cfg: Pick<CrmConfig, 'fixture' | 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): CrmPort {
  const fixture = cfg.fixture !== undefined ? validateFixtureObject(cfg.fixture) : loadCrmFixture(cfg.fixturePath);
  const now = cfg.now ?? ((): string => DEFAULT_TWIN_ISO);
  const idem = createIdempotencyStore();
  const companies = new Map<string, CrmCompany>(fixture.companies.map((c) => [c.id, { ...c }]));
  const contacts = new Map<string, CrmPerson>(fixture.contacts.map((p) => [p.id, { ...p }]));
  const deals = new Map<string, CrmDeal>(fixture.deals.map((d) => [d.id, { ...d, amount: { ...d.amount } }]));
  let companySeq = companies.size + 1;
  let contactSeq = contacts.size + 1;
  let dealSeq = deals.size + 1;

  const findContactByEmail = (email: string): CrmPerson | undefined => {
    for (const p of contacts.values()) {
      if (p.email === email) return p;
    }
    return undefined;
  };

  return {
    async listCompanies(actor) {
      requireCap(actor, 'crm.read');
      return [...companies.values()].toSorted((a, b) => a.id.localeCompare(b.id));
    },
    async upsertCompany(actor, input) {
      requireCap(actor, 'crm.write');
      const norm = normalizeCompanyInput(input);
      const id = norm.id ?? `cmp-twin-${companySeq++}`;
      const existing = companies.get(id);
      const ts = now();
      const record: CrmCompany = {
        id,
        name: norm.name,
        domain: norm.domain,
        industry: norm.industry,
        city: norm.city,
        employeeCount: norm.employeeCount,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };
      companies.set(id, record);
      return record;
    },
    async listContacts(actor) {
      requireCap(actor, 'crm.read');
      return [...contacts.values()].toSorted((a, b) => a.id.localeCompare(b.id));
    },
    async upsertContact(actor, input, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const norm = normalizeContactInput(input);
      const fp = contactFingerprint(norm);
      return idem.run('contact.upsert', key, fp, async () => {
        if (norm.companyId !== null && !companies.has(norm.companyId)) {
          throw new CrmError('NOT_FOUND', `company "${norm.companyId}" does not exist.`);
        }
        const existing = norm.id !== null ? contacts.get(norm.id) : findContactByEmail(norm.email);
        const id = existing?.id ?? norm.id ?? `per-twin-${contactSeq++}`;
        const ts = now();
        const record: CrmPerson = {
          id,
          firstName: norm.firstName,
          lastName: norm.lastName,
          email: norm.email,
          phone: norm.phone,
          jobTitle: norm.jobTitle,
          companyId: norm.companyId,
          createdAt: existing?.createdAt ?? ts,
          updatedAt: ts,
        };
        contacts.set(id, record);
        const topic: CrmOutboxTopic = existing !== undefined ? 'crm.contact.updated' : 'crm.contact.created';
        cfg.onOutboxEvent?.({
          topic,
          idempotencyKey: key,
          payload: { contactId: record.id, companyId: record.companyId, email: record.email },
        });
        return record;
      });
    },
    async listDeals(actor, stage) {
      requireCap(actor, 'crm.read');
      const filter = stage !== undefined ? assertStage(stage, 'stage') : undefined;
      return [...deals.values()]
        .filter((d) => filter === undefined || d.stage === filter)
        .toSorted((a, b) => a.id.localeCompare(b.id));
    },
    async createDeal(actor, input, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const norm = normalizeDealInput(input);
      const fp = dealFingerprint(norm);
      return idem.run('deal.create', key, fp, async () => {
        if (norm.companyId !== null && !companies.has(norm.companyId)) {
          throw new CrmError('NOT_FOUND', `company "${norm.companyId}" does not exist.`);
        }
        if (norm.contactId !== null && !contacts.has(norm.contactId)) {
          throw new CrmError('NOT_FOUND', `contact "${norm.contactId}" does not exist.`);
        }
        const id = norm.id ?? `deal-twin-${dealSeq++}`;
        if (deals.has(id)) {
          throw new CrmError('BAD_INPUT', `deal "${id}" already exists.`);
        }
        const ts = now();
        const record: CrmDeal = {
          id,
          name: norm.name,
          companyId: norm.companyId,
          contactId: norm.contactId,
          stage: norm.stage,
          amount: norm.amount,
          closeDate: norm.closeDate,
          ledgerSync: 'read-only',
          createdAt: ts,
          updatedAt: ts,
        };
        deals.set(id, record);
        return record;
      });
    },
    async moveDealStage(actor, dealId, nextStage, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const id = assertNonEmpty(dealId, 'dealId');
      const target = assertStage(nextStage, 'nextStage');
      const fp = fingerprintPayload({ dealId: id, nextStage: target });
      return idem.run('deal.stage', key, fp, async () => {
        const current = deals.get(id);
        if (current === undefined) throw new CrmError('NOT_FOUND', `deal "${id}" does not exist.`);
        if (isTerminalDealStage(current.stage)) {
          throw new CrmError('INVALID_TRANSITION', `deal "${id}" is in terminal stage "${current.stage}".`);
        }
        if (!canTransitionDealStage(current.stage, target)) {
          throw new CrmError('INVALID_TRANSITION', `cannot move deal "${id}" from "${current.stage}" to "${target}".`);
        }
        const updated: CrmDeal = { ...current, stage: target, updatedAt: now() };
        deals.set(id, updated);
        cfg.onOutboxEvent?.({
          topic: 'crm.deal.stage_changed',
          idempotencyKey: key,
          payload: {
            dealId: updated.id,
            fromStage: current.stage,
            toStage: updated.stage,
            amountMinor: updated.amount.amountMinor,
            currency: updated.amount.currency,
          },
        });
        return updated;
      });
    },
    async exportPipeline(actor, options) {
      requireCap(actor, 'crm.export');
      return buildPipelineExport([...deals.values()], [...companies.values()], [...contacts.values()], options);
    },
  };
}

// ---- live Twenty REST adapter ----

function unwrapDataList(payload: unknown, keys: readonly string[]): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  const data = isRecord(payload['data']) ? payload['data'] : payload;
  for (const k of keys) {
    const candidate = data[k];
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function unwrapDataItem(payload: unknown, keys: readonly string[]): unknown {
  if (!isRecord(payload)) return payload;
  const data = isRecord(payload['data']) ? payload['data'] : payload;
  for (const k of keys) {
    if (k in data) return data[k];
  }
  return data;
}

function validateBaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim().replace(/\/+$/, '') ?? '';
  if (trimmed.length === 0) {
    throw new CrmError('MISCONFIGURED', 'live mode requires liveBaseUrl pointing to the Twenty CRM service.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CrmError('MISCONFIGURED', `invalid liveBaseUrl "${trimmed}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CrmError('MISCONFIGURED', `liveBaseUrl must use https or http (got ${parsed.protocol}).`);
  }
  return trimmed;
}

/** Unified adapter factory: flips seamlessly between offline synthetic twin and Twenty REST HTTP API. */
export function createCrmAdapter(cfg: CrmConfig): CrmPort {
  if (cfg.mode === 'twin') return createCrmTwin(cfg);
  const base = validateBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = assertTimeoutMs(cfg.timeoutMs);
  const token = cfg.apiTokenEnv !== undefined ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  const idem = createIdempotencyStore();

  const headers = (idempotencyKey?: string): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
    ...(idempotencyKey !== undefined ? { 'idempotency-key': idempotencyKey } : {}),
  });

  const requestJson = async (
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts: { readonly body?: unknown; readonly idempotencyKey?: string; readonly label: string },
  ): Promise<{ readonly status: number; readonly data: unknown }> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: headers(opts.idempotencyKey),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch (err: unknown) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CrmError('TIMEOUT', `${opts.label} timed out after ${timeoutMs}ms.`);
      }
      const detail = err instanceof Error ? err.message : 'network failure';
      throw new CrmError('UPSTREAM', `${opts.label} failed: ${detail}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new CrmError('UPSTREAM', `${opts.label} refused unexpected redirect (HTTP ${res.status}).`, res.status);
    }
    if (!res.ok) {
      await res.body?.cancel();
      const code: CrmErrorCode = res.status === 401 || res.status === 403
        ? 'DENIED'
        : res.status === 404
          ? 'NOT_FOUND'
          : res.status === 409
            ? 'IDEMPOTENCY_CONFLICT'
            : 'UPSTREAM';
      throw new CrmError(code, `${opts.label} failed with HTTP ${res.status}.`, res.status);
    }
    const text = await res.text();
    try {
      return { status: res.status, data: parseJson(text) };
    } catch {
      throw new CrmError('UPSTREAM', `${opts.label} returned invalid JSON.`);
    }
  };

  const fetchCompanies = async (): Promise<readonly CrmCompany[]> => {
    const res = await requestJson('GET', '/rest/companies', { label: 'listCompanies' });
    return unwrapDataList(res.data, ['companies']).map((item) => decodeCompany(item));
  };

  const fetchContacts = async (): Promise<readonly CrmPerson[]> => {
    const res = await requestJson('GET', '/rest/people', { label: 'listContacts' });
    return unwrapDataList(res.data, ['people', 'contacts']).map((item) => decodePerson(item));
  };

  const fetchDeals = async (stage?: DealStage): Promise<readonly CrmDeal[]> => {
    const filter = stage !== undefined ? assertStage(stage, 'stage') : undefined;
    const qs = filter !== undefined ? `?filter=${encodeURIComponent(`stage[eq]:${filter}`)}` : '';
    const res = await requestJson('GET', `/rest/opportunities${qs}`, { label: 'listDeals' });
    return unwrapDataList(res.data, ['opportunities', 'deals'])
      .map((item) => decodeDeal(item))
      .filter((d) => filter === undefined || d.stage === filter);
  };

  return {
    async listCompanies(actor) {
      requireCap(actor, 'crm.read');
      return fetchCompanies();
    },
    async upsertCompany(actor, input) {
      requireCap(actor, 'crm.write');
      const norm = normalizeCompanyInput(input);
      const body = {
        name: norm.name,
        domainName: norm.domain !== null ? { primaryLinkUrl: norm.domain } : null,
        industry: norm.industry,
        city: norm.city,
        employeeCount: norm.employeeCount,
      };
      const isUpdate = norm.id !== null;
      const path = isUpdate ? `/rest/companies/${encodeURIComponent(norm.id ?? '')}` : '/rest/companies';
      const res = await requestJson(isUpdate ? 'PATCH' : 'POST', path, { body, label: 'upsertCompany' });
      return decodeCompany(unwrapDataItem(res.data, ['updateCompany', 'createCompany', 'company']));
    },
    async listContacts(actor) {
      requireCap(actor, 'crm.read');
      return fetchContacts();
    },
    async upsertContact(actor, input, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const norm = normalizeContactInput(input);
      const fp = contactFingerprint(norm);
      return idem.run('contact.upsert', key, fp, async () => {
        const body = {
          name: { firstName: norm.firstName, lastName: norm.lastName },
          emails: { primaryEmail: norm.email },
          phones: norm.phone !== null ? { primaryPhoneNumber: norm.phone } : null,
          jobTitle: norm.jobTitle,
          companyId: norm.companyId,
        };
        const isUpdate = norm.id !== null;
        const path = isUpdate ? `/rest/people/${encodeURIComponent(norm.id ?? '')}` : '/rest/people';
        const res = await requestJson(isUpdate ? 'PATCH' : 'POST', path, {
          body, idempotencyKey: key, label: 'upsertContact',
        });
        const person = decodePerson(unwrapDataItem(res.data, ['updatePerson', 'createPerson', 'person', 'contact']));
        cfg.onOutboxEvent?.({
          topic: isUpdate ? 'crm.contact.updated' : 'crm.contact.created',
          idempotencyKey: key,
          payload: { contactId: person.id, companyId: person.companyId, email: person.email },
        });
        return person;
      });
    },
    async listDeals(actor, stage) {
      requireCap(actor, 'crm.read');
      return fetchDeals(stage);
    },
    async createDeal(actor, input, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const norm = normalizeDealInput(input);
      const fp = dealFingerprint(norm);
      return idem.run('deal.create', key, fp, async () => {
        const body = {
          ...(norm.id !== null ? { id: norm.id } : {}),
          name: norm.name,
          companyId: norm.companyId,
          pointOfContactId: norm.contactId,
          stage: norm.stage,
          amount: norm.amount,
          closeDate: norm.closeDate,
        };
        const res = await requestJson('POST', '/rest/opportunities', {
          body, idempotencyKey: key, label: 'createDeal',
        });
        return decodeDeal(unwrapDataItem(res.data, ['createOpportunity', 'opportunity', 'deal']));
      });
    },
    async moveDealStage(actor, dealId, nextStage, idempotencyKey) {
      requireCap(actor, 'crm.write');
      const key = assertIdempotencyKey(idempotencyKey);
      const id = assertNonEmpty(dealId, 'dealId');
      const target = assertStage(nextStage, 'nextStage');
      const fp = fingerprintPayload({ dealId: id, nextStage: target });
      return idem.run('deal.stage', key, fp, async () => {
        const currentRes = await requestJson('GET', `/rest/opportunities/${encodeURIComponent(id)}`, {
          label: 'getDeal',
        });
        const current = decodeDeal(unwrapDataItem(currentRes.data, ['opportunity', 'deal']));
        if (isTerminalDealStage(current.stage)) {
          throw new CrmError('INVALID_TRANSITION', `deal "${id}" is in terminal stage "${current.stage}".`);
        }
        if (!canTransitionDealStage(current.stage, target)) {
          throw new CrmError('INVALID_TRANSITION', `cannot move deal "${id}" from "${current.stage}" to "${target}".`);
        }
        const patchRes = await requestJson('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, {
          body: { stage: target },
          idempotencyKey: key,
          label: 'moveDealStage',
        });
        const updated = decodeDeal(unwrapDataItem(patchRes.data, ['updateOpportunity', 'opportunity', 'deal']));
        cfg.onOutboxEvent?.({
          topic: 'crm.deal.stage_changed',
          idempotencyKey: key,
          payload: {
            dealId: updated.id,
            fromStage: current.stage,
            toStage: updated.stage,
            amountMinor: updated.amount.amountMinor,
            currency: updated.amount.currency,
          },
        });
        return updated;
      });
    },
    async exportPipeline(actor, options) {
      requireCap(actor, 'crm.export');
      const [deals, companies, contacts] = await Promise.all([
        fetchDeals(options.stage),
        fetchCompanies(),
        fetchContacts(),
      ]);
      return buildPipelineExport(deals, companies, contacts, options);
    },
  };
}
