// The way from one compiled graph to the next on a database that has rows: forward only, and it refuses whatever would lose any.
// It is the body of one migration, with no BEGIN or COMMIT of its own: applyPgMigrations of packages/db runs it in one transaction, so
// nobody sees the moment its policies are away. The two schema.sql files are read line by line, so the plan follows what is emitted.
import { compile } from "../compiler.ts";
import type { Compiled } from "../compiler.ts";
import { EdgSpecError } from "../spec.ts";

export interface AlterOptions {
  /** What may be lost, by name: `schema.table` or `schema.table.column`. A name that is not dropped is refused too. */
  readonly allowDestructive?: readonly string[];
}
export interface AlterPlan { readonly sql: string; readonly drops: readonly string[] }

interface Column {
  readonly ddl: string; readonly type: string; readonly notNull: boolean; readonly default: string | undefined; readonly check: string | undefined;
}
/** A table as schema.sql makes it. Constraints and indexes are by name, each with the text that follows the name. */
interface Table {
  readonly name: string; readonly short: string; readonly create: string; readonly columns: ReadonlyMap<string, Column>;
  readonly constraints: ReadonlyMap<string, string>; readonly indexes: ReadonlyMap<string, string>;
}
const refuse = (why: string): never => { throw new EdgSpecError("EDG_ALTER", why); };

function column(ddl: string): Column {
  const [, type = "", notNull, byDefault, check] = /^(double precision|\w+)( NOT NULL)?(?: DEFAULT (\S+))?(?: PRIMARY KEY)?(?: CHECK (\(.*\)))?$/.exec(ddl)
    ?? refuse(`cannot read the column ${JSON.stringify(ddl)}`);
  return { ddl, type, notNull: notNull !== undefined, default: byDefault, check };
}

function tablesOf(schemaSql: string): readonly Table[] {
  return schemaSql.split(/^-- entity .*\n/m).slice(1).map((text) => {
    const [create = "", rest = ""] = text.split(/(?<=^\);\n)/m);
    const lines = [...create.matchAll(/^ {2}(CONSTRAINT )?(\w+) (.*?),?$/gm)];
    const [, name = "", short = ""] = /^CREATE TABLE IF NOT EXISTS (\w+\.(\w+))/.exec(create) ?? [];
    return {
      name, short, create: create.trimEnd(),
      columns: new Map(lines.filter((l) => l[1] === undefined).map((l) => [l[2] ?? "", column(l[3] ?? "")])),
      constraints: new Map(lines.filter((l) => l[1] !== undefined).map((l) => [l[2] ?? "", l[3] ?? ""])),
      indexes: new Map([...rest.matchAll(/^CREATE INDEX IF NOT EXISTS (\w+) (ON .*?);/gm)].map((l) => [l[1] ?? "", l[2] ?? ""])),
    };
  });
}

/** Names whose text is gone or differs, so the old one goes and the new one, if any, is made afresh. */
const stale = <T>(was: ReadonlyMap<string, T>, is: ReadonlyMap<string, T>): readonly string[] => [...was.keys()].filter((k) => was.get(k) !== is.get(k));

function changeColumn(t: Table, name: string, was: Column, is: Column): readonly string[] {
  const at = `ALTER TABLE ${t.name} ALTER COLUMN ${name}`, check = `${t.short}_${name}_check`; // the name Postgres gave the check of the column
  if (was.type !== is.type && !(was.type === "integer" && is.type === "bigint")) {
    refuse(`${t.name}.${name} cannot turn from ${was.type} into ${is.type}: add a column, copy the values, then drop the old one`);
  }
  if (was.check !== is.check && check.length > 63) refuse(`Postgres shortened the name ${check}, so the check cannot be found by it`);
  return [
    ...(was.check !== is.check && was.check !== undefined ? [`ALTER TABLE ${t.name} DROP CONSTRAINT ${check};`] : []),
    ...(was.type === is.type ? [] : [`${at} TYPE ${is.type};`]),
    ...(was.default === is.default ? [] : [is.default === undefined ? `${at} DROP DEFAULT;` : `${at} SET DEFAULT ${is.default};`]),
    ...(was.notNull === is.notNull ? [] : [`${at} ${is.notNull ? "SET" : "DROP"} NOT NULL;`]),
    ...(was.check !== is.check && is.check !== undefined ? [`ALTER TABLE ${t.name} ADD CONSTRAINT ${check} CHECK ${is.check};`] : []),
  ];
}

function addColumn(t: Table, name: string, { ddl, notNull, default: byDefault }: Column): string {
  if (notNull && byDefault === undefined) refuse(`${t.name}.${name} is new and required, and the rows there have none: give it a default or make it nullable`);
  return `ALTER TABLE ${t.name} ADD COLUMN ${name} ${ddl};`;
}

