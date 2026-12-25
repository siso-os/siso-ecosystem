// SPDX-License-Identifier: MIT
// Door of the proved access policy: ask it here with `may`, or hold a Postgres table to it with `rlsSql`.
export { ACTIONS, may, policyTable, rlsSql, ROLES } from './policy-rls.ts';
export type { Access, Action, PolicyRow, RlsTable, Role } from './policy-rls.ts';
