// SPDX-License-Identifier: MIT
// One policy, answered twice. The proved core (packages/formal/policy-rls-core, as policy-rls.wasm) decides here, and `rlsSql` writes Postgres row
// policies out of the core's own answers: it asks for every combination there is, so the rule is not written a second time.
import { invariant } from './assert.ts';
import { lastingCore } from './money-rattle.ts';

/** In the order of the core's numbers. */
export const ROLES = ['reader', 'writer', 'approver', 'payer', 'admin'] as const;
export const ACTIONS = ['read', 'create', 'update', 'delete', 'approve', 'pay'] as const;
export type Role = (typeof ROLES)[number];
export type Action = (typeof ACTIONS)[number];

/** Who asks (`actor` of `home`, in this role), and the row: whose it is, of which tenant, and whether somebody approved it. */
export interface Access {
  readonly role: Role;
  readonly action: Action;
  readonly actor: string;
  readonly owner: string;
  readonly home: string;
  readonly tenant: string;
  readonly approved: boolean;
}
export interface PolicyRow {
  readonly role: Role;
  readonly action: Action;
  readonly sameTenant: boolean;
  readonly sameOwner: boolean;
  readonly approved: boolean;
  readonly allowed: boolean;
}

/** The core's answer in bytes (main.rt says how they are laid out). */
export const askPolicyCore = lastingCore('policy-rls');

/** The core's number of each name. A name that is not there is 255, which the core refuses: never 0, which is a reader who reads. */
const numbers = (names: readonly string[]): ReadonlyMap<string, number> => new Map(names.map((name, i) => [name, i]));
const ROLE_NUMBERS = numbers(ROLES), ACTION_NUMBERS = numbers(ACTIONS), UNKNOWN = 255;

/** The core only asks whether two ids are the same, so 1 and 2 stand for them. */
const question = (p: Omit<PolicyRow, 'allowed'>): number[] =>
  [ROLE_NUMBERS.get(p.role) ?? UNKNOWN, ACTION_NUMBERS.get(p.action) ?? UNKNOWN, 1, p.sameOwner ? 1 : 2, 1, p.sameTenant ? 1 : 2, p.approved ? 1 : 0];

/** May they? An empty id is nobody's, as in the SQL below: refused. */
export function may(a: Access): boolean {
  if ([a.actor, a.owner, a.home, a.tenant].includes('')) return false;
  return askPolicyCore(Uint8Array.from(question({ ...a, sameTenant: a.home === a.tenant, sameOwner: a.actor === a.owner })))[0] === 1;
}

/** Every combination there is, with the core's answer. */
export function policyTable(): PolicyRow[] {
  const both = [true, false];
  const rows = ROLES.flatMap((role) => ACTIONS.flatMap((action) => both.flatMap((sameTenant) => both.flatMap((sameOwner) =>
    both.map((approved) => ({ role, action, sameTenant, sameOwner, approved }))))));
  const said = askPolicyCore(Uint8Array.from(rows.flatMap(question)));
  invariant(said.length === rows.length, 'policy: the core answers every question');
  return rows.map((row, i) => ({ ...row, allowed: said[i] === 1 }));
}

/** The table, and its columns: the tenant's id, the owner's id, and whether the row is approved. */
export interface RlsTable {
  readonly table: string;
  readonly tenant: string;
  readonly owner: string;
  readonly approved: string;
  readonly idType: 'uuid' | 'text' | 'bigint';
}
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
function quoted(name: string): string {
  invariant(NAME.test(name), `rlsSql: ${JSON.stringify(name)} is not a plain lower-case name`);
  return `"${name}"`;
}

/** A piece of SQL, or known already. */
type Term = string | boolean;
interface Fact { readonly yes: string; readonly no: string }
const and = (a: Term, b: Term): Term => a === false || b === false ? false : a === true ? b : b === true ? a : `${a} AND ${b}`;
const or = (a: Term, b: Term): Term => a === true || b === true ? true : a === false ? b : b === false ? a : `(${a} OR ${b})`;

