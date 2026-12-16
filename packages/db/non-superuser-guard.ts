// Non-superuser guard: a test that talks to Postgres as a superuser bypasses every GRANT and every RLS policy, so a green run
// proves nothing about the app role. Two halves: a runtime assertion (assertNotSuperuser, run on the live connection) and a
// static scan (scanPgSuperuserTests, run over test sources). Zero-dep; the caller supplies the query.
export interface SuperuserFinding { readonly file: string; readonly line: number; readonly code: 'PG_SUPERUSER_ONLY'; readonly message: string }
export interface TestSource { readonly file: string; readonly text: string }

const ON = new Set(['on', 'true', 't', '1']);
const OFF = new Set(['off', 'false', 'f', '0']);

/**
 * Throws when the connection is a superuser. `querySetting` returns what `SHOW is_superuser` (on/off) or
 * `SELECT rolsuper FROM pg_roles WHERE rolname = current_user` (t/f, true/false) gave. Anything else is refused: unknown is not safe.
 */
export async function assertNotSuperuser(querySetting: () => Promise<string> | string): Promise<void> {
  const raw = (await querySetting()).trim().toLowerCase();
  if (ON.has(raw)) {
    throw new Error(`non-superuser guard: the connection is a superuser (is_superuser/rolsuper = ${raw}); SET ROLE to the restricted app role first`);
  }
  if (!OFF.has(raw)) throw new Error(`non-superuser guard: cannot tell whether the connection is a superuser (got "${raw}"); refusing`);
}

const SUPERUSER_CONNECT = /postgres(?:ql)?:\/\/postgres[:@/]|-U\s+postgres\b|\buser\s*:\s*['"]postgres['"]|\bPGUSER\s*=\s*postgres\b/;
const RESTRICTED_ROLE = /\b(SET\s+(?:LOCAL\s+)?ROLE|SET\s+SESSION\s+AUTHORIZATION|app_user|restricted_role|assertNotSuperuser)\b/i;

/** Test sources that connect as `postgres` and never switch to a restricted role or assert non-superuser. */
export function scanPgSuperuserTests(files: readonly TestSource[]): readonly SuperuserFinding[] {
  const out: SuperuserFinding[] = [];
  for (const { file, text } of files) {
    if (RESTRICTED_ROLE.test(text)) continue;
    const lines = text.split('\n');
    const at = lines.findIndex((l) => SUPERUSER_CONNECT.test(l));
    if (at < 0) continue;
    const message = `${file} connects as the postgres superuser with no SET ROLE or assertNotSuperuser: it hides missing GRANTs and RLS.`;
    out.push({ file, line: at + 1, code: 'PG_SUPERUSER_ONLY', message });
  }
  return out;
}
