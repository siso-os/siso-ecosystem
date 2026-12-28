// Code that arrived from a release (packages/gates/arrived.ts), with a two-file release made here. The command line
// takes only the releases Bedrock lists, so this file hands its own to doctor and verify.
//   TZ=UTC node --test packages/kit/arrived.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { publishedReleases, readArrived, type Releases } from '../gates/index.ts';
import { makeTmp, put } from '../../test-support/support.ts';
import { doctor, doctorReport, init, KIT_ROOT, verify } from './kit.ts';

const HOST = 'live.example.com', PAGE = 'blocks/people/src/page.ts', SERVER = 'blocks/people/src/server.ts';
const TOKEN = ['ghp', 'Zk3qLm9PxR2tVb7NcY4sWd8HjF5gAe1uTo6i'].join('_'), EXAMPLE = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
const params = { name: 'came', role: 'client', liveHosts: [HOST], trunks: ['main'], owners: [] } as const;
const git = (dir: string, ...args: string[]): string => execFileSync('git',
  ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-C', dir, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** As released: a non-null and a built query the release was passed with, and one published example key. */
const RELEASED: Readonly<Record<string, string>> = {
  'people/src/page.ts': `export type Ctx = { name: string };
export type Db = { query(sql: string): unknown };
const TABLE = 'people';
export const title = (ctx: Ctx): string => 'People of ' + ctx.name;
export const first = (xs: string[]): string => xs[0]!;
export function unused(): string {
  return 'nobody imports me';
}
export const all = (db: Db): unknown => db.query(\`SELECT * FROM \${TABLE}
  WHERE active\`);
`,
  'people/src/server.ts': `import { title } from './page.ts';
export const page = (): string => title({ name: 'us' });
`,
  'people/test/example.ts': `export const published = '${EXAMPLE}';
`,
};
const list = `${JSON.stringify({ tag: 'v1.0.0', files: Object.fromEntries(Object.entries(RELEASED).map(([p, body]) => [p, sha256(body)])) }, null, 2)}\n`;
const vettedRows = (rule: string): Releases['releases'][number]['vetted'] =>
  [{ file: 'people/test/example.ts', sha256: sha256(RELEASED['people/test/example.ts'] ?? ''), line: 1, rule }];
const tsconfig = {
  target: 'es2023', module: 'nodenext', moduleResolution: 'nodenext', strict: true, allowImportingTsExtensions: true, skipLibCheck: true, types: [],
};
const vetted = ['secret/generic', 'secret/generic-secret', 'secret/stripe-live-key', 'secret/stripe'].flatMap(vettedRows);
const releases: readonly Releases[] = [
  { by: 'test-blocks', list: 'blocks/RELEASE.json', releases: [{ tag: 'v1.0.0', sha256: sha256(list), tsconfig, vetted }] },
];
const opts = { releases } as const;

function made(t: TestContext): { dir: string; edit: (file: string, from: string, to: string) => void; red: () => Promise<string[]> } {
  const dir = makeTmp(t, 'arrived-');
  init(dir, { ...params }, { git: true });
  put(dir, { ...Object.fromEntries(Object.entries(RELEASED).map(([p, body]) => [`blocks/${p}`, body])), 'blocks/RELEASE.json': list });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'the release as laid');
  const edit = (file: string, from: string, to: string): void => {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.ok(text.includes(from), `${file} has no ${from}`);
    writeFileSync(join(dir, file), text.replace(from, () => to));
  };
  const red = async (): Promise<string[]> => (await doctor(dir, opts)).filter((f) => f.severity === 'error').map((f) => `${f.rule} ${f.file}`);
  return { dir, edit, red };
}
/** Is this rule among what was found on that file? */
const has = (found: readonly string[], rule: RegExp, file: string): boolean =>
  found.some((f) => rule.test(f.split(' ')[0] ?? '') && f.endsWith(` ${file}`));

test('a release as published is green and not judged again; unnamed by Bedrock it is judged in full', async (t) => {
  const { dir } = made(t);
  assert.deepEqual((await doctor(dir, opts)).map((f) => `${f.rule} ${f.file}`), []);
  const v = await verify(dir, { ...opts, noTest: true });
  assert.deepEqual([v.ok, v.typecheck, v.lint, v.findings], [true, true, true, []]);
  assert.ok(has((await doctor(dir)).map((f) => `${f.rule} ${f.file}`), /arrived\/unknown-release/, 'blocks/RELEASE.json'));
});

test('a safe one-line edit passes, beside what the release already had in the same file', async (t) => {
  const { dir, edit, red } = made(t);
  edit(PAGE, "'People of '", "'Team of '");
  // Inside a function the release already reported as a whole (nothing imports it).
  edit(PAGE, 'nobody imports me', 'still nobody');
  assert.deepEqual(await red(), []);
  const r = await doctorReport(dir, opts);
  assert.match(r.arrivedLine, /1 file\(s\) changed, 0 removed; [1-9]\d* finding/);
  const v = await verify(dir, { ...opts, noTest: true });
  assert.deepEqual([v.ok, v.findings], [true, []]);
});

