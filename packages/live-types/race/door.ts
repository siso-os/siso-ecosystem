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
import { CANNOT, twoTrees } from './two-trees.ts';

const [program = '', tree = '', second = ''] = process.argv.slice(2), MS = needed('MS');
const env = { LIVE_HOME: mkdtempSync(join(tmpdir(), 'live-')), LIVE_MIN_FREE: '0' };
const ARGS = ['check', '-p', CONFIG, ...(TYPES ? ['--typeRoots', TYPES] : [])];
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
if (second) await twoTrees({ ask: (of) => ask({}, of), same, check, told, put, gone, rename: renameSync, residents }, tree, second);
const [pid = ''] = await residents();
process.kill(Number(pid), 'SIGKILL');
await same('after it was killed');
await say('stop');
check(await ended(), 'it stops when told');
if (second) {
  await ask({ LIVE_PRESSED: '2', LIVE_PRESSED_S: '3' });
  for (const when of ['on a machine short of memory', 'and asked again']) {
    await same(`${when}: tree 1`);
    await same(`${when}: tree 2`, second);
  }
  const holds = async (): Promise<number> => (await say('status')).split('\n').filter((l) => / files, /.test(l)).length;
  let held = await holds();
  for (let i = 0; i < 30 && held > 1; i++) { await sleep(300); held = await holds(); }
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
