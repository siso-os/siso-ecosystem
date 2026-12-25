// Host extension slots: one good config passes, and each planted mistake is refused by name, in the finding and at boot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSlotRegistry, evaluatePolicy, mergeAccessTable, SlotValidationError, validateHostSlots } from './extension-slots.ts';
import type { HostSlotsConfig, HostSlotsOptions, PolicyHooksSlot, SlotFindingCode } from './extension-slots.ts';

const policyHooks: PolicyHooksSlot = {
  seedAllowed: (c) => c['env'] === 'dev',
  demoAllowed: () => false,
  erpColumnPolicy: ({ column, action }) => action === 'read' || column !== 'cost',
};
const good = {
  authApps: [{ id: 'portal', publicUrlEnv: 'PORTAL_URL', toolLogin: true, revalidate: async () => true }],
  atlasPanels: [{ id: 'sales', mount: 'home', render: () => 'panel', cacheKey: () => 'v1' }],
  accessExtensions: { export: { cap: 'reports.export', description: 'Export a report', defaultRoles: ['analyst'] } },
  roleAgents: { sales: { provider: 'local', directory: 'agents/sales' }, support: { provider: 'local', directory: 'agents/support' } },
  askProviders: [{ id: 'local', ask: async () => 'answer' }],
  agentBudgets: { sales: { maxTurns: 10, dailyCostMinor: 500 }, support: { maxTurns: 5, dailyCostMinor: 200 } },
  policyHooks,
  regionConfig: { locale: 'fr-FR', timeZone: 'Europe/Paris', currency: 'EUR', localeStorageKey: 'app.locale' },
  ownDiscoveryRoot: 'own',
  webhooks: [{ id: 'paid', event: 'order.paid', idempotencyKeyField: 'eventId', leash: 'asks' }],
  hostTestSuites: [{ id: 'http', transport: 'http', path: 'tests/http' }],
} as const satisfies HostSlotsConfig;
const opts: HostSlotsOptions = {
  hostRoot: '/srv/host', sharedRoots: ['blocks'], baseAccess: { 'reports.view': { description: 'See reports', defaultRoles: ['viewer'] } },
};

const omit = <T>(row: T, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([k]) => k !== key));
/** The config is refused, both as findings and at boot, with exactly these findings. */
const refused = (config: unknown, ...want: `${SlotFindingCode} ${string}`[]): void => {
  assert.deepEqual(validateHostSlots(config, opts).map((f) => `${f.code} ${f.path}`), want);
  assert.throws(() => createSlotRegistry(config as HostSlotsConfig, opts), (e) => e instanceof SlotValidationError && e.findings.length === want.length);
};

test('a full config and a minimal one pass, and the registry is a frozen copy', () => {
  assert.deepEqual(validateHostSlots(good, opts), []);
  const webhooks = [...good.webhooks];
  const registry = createSlotRegistry({ ...good, webhooks }, opts);
  webhooks.pop();
  assert.equal(registry.webhooks.length, 1);
  assert.deepEqual(Object.keys(registry.accessTable), ['reports.view', 'reports.export']);
  for (const part of [registry, registry.webhooks, registry.webhooks[0], registry.regionConfig, registry.accessTable['reports.export']?.defaultRoles]) {
    assert.ok(Object.isFrozen(part));
  }
  const minimal = createSlotRegistry({ policyHooks, regionConfig: good.regionConfig, ownDiscoveryRoot: 'own' });
  assert.deepEqual([minimal.atlasPanels, minimal.roleAgents, minimal.accessTable], [[], {}, {}]);
});

test('authApps: the env field holds a variable name, not a URL, and ids are used once', () => {
  const [app] = good.authApps;
  refused({ ...good, authApps: [{ ...app, publicUrlEnv: 'https://portal.example' }] }, 'SLOT_INVALID authApps[0].publicUrlEnv');
  refused({ ...good, authApps: [app, app] }, 'SLOT_DUPLICATE authApps[1].id');
  refused({ ...good, authApps: [{ ...app, revalidate: true }] }, 'SLOT_INVALID authApps[0].revalidate');
});

test('atlasPanels: a panel without a cacheKey function is refused', () => {
  const [panel] = good.atlasPanels;
  refused({ ...good, atlasPanels: [omit(panel, 'cacheKey')] }, 'SLOT_MISSING atlasPanels[0].cacheKey');
  refused({ ...good, atlasPanels: [{ ...panel, cacheKey: 'v1' }] }, 'SLOT_INVALID atlasPanels[0].cacheKey');
});