/** What is made or changed in a table once everything stale is out of the way. */
function build(was: Table | undefined, is: Table): readonly string[] {
  // Not "if it does not exist": a table that is there already was made by somebody else, and nobody knows with which columns.
  if (was === undefined) return [is.create.replace(" IF NOT EXISTS", ""), ...[...is.indexes].map(([name, on]) => `CREATE INDEX ${name} ${on};`)];
  return [
    ...[...is.columns].flatMap(([name, c]) => {
      const old = was.columns.get(name);
      return old === undefined ? [addColumn(is, name, c)] : changeColumn(is, name, old, c);
    }),
    ...stale(is.constraints, was.constraints).map((name) => `ALTER TABLE ${is.name} ADD CONSTRAINT ${name} ${is.constraints.get(name) ?? ""};`),
    ...stale(is.indexes, was.indexes).map((name) => `CREATE INDEX ${name} ${is.indexes.get(name) ?? ""};`),
  ];
}

function sameGraph({ graph: was }: Compiled, { graph: is }: Compiled): void {
  for (const key of ["name", "schema", "tenant"] as const) {
    if (was[key] !== is[key]) refuse(`the ${key} was ${was[key]} and is ${is[key]}: that is another graph, not the next one`);
  }
  for (const e of is.entities) {
    const old = was.entities.find((x) => x.table === e.table);
    if (old !== undefined && old.primaryKey !== e.primaryKey) refuse(`${e.table}: the primary key was ${old.primaryKey} and is ${e.primaryKey}`);
  }
}

export function planAlter(prevSpec: string, nextSpec: string, { allowDestructive = [] }: AlterOptions = {}): AlterPlan {
  const prev = compile(prevSpec), next = compile(nextSpec);
  sameGraph(prev, next);
  const was = tablesOf(prev.sql.schemaSql), is = tablesOf(next.sql.schemaSql);
  const kept = was.flatMap((old) => { const now = is.find((t) => t.name === old.name); return now === undefined ? [] : [{ old, now }]; });
  const goneTables = was.filter((t) => !kept.some((k) => k.old === t)).map((t) => t.name).toReversed(); // children before their parents
  const goneColumns = kept.flatMap(({ old, now }) => [...old.columns.keys()].filter((c) => !now.columns.has(c)).map((c) => [old.name, c] as const));
  const drops = [...goneTables, ...goneColumns.map((c) => c.join("."))];
  const unsaid = drops.filter((d) => !allowDestructive.includes(d)), idle = allowDestructive.filter((d) => !drops.includes(d));
  if (unsaid.length > 0) refuse(`this loses ${unsaid.join(", ")} for good: name each in allowDestructive if that is meant (a rename is a drop as well)`);
  if (idle.length > 0) refuse(`allowDestructive names ${idle.join(", ")}, which this change does not drop`);

  const constraints = kept.flatMap(({ old, now }) => stale(old.constraints, now.constraints).map((name) => ({ name, on: old.name })));
  const isForeign = ({ name }: { readonly name: string }): boolean => name.endsWith("_fk");
  const goneRoles = prev.plan.entities[0]?.tiers.filter((t) => !next.graph.tiers.some((n) => n.name === t.tier.name)).map((t) => t.role) ?? [];
  const steps = [
    // Policies and views hold on to the columns they read. All of them go, and policies.sql at the end makes the new ones.
    ...prev.sql.policySql.split("\n").filter((l) => /^(?:DROP (?:VIEW|POLICY)|REVOKE ALL ON \S+ FROM edg_)/.test(l)),
    // The role itself stays: it is the whole cluster's, and another database there may still use it.
    ...goneRoles.map((r) => `REVOKE USAGE ON SCHEMA ${prev.graph.schema} FROM ${r};`),
    // A foreign key rests on its parent's unique key, so it goes first.
    ...[...constraints.filter(isForeign), ...constraints.filter((c) => !isForeign(c))].map(({ name, on }) => `ALTER TABLE ${on} DROP CONSTRAINT ${name};`),
    ...goneTables.map((t) => `DROP TABLE ${t};`),
    ...kept.flatMap(({ old, now }) => stale(old.indexes, now.indexes)).map((name) => `DROP INDEX ${prev.graph.schema}.${name};`),
    ...goneColumns.map(([table, name]) => `ALTER TABLE ${table} DROP COLUMN ${name};`),
    ...is.flatMap((t) => build(was.find((old) => old.name === t.name), t)), // parents come before their children
  ];
  if (prev.sql.schemaSql === next.sql.schemaSql && prev.sql.policySql === next.sql.policySql) return { sql: "", drops };
  return {
    drops,
    sql: `-- GENERATED by edg-compile: ${next.graph.name}.edg.json from spec sha256 ${prev.specSha256} to ${next.specSha256}. Do not edit.
-- One migration for applyPgMigrations. Drops for good: ${drops.join(", ") || "nothing"}.
SET LOCAL lock_timeout = '5s';
${steps.join("\n")}
${next.sql.policySql}`,
  };
}