test('an edit that adds built SQL, a secret, a LIVE host or a type error is red', async (t) => {
  const { dir, edit, red } = made(t);
  const planted = async (from: string, to: string, rule: RegExp, file = PAGE): Promise<void> => {
    git(dir, 'checkout', '-q', '--', 'blocks');
    edit(PAGE, from, to);
    assert.ok(has(await red(), rule, file));
  };
  const built = 'export const who = (db: Db, n: string): unknown => db.query(`SELECT * FROM p WHERE n = \'${n}\'`);';
  await planted('const TABLE', `${built}\nconst TABLE`, /security\/sql-concat/);
  // The change is inside a query the release already had, on a line below the one its finding names.
  await planted('  WHERE active`', "  WHERE active AND name = '${String(db)}'`", /security\/sql-concat/);
  await planted("'People of '", `'${TOKEN}'`, /secret\//);
  await planted("'People of '", `'https://${HOST}/'`, /live\/host-literal/);
  await planted("'People of ' + ctx.name", '7', /typecheck\/TS2322/);
  await planted('export const title', '// @ts-nocheck\nexport const title', /types\/ts-suppression|suppress\//);
  // The error lands in a file nobody touched.
  await planted('name: string };', 'name: string; extra: number };', /typecheck\/TS2/, SERVER);
});

test("the folder is no hiding place: a client's own file in it is judged, and a list edited to fit counts for nothing", async (t) => {
  const { dir, edit, red } = made(t);
  const bad = 'export const who = (db: { query(s: string): unknown }, n: string): unknown => db.query(`SELECT * FROM p WHERE n = \'${n}\'`);\n'
    + 'export const x: number = "s";\n';
  put(dir, { 'blocks/people/src/own.ts': bad });
  const moved = await red();
  assert.ok(has(moved, /security\/sql-concat/, 'blocks/people/src/own.ts'));
  assert.ok(has(moved, /typecheck\/TS2322/, 'blocks/people/src/own.ts'));
  // The same file put on the list with its own hash.
  edit('blocks/RELEASE.json', '"files": {', `"files": {\n    "people/src/own.ts": "${sha256(bad)}",`);
  const forged = await red();
  assert.ok(has(forged, /arrived\/unknown-release/, 'blocks/RELEASE.json'));
  assert.ok(has(forged, /security\/sql-concat/, 'blocks/people/src/own.ts'));
});

test('a query the release built stops being the same one when the function that feeds it changes', async (t) => {
  const { dir, edit, red } = made(t);
  edit(PAGE, 'export const all = (db: Db): unknown', 'export const all = (db: Db, TABLE: string): unknown');
  assert.ok(has(await red(), /security\/sql-concat/, PAGE));
  git(dir, 'checkout', '-q', '--', 'blocks');
  put(dir, { 'blocks/.base/own.ts': 'export const x = 1;\n' });
  assert.ok(has(await red(), /arrived\/stray-base/, 'blocks/.base/own.ts'));
});

test('a published example key passes only as published: not moved, not copied', async (t) => {
  const { dir, red } = made(t);
  put(dir, { 'blocks/people/test/copy.ts': RELEASED['people/test/example.ts'] ?? '' });
  assert.ok(has(await red(), /secret\//, 'blocks/people/test/copy.ts'));
});

test('without the released text a changed file is judged in full, until the text is kept from the release', async (t) => {
  const { dir, edit, red } = made(t);
  edit(PAGE, "'People of '", "'Team of '");
  git(dir, 'add', '-A');
  // As after an upgrade that merged an edit: the history holds the merged text and never the released one.
  git(dir, 'commit', '--amend', '-qm', 'merged');
  git(dir, 'reflog', 'expire', '--expire=now', '--all');
  git(dir, 'gc', '-q', '--prune=now');
  const lost = await red();
  assert.ok(has(lost, /arrived\/no-base/, PAGE));
  assert.ok(has(lost, /security\/sql-concat/, PAGE));
  const release = makeTmp(t, 'release-');
  mkdirSync(join(release, 'people/src'), { recursive: true });
  writeFileSync(join(release, 'people/src/page.ts'), RELEASED['people/src/page.ts'] ?? '');
  assert.deepEqual(readArrived(dir, { releases, toolRoot: KIT_ROOT }).keep(release), { kept: [PAGE], lost: [] });
  assert.deepEqual(await red(), []);
});

test('a removed release file shows what it breaks', async (t) => {
  const { dir, red } = made(t);
  rmSync(join(dir, PAGE));
  assert.ok(has(await red(), /typecheck\/TS2307/, SERVER));
});

test("Bedrock's own list reads", () => {
  const known = publishedReleases().flatMap((r) => r.releases.map((x) => `${r.by} ${x.tag}`));
  assert.ok(known.includes('siso-blocks v0.5.0'), known.join(', '));
});