test('accessExtensions: empty roles, a bad capability and one claimed twice are refused', () => {
  const row = good.accessExtensions.export;
  const access = (accessExtensions: Readonly<Record<string, unknown>>) => ({ ...good, accessExtensions });
  refused(access({ export: { ...row, defaultRoles: [] } }), 'SLOT_INVALID accessExtensions.export.defaultRoles');
  refused(access({ export: omit(row, 'defaultRoles') }), 'SLOT_MISSING accessExtensions.export.defaultRoles');
  refused(access({ export: { ...row, cap: 'export' } }), 'SLOT_INVALID accessExtensions.export.cap');
  refused(access({ a: row, b: row }), 'SLOT_DUPLICATE accessExtensions.b.cap');
  refused(access({ a: { ...row, override: true }, b: { ...row, override: true } }), 'SLOT_DUPLICATE accessExtensions.b.cap');
  refused(access({ view: { ...row, cap: 'reports.view' } }), 'SLOT_DUPLICATE accessExtensions.view.cap');
});

test('mergeAccessTable replaces a base row only with override: true', () => {
  const base = { 'reports.view': { description: 'See reports', defaultRoles: ['viewer'] } };
  const view = { cap: 'reports.view', description: 'See all', defaultRoles: ['lead'] };
  assert.throws(() => mergeAccessTable(base, { view }), SlotValidationError);
  assert.deepEqual(mergeAccessTable(base, { view: { ...view, override: true } }), { 'reports.view': { description: 'See all', defaultRoles: ['lead'] } });
  assert.deepEqual(base['reports.view'].defaultRoles, ['viewer']);
});

test('roleAgents, askProviders and agentBudgets: all three or none, and they must agree', () => {
  refused(omit(good, 'agentBudgets'), 'SLOT_PARTIAL agentBudgets', 'SLOT_PARTIAL agentBudgets.sales', 'SLOT_PARTIAL agentBudgets.support');
  refused({ ...omit(good, 'roleAgents'), agentBudgets: {} }, 'SLOT_PARTIAL roleAgents', 'SLOT_PARTIAL agentBudgets');
  refused({ ...good, agentBudgets: omit(good.agentBudgets, 'sales') }, 'SLOT_PARTIAL agentBudgets.sales');
  refused({ ...good, roleAgents: omit(good.roleAgents, 'sales') }, 'SLOT_PARTIAL roleAgents.sales');
  refused({ ...good, askProviders: [{ ...good.askProviders[0], id: 'other' }] },
    'SLOT_PARTIAL roleAgents.sales.provider', 'SLOT_PARTIAL roleAgents.support.provider');
  const badBudget = JSON.parse('{"maxTurns":0,"dailyCostMinor":0.5}') as Record<string, unknown>;
  refused({ ...good, agentBudgets: { ...good.agentBudgets, sales: badBudget } },
    'SLOT_INVALID agentBudgets.sales.maxTurns', 'SLOT_INVALID agentBudgets.sales.dailyCostMinor');
});

test('roleAgents: each role needs a directory no other role can reach', () => {
  const support = (directory: string) => ({ ...good, roleAgents: { ...good.roleAgents, support: { provider: 'local', directory } } });
  for (const directory of ['agents/sales', './agents//sales/', 'agents/sales/notes', 'agents', '.']) {
    refused(support(directory), 'SLOT_NOT_ISOLATED roleAgents.support.directory');
  }
  refused(support('../elsewhere'), 'SLOT_PATH_ESCAPE roleAgents.support.directory');
  refused({ ...good, roleAgents: { ...good.roleAgents, support: { provider: 'local' } } }, 'SLOT_MISSING roleAgents.support.directory');
  assert.deepEqual(validateHostSlots(support('agents/sales-eu'), opts), []);
});

