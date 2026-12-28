// Door of the gates slice: the four structural gates, their options and the shared report shape. Import from here,
// never from a gate file directly.
export { checkOrphanMigrations, checkOrphanMigrationsAt } from './orphan-migrations-gate.ts';
export type { OrphanOptions } from './orphan-migrations-gate.ts';
export { checkSchemaKeyAlign, checkSchemaKeyAlignAt, schemaFacts } from './schema-key-align-gate.ts';
export type { SchemaAlignOptions, SchemaFacts } from './schema-key-align-gate.ts';
export { DEFAULT_SYSTEMD_OPTIONS, checkSystemdContract, checkSystemdContractAt, parseUnit } from './systemd-deploy-contract-gate.ts';
export type { SystemdOptions } from './systemd-deploy-contract-gate.ts';
export { checkRouteWire, checkRouteWireAt, clientCalls, manifestRoutes, normalizePath, routeWireOptions, serverRoutes } from './client-route-wire-gate.ts';
export type { ClientCall, Route, RouteWireOptions } from './client-route-wire-gate.ts';
export { formatReport, isRecord } from './shared.ts';
export type { GateReport } from './shared.ts';
export { extractStrings } from './ts-strings.ts';
