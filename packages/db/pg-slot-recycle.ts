// PG16 disposable database slots. Only compare stable names and definitions, never clone OIDs,
// database names, storage locations, planner statistics or temporary objects.
import { sha256 } from '../contract/contract.api.ts'
import type { PgConn } from './pg-wire.ts'

const namespaces = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'"
const userRelations = ['FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE', namespaces].join(' ')
const sections = {
  database: `SELECT jsonb_build_array(datconnlimit, datistemplate, datallowconn, datacl::text, datdba::regrole::text)
    FROM pg_database WHERE datname = current_database()`,
  schemas: `SELECT jsonb_build_array(n.nspname, n.nspowner::regrole::text, n.nspacl::text)
    FROM slot_namespaces n`,
  extensions: `SELECT jsonb_build_array(e.extname, n.nspname, e.extversion, e.extconfig::regclass[]::text, e.extcondition::text, e.extowner::regrole::text,
      ARRAY(SELECT pg_describe_object(d.classid, d.objid, d.objsubid) FROM pg_depend d
        WHERE d.refclassid = 'pg_extension'::regclass AND d.refobjid = e.oid AND d.deptype = 'e' ORDER BY 1))
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,
  relations: `SELECT jsonb_build_array(n.nspname, c.relname, c.relkind, c.relpersistence, c.relrowsecurity,
      c.relforcerowsecurity, c.relispopulated, c.relowner::regrole::text, c.relacl::text, c.reloptions::text,
      c.relreplident, pg_get_expr(c.relpartbound, c.oid))
    FROM pg_class c JOIN slot_namespaces n ON n.oid = c.relnamespace`,
  columns: `SELECT jsonb_build_array(n.nspname, c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod),
      a.attnotnull, a.attisdropped, a.attidentity, a.attgenerated,
      a.attcollation::regcollation::text, a.attacl::text, a.attoptions::text, pg_get_expr(ad.adbin, ad.adrelid))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN slot_namespaces n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE a.attnum > 0`,
  indexes: `SELECT jsonb_build_array(n.nspname, c.relname, i.indisvalid, i.indisready, i.indislive,
      i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid))
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN slot_namespaces n ON n.oid = c.relnamespace`,
  constraints: `SELECT jsonb_build_array(n.nspname, coalesce(rc.relname, ''), c.conname, c.contype, c.convalidated,
      c.condeferrable, c.condeferred, pg_get_constraintdef(c.oid, true))
    FROM pg_constraint c JOIN slot_namespaces n ON n.oid = c.connamespace LEFT JOIN pg_class rc ON rc.oid = c.conrelid`,
  triggers: `SELECT jsonb_build_array(n.nspname, c.relname, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid, true))
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN slot_namespaces n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal`,
  policies: `SELECT jsonb_build_array(n.nspname, c.relname, p.polname, p.polcmd, p.polpermissive,
      (SELECT array_agg(CASE WHEN r = 0 THEN 'public' ELSE r::regrole::text END ORDER BY r::regrole::text)
        FROM unnest(p.polroles) r),
      pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN slot_namespaces n ON n.oid = c.relnamespace`,
  functions: `SELECT jsonb_build_array(n.nspname, p.proname, p.prokind, p.provolatile, p.prosecdef, p.proparallel,
      p.proisstrict, p.proleakproof, p.proretset, p.proowner::regrole::text, p.proacl::text, p.proconfig::text,
      format_type(p.prorettype, -1), pg_get_function_identity_arguments(p.oid), md5(coalesce(p.prosrc, '')), p.probin,
      CASE WHEN p.prokind <> 'a' THEN pg_get_functiondef(p.oid) END)
    FROM pg_proc p JOIN slot_namespaces n ON n.oid = p.pronamespace`,
  rules: `SELECT jsonb_build_array(n.nspname, c.relname, r.rulename, r.ev_type, r.is_instead, r.ev_enabled, pg_get_ruledef(r.oid, true))
    FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN slot_namespaces n ON n.oid = c.relnamespace`,
  types: `SELECT jsonb_build_array(n.nspname, t.typname, t.typtype, t.typcategory, t.typnotnull, t.typtypmod,
      t.typdefault, t.typacl::text, t.typowner::regrole::text)
    FROM pg_type t JOIN slot_namespaces n ON n.oid = t.typnamespace`,
  enums: `SELECT jsonb_build_array(n.nspname, t.typname, e.enumsortorder, e.enumlabel)
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN slot_namespaces n ON n.oid = t.typnamespace`,
  ranges: `SELECT jsonb_build_array(n.nspname, t.typname, format_type(r.rngsubtype, -1), r.rngcollation::regcollation::text,
      (SELECT opcname FROM pg_opclass WHERE oid = r.rngsubopc))
    FROM pg_range r JOIN pg_type t ON t.oid = r.rngtypid JOIN slot_namespaces n ON n.oid = t.typnamespace`,
  sequence_defs: `SELECT jsonb_build_array(s.schemaname, s.sequencename, s.data_type, s.start_value, s.min_value,
      s.max_value, s.increment_by, s.cycle, s.cache_size)
    FROM pg_sequences s WHERE s.schemaname IN (SELECT nspname FROM slot_namespaces)`,
  db_role_settings: `SELECT jsonb_build_array(CASE WHEN s.setdatabase = 0 THEN 'global' ELSE 'db' END,
      CASE WHEN s.setrole = 0 THEN '' ELSE s.setrole::regrole::text END, s.setconfig::text)
    FROM pg_db_role_setting s WHERE s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  default_acls: `SELECT jsonb_build_array(d.defaclrole::regrole::text, CASE WHEN d.defaclnamespace = 0 THEN '' ELSE n.nspname END,
      d.defaclobjtype, d.defaclacl::text)
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace`,
  publications: `SELECT jsonb_build_array(pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate, pubviaroot)
    FROM pg_publication`,
  publication_rels: `SELECT jsonb_build_array(p.pubname, n.nspname, c.relname, pr.prattrs, pg_get_expr(pr.prqual, pr.prrelid))
    FROM pg_publication_rel pr JOIN pg_publication p ON p.oid = pr.prpubid JOIN pg_class c ON c.oid = pr.prrelid JOIN pg_namespace n ON n.oid = c.relnamespace`,
  event_triggers: `SELECT jsonb_build_array(evtname, evtevent, evtenabled, evttags::text, evtfoid::regprocedure::text)
    FROM pg_event_trigger`,
  large_objects: `SELECT jsonb_build_array(m.oid, m.lomowner::regrole::text, m.lomacl::text, l.pageno, md5(l.data))
    FROM pg_largeobject_metadata m LEFT JOIN pg_largeobject l ON l.loid = m.oid`,
  prepared_xacts: `SELECT jsonb_build_array(gid, owner) FROM pg_prepared_xacts WHERE database = current_database()`,
}

