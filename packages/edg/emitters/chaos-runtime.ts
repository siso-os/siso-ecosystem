// What an emitted chaos.test.ts runs. chaos-tests.ts copies this file into it verbatim; the one import is the generated handler's types.
// Every table holds one row, the victim's. The attacker is of another tenant, has the victim's subject, team and assigned ids and knows
// every key, so nothing but the tenant keeps them out.
import type { Actor, Db, Handler, HandlerDeps, Row } from "../http-runtime.ts";

export interface Conn {
  query(text: string): Promise<{ readonly command: string }>;
  queryObjects(text: string, params: readonly (string | null)[]): Promise<readonly Row[]>;
  close(): Promise<void>;
}
export type Connect = () => Promise<Conn>;
export interface Probe {
  /** The tier that tries it, and the database role it runs as. */
  readonly act: string; readonly tier: string; readonly role: string; readonly sql: string;
  /** What another tenant gets: SQLSTATE 42501, or 0 rows where the tier may do this to rows of its own. */
  readonly refused: "42501" | "0";
  /** The victim's own tenant gets through, so the refusal above is about the tenant and the probe is not simply broken. */
  readonly open: boolean;
}
export interface TableProbes { readonly table: string; readonly probes: readonly Probe[] }
export interface Create {
  readonly entity: string; readonly path: string; readonly body: string; readonly actor: Actor; readonly reset: string; readonly count: string;
}
export interface ChaosPlan {
  readonly victim: string; readonly attacker: string; readonly key: string; readonly reset: string;
  readonly tables: readonly TableProbes[]; readonly creates: readonly Create[];
}

const CLAIMS = ["SELECT set_config('edg.tenant_id', $1, true), set_config('edg.subject_id', $2, true),",
  "set_config('edg.team_id', $2, true), set_config('edg.assigned_ids', $2, true)"].join(" ");

async function using<T>(connect: Connect, work: (db: Conn) => Promise<T>): Promise<T> {
  const db = await connect();
  try { return await work(db); } finally { await db.close(); }
}

/** How many rows the statement touched, or the SQLSTATE it was refused with. Nothing it did stays. */
async function outcome(db: Conn, p: Probe, tenant: string, key: string): Promise<string> {
  await db.query(`BEGIN; SET LOCAL ROLE ${p.role}`);
  try {
    await db.queryObjects(CLAIMS, [tenant, key]);
    return (await db.query(p.sql)).command.split(" ").at(-1) ?? "";
  } catch (e) {
    return typeof e === "object" && e !== null && "code" in e ? String(e.code) : String(e);
  } finally { await db.query("ROLLBACK"); }
}

/** Every act of every tier on one table, by another tenant and by nobody's: one line for each that was not refused as it must be. */
export async function crossTenant(connect: Connect, plan: ChaosPlan, { table, probes }: TableProbes): Promise<readonly string[]> {
  return using(connect, async (db) => {
    const wrong: string[] = [];
    await db.query(plan.reset);
    await db.query("SET SESSION AUTHORIZATION edg_app"); // the login the handler has: it owns nothing and bypasses nothing
    for (const p of probes) {
      const own = p.open ? "1" : "42501";
      for (const [who, tenant, expected] of [["another", plan.attacker, p.refused], ["no", "", p.refused], ["its own", plan.victim, own]] as const) {
        const got = await outcome(db, p, tenant, plan.key);
        // 23xxx: the row was let through and then broke a key, which only the victim's own tenant may find out.
        if (got === expected || (expected === "1" && got.startsWith("23"))) continue;
        wrong.push(`${table}: ${p.role} of ${who} tenant ${p.act}: ${got}, not ${expected}`);
      }
    }
    return wrong;
  });
}

const transactions = (db: Pick<Conn, "queryObjects">): Db => ({
  async transaction(work) {
    await db.queryObjects("BEGIN", []);
    try {
      const out = await work({ query: (text, params) => db.queryObjects(text, params) });
      await db.queryObjects("COMMIT", []);
      return out;
    } catch (e) { await db.queryObjects("ROLLBACK", []); throw e; }
  },
});

interface World { readonly open: Conn[] }
interface Life { readonly on: <T extends Readonly<Record<keyof T, unknown>>>(port: T, name: string) => T }
interface Program {
  readonly world: () => Promise<World>; readonly start: (world: World, life: Life) => Promise<void>; readonly holds: (world: World) => Promise<void>;
}

/** For everyStop: a client sends one create with one Idempotency-Key until it is told 201, however often the server dies on the way. */
export function oneRow(connect: Connect, createHandler: (deps: HandlerDeps) => Handler, c: Create): Program {
  const hangUp = async (w: World): Promise<void> => { for (const db of w.open.splice(0)) await db.close(); };
  return {
    world: async () => { await using(connect, (db) => db.query(c.reset)); return { open: [] }; },
    start: async (w, life) => {
      await hangUp(w); // a dead server's connection is closed for it, and what it had not committed is gone
      const db = await connect();
      w.open.push(db);
      const handler = createHandler({ db: transactions(life.on(db, "db")), authenticate: () => c.actor });
      const res = await handler({ method: "POST", url: c.path, headers: { "idempotency-key": "once" }, body: c.body });
      if (res.status === 201) return;
      await hangUp(w); // holds is not reached, and an open connection keeps the test process alive
      throw new Error(`POST ${c.path} answered ${res.status}: ${res.body}`);
    },
    holds: async (w) => {
      await hangUp(w);
      const [row] = await using(connect, (db) => db.queryObjects(c.count, []));
      const got = Object.entries(row ?? {}).map(([what, n]) => `${n} ${what}`).join(", ");
      if (got !== "1 rows, 1 audited, 1 answered") throw new Error(`one ${c.entity} was asked for: ${got}`);
    },
  };
}
