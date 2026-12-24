// The command itself on a throwaway copy of a tree: node door.ts <program> <tree>. Files and configs come, change and go, the resident program
// is killed, and every answer is held against Microsoft's compiler from zero. A second tree, door.ts <program> <tree> <tree 2>, is another
// worktree of the same repo: both are in one program, and neither may ever get the other's answer.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { mapBounded } from '../../contract/contract.api.ts';
import { compiler, CONFIG, errorsIn, needed, run, TYPES } from './race.api.ts';
import type { Run } from './race.api.ts';

const [program = '', tree = '', second = ''] = process.argv.slice(2), MS = needed('MS');
const env = { LIVE_HOME: mkdtempSync(join(tmpdir(), 'live-')), LIVE_MIN_FREE: '0' };
const ARGS = ['check', '-p', CONFIG, ...(TYPES ? ['--typeRoots', TYPES] : [])], CANNOT = 75;
const ask = (more: NodeJS.ProcessEnv = {}, cwd = tree): Promise<Run> => run(program, ARGS, cwd, { ...env, ...more });
const say = async (verb: string): Promise<string> => (await run(program, [verb], tree, env)).out.trim();
let bad = 0;
function check(ok: boolean, line: string): void {
  if (!ok) bad += 1;
  process.stdout.write(`${ok ? 'ok ' : 'BAD'} ${line}\n`);
}
const told = (name: string, r: Run): string => `${name}: ${r.ms.toFixed(0)} ms, exit ${String(r.code)}${r.err ? ` | ${r.err}` : ''}`;

async function same(name: string, of = tree): Promise<void> {
  const mine = await ask({}, of), want = errorsIn((await compiler(MS, of)).out), got = errorsIn(mine.out);
  const ok = got.join('\n') === want.join('\n') && mine.code === (want.length > 0 ? 2 : 0);
  check(ok, `${told(name, mine)}, ${want.length} errors`);
  if (!ok) process.stdout.write(`  mine: ${got.slice(0, 5).join('\n')}\n  want: ${want.slice(0, 5).join('\n')}\n`);
}
/** It must say that it cannot tell. */
async function declines(name: string, more: NodeJS.ProcessEnv = {}, cwd = tree): Promise<void> {
  const r = await ask(more, cwd);
  check(r.code === CANNOT, told(name, r));
}
const at = (f: string, of = tree): string => join(of, f);
const put = (f: string, text: string, of = tree): void => { mkdirSync(dirname(at(f, of)), { recursive: true }); writeFileSync(at(f, of), text); };
const gone = (f: string, of = tree): void => { rmSync(at(f, of), { recursive: true }); };
const residents = async (): Promise<string[]> => (await run('pgrep', ['-f', `serve ${tree}`], tree)).out.trim().split('\n').filter(Boolean);
/** Waits for the resident program to end; the watchdog looks every two seconds. */
async function ended(): Promise<boolean> {
  for (let i = 0; i < 60; i++) { if ((await residents()).length === 0) return true; await sleep(100); }
  return false;
}

const both = async (name: string): Promise<void> => { await same(`${name}: tree 1`); await same(`${name}: tree 2`, second); };
/** Two worktrees in one program. Each step makes the same paths mean something else in each. */
async function twoTrees(): Promise<void> {
  await both('two trees');
  const [pid = ''] = await residents();
  put('live-e/x.ts', "export const x = 'text';\n");
  put('live-e/y.ts', "import { x } from './x.ts';\nexport const y: number = x;\n");
  put('live-e/x.ts', 'export const x = 1;\n', second);
  put('live-e/y.ts', "import { x } from './x.ts';\nexport const y: number = x;\n", second);
  await both('the same path, other text');
  const mixed = await mapBounded(Array.from({ length: 12 }, (_, i) => i % 2), 12, async (i) => ({ i, r: await ask({}, i ? second : tree) }));
  check(mixed.every(({ i, r }) => r.code === (i ? 0 : 2) && r.out.includes('live-e/y.ts') === (i === 0)), '12 ask at once, half in each tree');
  put('live-e/x.ts', 'export const x = 1;\n');
  put('live-e/x.ts', "export const x = 'text';\n", second);
  await both('the texts change places');
  for (let i = 0; i < 60; i++) {
    put(`live-f/f${i}.ts`, `export const f: number = ${i % 9 === 0 ? "'x'" : i};\n`);
    put(`live-f/f${i}.ts`, `export const f: number = ${i % 7 === 0 ? "'x'" : i};\n`, second);
  }
  await both('60 files at once in each, as a branch switch writes them');
  const aside = `${second}-aside`, asked = ask({}, second);
  renameSync(second, aside);
  const late = await asked;
  check(!/live-f\/f9\.ts/.test(late.out), told('a tree is removed while it is asked, and never gets the answer of tree 1', late));
  await same('the other tree goes on');
  renameSync(aside, second);
  await both('it comes back');
  for (const it of [tree, second]) for (const f of ['live-e', 'live-f']) gone(f, it);
  await both('and all of it goes');
  check((await residents())[0] === pid, 'all in one program');
}