// Each hash covers sorted, unambiguous JSON records. Global and database-local settings are
// distinct, but database-local settings compare identically after a ring rename.
// Only static catalog queries enter this statement. Section names are SQL literals,
// while the runtime list of empty tables is passed separately as a bind parameter.
const hashes = Object.entries(sections).map(([key, query]) => {
  if (!/^[a-z_]+$/.test(key)) throw new Error('invalid catalog section')
  return ["('", key, "', (SELECT md5(coalesce(jsonb_agg(v ORDER BY v)::text, '[]')) FROM (", query, ') s(v)))'].join('')
})
export const FINGERPRINT_SQL = [
  'WITH slot_namespaces AS (SELECT * FROM pg_namespace n WHERE', namespaces,
  '), hashes(name, state) AS (VALUES', hashes.join(',\n'), ')',
  "SELECT 'catalog' AS kind, name, state FROM hashes",
].join(' ')
const snapshotSql = [FINGERPRINT_SQL, 'UNION ALL SELECT * FROM pg_temp.slot_contents($1::jsonb) ORDER BY 1, 2'].join(' ')

// Keep dynamic identifiers inside PostgreSQL. A temporary function works even on PG builds
// without XML support. ONLY visits each partition once. An uncalled sequence can have any
// last_value (ALTER SEQUENCE RESTART), so pg_sequences.last_value alone is insufficient.
const setupInspection = [`
SET search_path = pg_catalog;
CREATE OR REPLACE FUNCTION pg_temp.slot_contents(empty_tables jsonb) RETURNS TABLE(kind text, name text, state text)
LANGUAGE plpgsql AS $snapshot$
DECLARE item record;
BEGIN
  FOR item IN SELECT c.relkind, format('%I.%I', n.nspname, c.relname) AS ref
`, userRelations, `AND c.relkind IN ('r', 'S', 'm') AND c.relispopulated
  LOOP
    name := item.ref;
    IF item.relkind = 'S' THEN
      kind := 'sequence';
      EXECUTE format('SELECT last_value::text || chr(58) || is_called::text FROM %s', name) INTO state;
    ELSIF item.relkind = 'r' AND empty_tables ? name THEN
      -- For previously empty tables the first row is proof. Never sort a test bulk load.
      kind := 'table';
      EXECUTE format('SELECT 1 FROM ONLY %s LIMIT 1', name) INTO state;
    ELSE
      kind := CASE WHEN item.relkind = 'r' THEN 'table' ELSE 'materialized' END;
      EXECUTE format('SELECT md5(json_agg(ROW(t.*)::text ORDER BY ROW(t.*)::text)::text) FROM ONLY %s t', name) INTO state;
    END IF;
    RETURN NEXT;
  END LOOP;
END $snapshot$;`].join(' ')