/** The shortest question about the facts, in their order, that is yes where `allowed` is. A fact that changes nothing is not asked. */
function asked(facts: readonly Fact[], allowed: (known: readonly boolean[]) => boolean, known: readonly boolean[] = []): Term {
  const fact = facts[known.length];
  if (fact === undefined) return allowed(known);
  const yes = asked(facts, allowed, [...known, true]), no = asked(facts, allowed, [...known, false]);
  return yes === no ? yes : or(and(fact.yes, yes), and(fact.no, no));
}

/** What the database does for an action. `approves`: the row is approved after it, and was not before. */
const COMMANDS = {
  read: { command: 'SELECT', approves: false },
  create: { command: 'INSERT', approves: false },
  update: { command: 'UPDATE', approves: false },
  delete: { command: 'DELETE', approves: false },
  approve: { command: 'UPDATE', approves: true },
  pay: { command: 'UPDATE', approves: false },
} as const satisfies Record<Action, { readonly command: string; readonly approves: boolean }>;
const setting = (name: string): string => `NULLIF(current_setting('app.${name}', true), '')`;

/**
 * The row policies that answer as the core does. The session says who asks: `app.actor`, `app.tenant`, `app.role`, and `app.action` for the three
 * that are an UPDATE. What is not set is refused. Without `app.action`, Postgres would let the old row pass by one policy and the new row by another,
 * and whoever may update and approve could give their own row away and approve it in one statement.
 *
 * Row policies do not hold a superuser, a role with BYPASSRLS, or TRUNCATE: the application needs a role without them.
 */
export function rlsSql(t: RlsTable): string {
  const table = quoted(t.table), rows = policyTable();
  const same = (column: string, name: string): Fact => {
    const id = t.idType === 'text' ? setting(name) : `${setting(name)}::${t.idType}`;
    return { yes: `${column} = ${id}`, no: `${column} <> ${id}` };
  };
  const tenant = same(quoted(t.tenant), 'tenant'), owner = same(quoted(t.owner), 'actor');
  const isApproved: Fact = { yes: quoted(t.approved), no: `NOT ${quoted(t.approved)}` }, wasNot: Fact = { yes: isApproved.no, no: isApproved.yes };
  const rule = (action: Action, approved: Fact): Term => {
    const roles = new Map<Term, Role[]>();
    for (const role of ROLES) {
      const mine = rows.filter((r) => r.role === role && r.action === action);
      const term = asked([tenant, owner, approved], ([isTenant, isOwner, is]) =>
        mine.some((r) => r.allowed && r.sameTenant === isTenant && r.sameOwner === isOwner && r.approved === is));
      roles.set(term, [...roles.get(term) ?? [], role]);
    }
    return [...roles].reduce<Term>((all, [term, who]) => or(all, and(`${setting('role')} IN (${who.map((r) => `'${r}'`).join(', ')})`, term)), false);
  };
  const policies = ACTIONS.flatMap((action) => {
    const { command, approves } = COMMANDS[action], shared = ACTIONS.filter((a) => COMMANDS[a].command === command).length > 1;
    const named: Term = shared ? `${setting('action')} = '${action}'` : true;
    const before = and(named, rule(action, isApproved)), after = and(named, rule(action, approves ? wasNot : isApproved));
    if (before === false) return [];
    const using = command === 'INSERT' ? '' : `\n  USING (${before})`, check = command === 'INSERT' || command === 'UPDATE' ? `\n  WITH CHECK (${after})` : '';
    return [`CREATE POLICY ${quoted(`policy_${action}`)} ON ${table} FOR ${command}${using}${check};`];
  });
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`,
    ...ACTIONS.map((action) => `DROP POLICY IF EXISTS ${quoted(`policy_${action}`)} ON ${table};`),
    ...policies,
  ].join('\n') + '\n';
}