await same('from zero');
await same('nothing changed');
put('live-a/one.ts', "import { two } from './two.ts';\nexport const n: number = two;\n");
await same('a new folder, with an import of a file that is not there');
put('live-a/two.ts', "export const two = 'x';\n");
await same('that file comes');
put('live-a/two.ts', 'export const two = 2;\n');
await same('it is mended');
await sleep(400);
await same('asked a moment later');
renameSync(at('live-a/two.ts'), at('live-a/three.ts'));
await same('it is renamed');
put('live-a/.tmp', 'export const two = 3;\n');
renameSync(at('live-a/.tmp'), at('live-a/two.ts'));
await same('it comes back by a rename, as editors save');
put('live-a/two.d.ts', 'export const two: string;\n');
await same('a declaration file of the same name beside it');
gone('live-a/two.ts');
await same('only the declaration file is left');
gone('live-a');
await same('the folder goes');
put('live-g.ts', 'declare global { interface Array<T> { liveOnly: T } }\nexport {};\n');
await same('a file that adds to a global type');
gone('live-g.ts');
await same('and it goes');
put('live-s.ts', 'const liveScript = 1;\nconst name = 2;\n');
await same('a script, which every file can see');
gone('live-s.ts');
put('live-b/package.json', '{"name":"live-b","type":"commonjs"}');
put('live-b/x.ts', 'export const x = import.meta.url;\n');
await same('a package.json that makes a folder CommonJS');
put('live-b/package.json', '{"name":"live-b","type":"module"}');
await same('that package.json changes');
gone('live-b');

const config = readFileSync(at(CONFIG), 'utf8');
const options = (more: string, without = /$^/g): void => {
  put(CONFIG, config.replace(without, '').replace('"compilerOptions": {', `"compilerOptions": { ${more}`));
};
options('"exactOptionalPropertyTypes": false, "noUncheckedIndexedAccess": false,', /"(?:exactOptionalPropertyTypes|noUncheckedIndexedAccess)": true,/g);
await same('looser options in the config');
options('"strict": false,', /"strict": true,/g);
await same('strict goes');
options('"noUnusedLocals": true, "lib": ["es2020"],', /"noUnusedLocals": true,|"lib": \[[^\]]*\],/g);
await same('an older lib');
put(CONFIG, config.replace(/"exclude": \[/, '"exclude": ["bin", '));
await same('fewer files in the config');
options('"isolatedDeclarations": true, "declaration": true,');
await declines('declarations');
options('"noSuchOption": true,');
await declines('an unknown option');
put(CONFIG, '{ "compilerOptions": ');
await declines('half a config');
put(CONFIG, config);
await same('the config as it was');
put(CONFIG, config);
await same('the same config written again');

for (let i = 0; i < 60; i++) put(`live-c/f${i}.ts`, `export const f${i}: number = ${i % 7 === 0 ? "'x'" : i};\n`);
await same('60 files at once');
gone('live-c');
await same('and gone');
put('live-d.ts', "export const d: number = 'x';\n");
const all = await mapBounded(Array.from({ length: 8 }), 8, () => ask());
check(new Set(all.map((r) => r.out)).size === 1 && all.every((r) => r.code === 2), `8 ask at once: exits ${all.map((r) => String(r.code)).join(' ')}`);
gone('live-d.ts');
process.stdout.write(`    ${(await say('status')).replaceAll('\n', ' | ')}\n`);

await declines('a folder without a project', {}, dirname(tree));
if (second) await twoTrees();
const [pid = ''] = await residents();
process.kill(Number(pid), 'SIGKILL');
await same('after it was killed');
await say('stop');
check(await ended(), 'it stops when told');
if (second) {
  await ask({ LIVE_PRESSED: '2', LIVE_PRESSED_S: '3' });
  await both('on a machine short of memory');
  await both('and asked again');
  await sleep(9000);
  const held = (await say('status')).split('\n').filter((l) => / files, /.test(l)).length;
  check(held < 2, `a moment later it holds only the last one: ${held}`);
  await say('stop');
  await ended();
}
const cold = await mapBounded(Array.from({ length: 5 }), 5, () => ask());
check(cold.every((r) => r.code === 0) && (await residents()).length === 1, `5 ask at once with none running: ${(await residents()).length} resident program`);
await say('stop');
await ended();
const over = await ask({ LIVE_MAX_MB: '50' });
check([0, CANNOT].includes(over.code ?? -1) && await ended(), told('above its memory limit it ends', over));
await declines('and is not loaded again for that project', { LIVE_MAX_MB: '50' });
const idle = await ask({ LIVE_IDLE_MIN: '0' });
check([0, CANNOT].includes(idle.code ?? -1) && await ended(), told('when nobody asks it ends', idle));
const full = await ask({ LIVE_PRESSED: '4', LIVE_PRESSED_S: '0' });
check([0, CANNOT].includes(full.code ?? -1) && await ended(), told('when the machine has no memory left it ends', full));
await declines('it does not start on a machine without room', { LIVE_MIN_FREE: '101' });
rmSync(env.LIVE_HOME, { recursive: true });
process.stdout.write(bad > 0 ? `${bad} BAD\n` : 'all ok\n');
process.exitCode = bad > 0 ? 1 : 0;