export interface SlotBaseline {
  readonly catalog: ReadonlyMap<string, string>
  readonly tables: ReadonlyMap<string, string | null>
  readonly sequences: ReadonlyMap<string, string>
}

export async function captureSlotBaseline(conn: PgConn): Promise<SlotBaseline> {
  await conn.query(setupInspection)
  return inspectSlot(conn, [])
}

async function inspectSlot(conn: PgConn, empty: readonly string[]): Promise<SlotBaseline> {
  const catalog = new Map<string, string>(), tables = new Map<string, string | null>(), sequences = new Map<string, string>()
  for (const [kind, name, state] of (await conn.queryParams(snapshotSql, [JSON.stringify(empty)])).rows) {
    if (!name || state === undefined) throw new Error('incomplete slot fingerprint')
    if (kind === 'catalog' && state) catalog.set(name, state)
    else if (kind === 'sequence' && state) sequences.set(name, state)
    else if (kind === 'table') tables.set(name, state)
    else if (kind === 'materialized') catalog.set(`materialized ${name}`, state ?? '')
    else throw new Error('invalid slot fingerprint')
  }
  if (!Object.keys(sections).every((key) => catalog.has(key))) throw new Error('missing catalog section')
  return { catalog, tables, sequences }
}

export function cleanSlotStamp(templateHash: string, baseline: SlotBaseline): string {
  const hash = sha256(JSON.stringify([[...baseline.catalog], [...baseline.tables], [...baseline.sequences]]))
  return `clean v2 tpl=${templateHash} fp=${hash}`
}

export interface RecyclePlan {
  readonly tables: readonly string[]
  readonly sequences: ReadonlyMap<string, string>
}

export function planSlotRecycle(expected: SlotBaseline, actual: SlotBaseline): RecyclePlan {
  for (const [key, hash] of expected.catalog) {
    if (actual.catalog.get(key) !== hash) throw new Error(`catalog drift in ${key}`)
  }
  if (expected.catalog.size !== actual.catalog.size || expected.tables.size !== actual.tables.size ||
    expected.sequences.size !== actual.sequences.size) throw new Error('slot inventory changed')
  const tables: string[] = [], sequences = new Map<string, string>()
  for (const [name, hash] of expected.tables) {
    if (actual.tables.get(name) === hash) continue
    if (hash !== null || !actual.tables.has(name)) throw new Error('seed table drift')
    tables.push(name)
  }
  for (const [name, value] of expected.sequences) {
    if (!actual.sequences.has(name)) throw new Error('sequence missing')
    if (actual.sequences.get(name) !== value) sequences.set(name, value)
  }
  return { tables, sequences }
}

/** Restrict maintenance settings to the disposable template's user tables and their clones. */
export async function prepareSlotTables(conn: PgConn): Promise<void> {
  await conn.query([`DO $setup$ DECLARE item record; BEGIN
    FOR item IN SELECT n.nspname, c.relname `, userRelations, `AND c.relkind = 'r'
    LOOP
      EXECUTE format('ALTER TABLE ONLY %I.%I SET (autovacuum_enabled = false)', item.nspname, item.relname);
    END LOOP;
  END $setup$`].join(' '))
}

