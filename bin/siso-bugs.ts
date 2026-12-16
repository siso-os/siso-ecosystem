// siso-bugs: the expected-failure registry (poteto-noodle `pnpm bugs`).
// A reproduced-but-unfixed defect lives in bugs.json as { id, description, fixture, expected_failure: true, bug: true }.
// The fixture is a directory holding repro.ts, which exits non-zero while the bug is alive.
// A fixed bug leaves `bugs` and joins `closed` as { id, description, source, closedBy: { test, name } }: the test file must
// exist and contain a test whose title includes `name`, so the register names the test that keeps each bug dead.
//
//   siso-bugs.ts --list                 print every registered bug
//   siso-bugs.ts --check                schema, unique ids, fixture present, sourceHash (when set) unchanged
//   siso-bugs.ts --run                  run each repro: still failing = ok; now passing (XPASS) = remove the entry
//   siso-bugs.ts --sync-hash <id|all>   record the fixture's sha256 as sourceHash
// Options: --root <dir> (default cwd), --bugs <file> (default bugs.json).
// Exit: 0 ok, 1 a bug registry problem (including XPASS), 2 could not measure (bad usage, repro cannot run: 126/127/timeout).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { snapshot } from '../.agents/hooks/index.ts';

export interface Bug { id: string; description: string; fixture: string; expected_failure: true; bug: true; sourceHash?: string }
export interface ClosedBug { id: string; description: string; source: string; closedBy: { test: string; name: string } }
export interface BugFile { schema: 'siso.bugs.v1'; bugs: Bug[]; closed?: ClosedBug[] }

export type Load = { ok: true; value: BugFile } | { ok: false; error: string };

export function parseBugs(text: string): Load {
  let j: unknown;
  try { j = parseJson(text); } catch (e) { return { ok: false, error: `bugs.json is not JSON (${(e as Error).message})` }; }
  const o = j as { schema?: unknown; bugs?: unknown };
  if (o?.schema !== 'siso.bugs.v1') return { ok: false, error: 'schema must be "siso.bugs.v1"' };
  if (!Array.isArray(o.bugs)) return { ok: false, error: '"bugs" must be an array' };
  if ((o as { closed?: unknown }).closed !== undefined && !Array.isArray((o as { closed?: unknown }).closed)) return { ok: false, error: '"closed" must be an array' };
  return { ok: true, value: o as BugFile };
}

/** Hash of a fixture directory: sha256 over `path:filehash` lines, so a rename, edit, add or delete all change it. */
export function hashFixture(root: string, fixture: string): string {
  const snap = snapshot(root, [fixture]);
  return createHash('sha256').update([...snap].map(([p, h]) => `${p}:${h}`).join('\n')).digest('hex');
}

/** Every problem in a bugs file whose entries are still unchecked data (a parsed file, or one a test plants). */
export function checkBugs(root: string, file: { readonly schema: string; readonly bugs: readonly unknown[]; readonly closed?: readonly unknown[] }): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of (file.closed ?? []).entries()) {
    const b: Readonly<Record<string, unknown>> = isRecord(raw) ? raw : {};
    const at = `closed[${i}]${typeof b['id'] === 'string' ? ` (${b['id']})` : ''}`;
    for (const k of ['id', 'description', 'source'] as const) if (typeof b[k] !== 'string' || !b[k].trim()) problems.push(`${at}: "${k}" must be a non-empty string`);
    if (typeof b['id'] === 'string') { if (seen.has(b['id'])) problems.push(`${at}: duplicate id`); seen.add(b['id']); }
    const by = isRecord(b['closedBy']) ? b['closedBy'] : {};
    const test = by['test'], name = by['name'];
    if (typeof test !== 'string' || typeof name !== 'string' || !test || !name) { problems.push(`${at}: "closedBy" must be { test: <file>, name: <part of a test title> }`); continue; }
    if (!test.endsWith('.test.ts') || !existsSync(join(root, test))) { problems.push(`${at}: closedBy.test ${test} is not a test file in this repo`); continue; }
    const titles = [...readFileSync(join(root, test), 'utf8').matchAll(/\b(?:test|it|describe)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2] ?? '');
    if (!titles.some((t) => t.includes(name))) problems.push(`${at}: no test in ${test} has a title containing ${JSON.stringify(name)}`);
  }
  for (const [i, raw] of file.bugs.entries()) {
    const b: Readonly<Record<string, unknown>> = isRecord(raw) ? raw : {};
    const at = `bugs[${i}]${typeof b['id'] === 'string' ? ` (${b['id']})` : ''}`;
    for (const k of ['id', 'description', 'fixture'] as const) {
      const v = b[k];
      if (typeof v !== 'string' || !v.trim()) problems.push(`${at}: "${k}" must be a non-empty string`);
    }
    if (b['expected_failure'] !== true) problems.push(`${at}: "expected_failure" must be true (a fixed bug is deleted, not flipped)`);
    if (b['bug'] !== true) problems.push(`${at}: "bug" must be true`);
    if (typeof b['id'] === 'string') {
      if (seen.has(b['id'])) problems.push(`${at}: duplicate id`);
      seen.add(b['id']);
    }
    const fixture = b['fixture'];
    if (typeof fixture === 'string' && fixture.trim()) {
      const dir = join(root, fixture);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) problems.push(`${at}: fixture directory ${fixture} does not exist`);
      else if (!existsSync(join(dir, 'repro.ts'))) problems.push(`${at}: ${fixture}/repro.ts is missing`);
      else if (b['sourceHash'] !== undefined && b['sourceHash'] !== hashFixture(root, fixture)) problems.push(`${at}: fixture changed since sourceHash was recorded (run --sync-hash ${String(b['id'])} only if the change is deliberate)`);
    }
  }
  return problems;
}