test('policyHooks: all three are needed, and only a plain true allows', async () => {
  refused(omit(good, 'policyHooks'), 'SLOT_MISSING policyHooks');
  refused({ ...good, policyHooks: omit(policyHooks, 'demoAllowed') }, 'SLOT_MISSING policyHooks.demoAllowed');
  const { policyHooks: hooks } = createSlotRegistry(good, opts);
  assert.equal(evaluatePolicy(hooks, { kind: 'seed' }, { env: 'dev' }), true);
  assert.equal(evaluatePolicy(hooks, { kind: 'seed' }), false);
  assert.equal(evaluatePolicy(hooks, { kind: 'demo' }), false);
  assert.equal(evaluatePolicy(hooks, { kind: 'erp-column', table: 'items', column: 'cost', action: 'read' }), true);
  assert.equal(evaluatePolicy(hooks, { kind: 'erp-column', table: 'items', column: 'cost', action: 'write' }), false);
  const late = Object.assign({ ...hooks }, { demoAllowed: async () => true });
  assert.equal(evaluatePolicy(late, { kind: 'demo' }), false);
  const broken: PolicyHooksSlot = { ...hooks, demoAllowed: () => { throw new Error('policy store is down'); } };
  assert.throws(() => evaluatePolicy(broken, { kind: 'demo' }), /policy store is down/);
});

test('regionConfig: left out, half given or unknown to the runtime is refused, never defaulted', () => {
  refused(omit(good, 'regionConfig'), 'SLOT_MISSING regionConfig');
  for (const key of ['locale', 'timeZone', 'currency', 'localeStorageKey']) {
    refused({ ...good, regionConfig: omit(good.regionConfig, key) }, `SLOT_MISSING regionConfig.${key}`);
  }
  const wrong = { locale: ['xx-XX', 'not a locale', ''], timeZone: ['Mars/Base', ''], currency: ['eur', 'ZZZ'], thousandWord: [''] };
  for (const [key, values] of Object.entries(wrong)) {
    for (const value of values) refused({ ...good, regionConfig: { ...good.regionConfig, [key]: value } }, `SLOT_INVALID regionConfig.${key}`);
  }
});

test('ownDiscoveryRoot: no way out of the host root', () => {
  for (const root of ['../own', 'own/../../x', 'own/..', '..\\own', '/etc', '/srv/host-other', 'C:\\own', 'C:own']) {
    refused({ ...good, ownDiscoveryRoot: root }, 'SLOT_PATH_ESCAPE ownDiscoveryRoot');
  }
  refused(omit(good, 'ownDiscoveryRoot'), 'SLOT_MISSING ownDiscoveryRoot');
  refused({ ...good, ownDiscoveryRoot: '' }, 'SLOT_INVALID ownDiscoveryRoot');
  assert.deepEqual(validateHostSlots({ ...good, ownDiscoveryRoot: '/srv/host/own' }, opts), []);
  const { baseAccess = {} } = opts;
  assert.deepEqual(validateHostSlots({ ...good, ownDiscoveryRoot: '/srv/host/own' }, { baseAccess }).map((f) => f.code), ['SLOT_PATH_ESCAPE']);
});

test('webhooks: each says which field drops a repeat, and how far it may act alone', () => {
  const [hook] = good.webhooks;
  refused({ ...good, webhooks: [omit(hook, 'idempotencyKeyField')] }, 'SLOT_MISSING webhooks[0].idempotencyKeyField');
  refused({ ...good, webhooks: [{ ...hook, idempotencyKeyField: ' ' }] }, 'SLOT_INVALID webhooks[0].idempotencyKeyField');
  refused({ ...good, webhooks: [{ ...hook, leash: 'always' }] }, 'SLOT_INVALID webhooks[0].leash');
});

test('hostTestSuites: a suite inside a shared block is refused', () => {
  const [suite] = good.hostTestSuites;
  refused({ ...good, hostTestSuites: [{ ...suite, path: 'blocks/chat/http.test.ts' }] }, 'SLOT_INVALID hostTestSuites[0].path');
  refused({ ...good, hostTestSuites: [omit(suite, 'path')] }, 'SLOT_MISSING hostTestSuites[0].path');
});

test('a misspelled slot or field, a class instance and a config that is not an object are refused', () => {
  refused({ ...good, webhook: [] }, 'SLOT_UNKNOWN_KEY webhook');
  refused({ ...good, webhooks: [{ ...good.webhooks[0], extraField: 3 }] }, 'SLOT_UNKNOWN_KEY webhooks[0].extraField');
  refused({ ...good, webhooks: {} }, 'SLOT_INVALID webhooks');
  class Hooks { seedAllowed(): boolean { return true; } }
  refused({ ...good, policyHooks: new Hooks() }, 'SLOT_INVALID policyHooks');
  for (const config of [null, undefined, [], 'x']) assert.equal(validateHostSlots(config).length, 1);
});