/** Only the daemon's own sealed baseline supplies SQL identifiers (server-quoted with %I).
 * DELETE under replica mode handles cyclic FKs without cascading into clean/seeded tables.
 * A failed reset, including any always-enabled trigger side effect, invalidates the whole slot. */
export async function resetSlotContents(conn: PgConn, baseline: SlotBaseline): Promise<void> {
  const empty = [...baseline.tables].filter(([, hash]) => hash === null).map(([name]) => name)
  await conn.query(setupInspection)
  const plan = planSlotRecycle(baseline, await inspectSlot(conn, empty))
  if (!plan.tables.length && !plan.sequences.size) return
  if (plan.tables.length) {
    const statements = await conn.queryParams(`SELECT
      string_agg(format('DELETE FROM ONLY %s', ref::regclass), '; ' ORDER BY ref),
      string_agg(ref::regclass::text, ', ' ORDER BY ref)
      FROM jsonb_array_elements_text($1::jsonb) AS refs(ref)`, [JSON.stringify(plan.tables)])
    const [deletes, tables] = statements.rows[0] ?? []
    if (!deletes || !tables) throw new Error('missing dirty tables')
    await conn.query(`BEGIN; SET LOCAL session_replication_role = replica; ${deletes}; COMMIT`)
    // VACUUM cannot be in a transaction, including an implicit multi-statement batch.
    await conn.query(`VACUUM ${tables}`)
  }
  for (const [name, value] of plan.sequences) {
    const [last, called] = value.split(':')
    if (!last || !called) throw new Error('invalid sequence state')
    await conn.queryParams('SELECT setval($1::regclass, $2::bigint, $3::boolean)', [name, last, called])
  }
  const after = planSlotRecycle(baseline, await inspectSlot(conn, empty))
  if (after.tables.length || after.sequences.size) throw new Error('slot reset left dirty state')
}

// Unlike ALTER ROLE ... IN DATABASE, global role settings survive even DROP DATABASE.
// Read them through the existing admin session (a bad search_path or timeout can break a
// new login). Restore only changed keys, including values originally set by migrations.
export async function roleSettings(admin: PgConn): Promise<ReadonlyMap<string, string>> {
  const result = await admin.query(`SELECT format('ALTER ROLE %I', r.rolname), split_part(v, '=', 1),
    substr(v, strpos(v, '=') + 1) FROM pg_catalog.pg_db_role_setting s
    JOIN pg_catalog.pg_roles r ON r.oid = s.setrole CROSS JOIN LATERAL unnest(s.setconfig) v
    WHERE s.setdatabase = 0 ORDER BY 1, 2`)
  const settings = new Map<string, string>()
  for (const [role, key, value] of result.rows) {
    if (!role || !key || typeof value !== 'string') throw new Error('invalid role setting')
    settings.set(`${role}\0${key}`, value)
  }
  return settings
}

export async function restoreRoleSettings(admin: PgConn, expected: ReadonlyMap<string, string>): Promise<boolean> {
  const current = await roleSettings(admin)
  let changed = false
  for (const key of new Set([...current.keys(), ...expected.keys()])) {
    const value = expected.get(key)
    if (value === current.get(key)) continue
    const [role, parameter] = key.split('\0')
    if (!role || !parameter) throw new Error('invalid role setting')
    const name = `"${parameter.replaceAll('"', '""')}"`
    if (value === undefined) await admin.query(`${role} RESET ${name}`)
    else {
      // FROM CURRENT preserves list-valued GUCs (notably search_path). Keep the temporary
      // setting transaction-local and the admin connection free of interleaved requests.
      const sql = (await admin.queryParams("SELECT format('SELECT pg_catalog.set_config(%L,%L,true)', $1::text, $2::text)", [parameter, value])).rows[0]?.[0]
      if (!sql) throw new Error('missing role setting')
      await admin.query(`${sql}; ${role} SET ${name} FROM CURRENT`)
    }
    changed = true
  }
  if (changed && JSON.stringify([...await roleSettings(admin)]) !== JSON.stringify([...expected])) throw new Error('role settings still dirty')
  return changed
}