export type Outcome = 'reproduces' | 'xpass' | 'cannot-run';
const INFRA = new Set([124, 126, 127]);

export function runBug(root: string, b: Bug, timeoutMs = 30_000): { outcome: Outcome; status: number; detail: string } {
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const r = spawnSync(process.execPath, [join(root, b.fixture, 'repro.ts')], { cwd: root, env, encoding: 'utf8', timeout: timeoutMs });
  const status = r.error ? (((r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') ? 124 : 127) : (r.status ?? 128);
  const out = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-3).join(' | ');
  if (INFRA.has(status) || status >= 128) return { outcome: 'cannot-run', status, detail: out || `exit ${status}` };
  return status === 0 ? { outcome: 'xpass', status, detail: out } : { outcome: 'reproduces', status, detail: out };
}

function main(argv: string[]): number {
  let root = process.cwd();
  let bugsFile = 'bugs.json';
  const modes: string[] = [];
  let syncId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--root') root = resolve(argv[++i] ?? '.');
    else if (a === '--bugs') bugsFile = argv[++i] ?? bugsFile;
    else if (a === '--sync-hash') { modes.push('sync'); syncId = argv[++i]; }
    else if (a === '--list' || a === '--check' || a === '--run') modes.push(a.slice(2));
    else { process.stderr.write(`siso-bugs: unknown argument ${a}\n`); return 2; }
  }
  if (modes.length !== 1) { process.stderr.write('usage: siso-bugs.ts --list | --check | --run | --sync-hash <id|all> [--root d] [--bugs f]\n'); return 2; }
  const path = join(root, bugsFile);
  if (!existsSync(path)) { process.stderr.write(`siso-bugs: ${bugsFile} not found in ${root}\n`); return 2; }
  const loaded = parseBugs(readFileSync(path, 'utf8'));
  if (!loaded.ok) { process.stderr.write(`siso-bugs: ${loaded.error}\n`); return 2; }
  const file = loaded.value;
  const mode = modes[0];

  if (mode === 'list') {
    for (const b of file.bugs) process.stdout.write(`${b.id}\t${b.fixture}\t${b.description}\n`);
    for (const b of file.closed ?? []) process.stdout.write(`${b.id}\tclosed by ${b.closedBy.test}\t${b.description}\n`);
    process.stdout.write(`${file.bugs.length} registered bug(s), ${(file.closed ?? []).length} closed\n`);
    return 0;
  }
  if (mode === 'sync') {
    const targets = syncId === 'all' ? file.bugs : file.bugs.filter((b) => b.id === syncId);
    if (!targets.length) { process.stderr.write(`siso-bugs: no bug "${syncId ?? ''}"\n`); return 2; }
    for (const b of targets) b.sourceHash = hashFixture(root, b.fixture);
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
    process.stdout.write(`siso-bugs: recorded sourceHash for ${targets.length} bug(s)\n`);
    return 0;
  }
  const problems = checkBugs(root, file);
  if (mode === 'check' || problems.length) {
    for (const p of problems) process.stderr.write(`siso-bugs: ${p}\nFix: correct bugs.json or restore the fixture.\nSee: bin/siso-bugs.ts\n`);
    if (!problems.length) process.stdout.write(`siso-bugs: ok, ${file.bugs.length} registered bug(s), every fixture present and unchanged; ${(file.closed ?? []).length} closed, each by a named test\n`);
    return problems.length ? 1 : 0;
  }
  let status = 0;
  for (const b of file.bugs) {
    const r = runBug(root, b);
    process.stdout.write(`${b.id}: ${r.outcome}${r.outcome === 'reproduces' ? ` (exit ${r.status}, as expected)` : ''}\n`);
    if (r.outcome === 'xpass') {
      process.stderr.write(`siso-bugs: ${b.id} now passes (XPASS): the bug is fixed.\nFix: delete the bugs.json entry and keep the repro as a regression test.\nSee: bin/siso-bugs.ts\n`);
      status = Math.max(status, 1);
    } else if (r.outcome === 'cannot-run') {
      process.stderr.write(`siso-bugs: ${b.id} could not be measured (exit ${r.status}: ${r.detail}); this is not a reproduction.\n`);
      status = 2;
    }
  }
  return status;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
