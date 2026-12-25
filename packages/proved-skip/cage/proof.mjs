// proof.mjs <work folder> <index,index,...>:<A|BCD>: each of the fifteen features outside the cage and in it, under four worlds. Only on this branch.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(new URL('.', import.meta.url));
/** A and B are the two seeds: another date, other random bytes, other process numbers. In C ten seconds of elapsed time go by at each look, and in D
 *  ten seconds of the date: a verdict that rests on how long something took, or how old it is, is another one there. */
export const ROWS = { A: ['1766534400-a', '1000-1-1'], B: ['1800000000-b', '5000-1-1'], C: ['1766534400-a', '1000-10000000-1'], D: ['1766534400-a', '1000-1-10000000'] };
/** The process numbers of a run, without those Go's runtime asks for at every start for its own signals: taken not to matter, as git's are. A, C and D
 *  start at the same number, but threads take numbers too, so after a program with many threads or in a race they still move: compare them. */
const GO = /^\d+ (tsc|tsgo|tsgolint|esbuild|gitleaks|actionlint|caddy|restic)$/;
export const numbersOf = (r) => r.numbers.filter((n) => !GO.test(n)).toSorted().join();
let runs = 0;
export async function caged(row, { tree, keep, command, env = {}, longest = 420_000 }) {
  const store = `${keep}/store`, [world, cage] = ROWS[row], log = `${keep}/${row}-${++runs}.out`;
  mkdirSync(store, { recursive: true });
  const said = () => { try { return readFileSync(`${store}/said.jsonl`, 'utf8').trimEnd().split('\n'); } catch { return []; } };
  const before = said().length, fd = openSync(log, 'w'), start = performance.now();
  let late = false;
  const code = await new Promise((ok) => {
    const p = spawn('bash', [`${HERE}cage.sh`, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), tree, keep,
      process.execPath, `${HERE}../bin/siso-proved-skip.ts`, store, `--world=${world}`, `--cage=${cage}`, '--', ...command], { stdio: ['ignore', fd, fd] });
    const end = setTimeout(() => { late = true; p.kill('SIGKILL'); }, longest);
    p.on('close', (c) => { clearTimeout(end); ok(c); });
  });
  closeSync(fd);
  const wall = Math.round(performance.now() - start), lines = said(), out = readFileSync(log, 'utf8');
  if (lines.length === before) return { row, exit: code ?? 'killed', wall, ms: wall, would: 'run', why: [], lost: [late ? `it did not end in ${longest / 1000} s, so nothing was kept` : `the cage itself ended with ${code}: ${out.slice(-300)}`], numbers: [], kinds: {}, ...tap(out), log };
  return { row, wall, ...JSON.parse(lines.at(-1)), ...tap(out), log };
}
const tap = (out) => ({ tap: Object.fromEntries([...out.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)].map((m) => [m[1], Number(m[2])])), red: [...out.matchAll(/^ *not ok .*$/gm)].map((m) => m[0].trim().slice(0, 160)).slice(0, 8) });

const FIFTEEN = [
  ['lint.typeaware-and-deadcode', 'test/lint-and-diff.test.ts'], ['tools.siso-check-cache', 'bin/siso-check.test.ts'], ['vaccines.old-bug-replant', 'packages/vaccines/replant.test.ts'],
  ['teeth.locks', 'test/locks.test.ts'], ['db.sql-safety-guard', 'packages/db/sql-safety-gate.test.ts'], ['db.sql-typegen', 'test/sql-typegen.test.ts test/sql-typegen-real.test.ts'],
  ['hear-users.walls', 'packages/hear-users/hear-users.test.ts'], ['ui-verify.siso-ui', 'test/siso-ui.test.ts'], ['truth.connected', 'packages/truth/test/connected.test.ts'],
  ['truth.take-out', 'packages/truth/test/take-out.test.ts'], ['tools.flywheel-fresh', 'bin/siso-flywheel-fresh.test.ts'],
  ['approvals.exact-once', 'packages/approvals/approvals.test.ts packages/approvals/approvals-pg.test.ts'], ['tools.doc-gc', 'test/siso-doc-gc.test.ts'],
  ['db.sql-compat', 'packages/db/sql-compat.test.ts'], ['radar.measured', 'packages/radar/test/radar.test.ts']];
async function main() {
  const [dir, all] = process.argv.slice(2), [which, part] = all.split(':'), tree = process.cwd(), keep = `${dir}/keep`, results = [];
  mkdirSync(keep, { recursive: true });
  const clean = () => { spawnSync('git', ['checkout', '-q', '.']); spawnSync('git', ['clean', '-fdxq', '-e', 'node_modules']); };
  const env = { HOME: process.env.HOME, USER: 'runner', LANG: 'C.UTF-8', TZ: 'UTC', CI: 'true', PATH: process.env.PATH, NODE_COMPILE_CACHE: `${dir}/node-cache`, PG_BIN: '/usr/lib/postgresql/16/bin', SISO_PG_TMP: '/dev/shm', SISO_TIME_SCALE: '4' };
  for (const i of which.split(',').map(Number)) {
    const [id, files] = FIFTEEN[i], command = ['node', '--test', '--test-reporter=tap', ...files.split(' ')], r = { id, files };
    const plain = () => { const start = performance.now(), done = spawnSync(command[0], command.slice(1), { env, encoding: 'utf8', timeout: 420_000, maxBuffer: 1 << 28 }); return { exit: done.status, wall: Math.round(performance.now() - start), ...tap(done.stdout) }; };
    if (part === 'A') { r.warm = plain(); clean(); }
    for (const [key, row] of part === 'A' ? [['A1', 'A'], ['A2', 'A']] : [['B', 'B'], ['C', 'C'], ['D', 'D']]) {
      r[key] = await caged(row, { tree, keep, command });
      const { exit, wall, would, lost, why, tap: t, red, kinds, numbers } = r[key];
      console.log(`${id} ${key}: exit ${exit} ${wall} ms, ${JSON.stringify(t)}, would ${would}, lost ${JSON.stringify(lost.slice(0, 12))}${key === 'A2' ? `, why ${JSON.stringify(why.slice(0, 8))}` : ''}${red.length ? `, red ${JSON.stringify(red)}` : ''} ${JSON.stringify(kinds)} ${numbers.length} numbers`);
    }
    if (part === 'A') { r.plain = plain(); clean(); }
    if (r.plain) console.log(`${id} plain: exit ${r.plain.exit} ${r.plain.wall} ms, ${JSON.stringify(r.plain.tap)}${r.plain.red.length ? ` red ${JSON.stringify(r.plain.red)}` : ''}`);
    if (['A1', 'A2', 'B', 'C', 'D'].some((k) => r[k]?.lost.some((w) => w.startsWith('the cage itself')))) process.exitCode = 1;
    results.push(r); writeFileSync(`${dir}/features-${which.replaceAll(',', '_')}-${part}.json`, JSON.stringify(results));
  }
}
if (process.argv[1]?.endsWith('/proof.mjs')) await main();
