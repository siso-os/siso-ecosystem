// node replay.mjs <repo> <knip> <siso-knip.ts> <node_modules> <how many> <work dir> <out> <plant every n> -- <knip args>
// The last landings, oldest first, each in an empty folder: bare knip beside knip with kept readings. The store holds what the landings before left.
import { spawnSync } from 'node:child_process'; import { mkdirSync, rmSync, symlinkSync, existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'node:fs'; import { join, dirname } from 'node:path';
const cut = process.argv.indexOf('--'), [repo, knip, door, mods, many, work, out, every] = process.argv.slice(2, cut), args = process.argv.slice(cut + 1);
const git = (d, ...a) => { const r = spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 }); if (r.status) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout; };
const home = join(work, 'store'); mkdirSync(work, { recursive: true }); rmSync(home, { recursive: true, force: true }); writeFileSync(out, '');
const time = (cwd, cmd, env) => { const u = process.resourceUsage, t = performance.now(); // the children's processor time, from the shell's own count
  const r = spawnSync('bash', ['-c', 'TIMEFORMAT="@@%U %S"; time "$@"', '-', ...cmd], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  const m = /@@([\d.]+) ([\d.]+)\s*$/.exec(r.stderr); return { code: r.status, out: r.stdout, err: r.stderr.replace(/\n?@@.*\s*$/, ''), cpu: Number(m?.[1]) + Number(m?.[2]), ms: Math.round(performance.now() - t) }; };
const PLANTS = {
  exports: (f, i) => [f, `\nexport const zzPlant${i} = 1;\n`], types: (f, i) => [f, `\nexport interface ZzPlant${i} { a: 1 }\n`], duplicates: (f, i) => [f, `\nexport const zzOne${i} = 1;\nexport const zzTwo${i} = zzOne${i};\n`],
  unlisted: (f, i) => [f, `\nimport 'zz-plant-${i}';\n`], unresolved: (f, i) => [f, `\nimport './zz-plant-${i}.ts';\n`], binaries: (f, i) => [f, `\nimport { execSync as zzx${i} } from 'node:child_process';\nzzx${i}('zz-plant-${i} x');\n`],
  files: (f, i) => [join(dirname(f), `zz-plant-${i}.ts`), 'export {};\n'], dependencies: () => ['package.json'], enumMembers: (f, i) => [f, `\nexport enum ZzE${i} { One, Two }\nvoid ZzE${i}.One;\n`] };
const list = git(repo, 'rev-list', '--first-parent', '-n', many, 'origin/main').trim().split('\n').reverse(); let k = 0;
for (const [i, sha] of list.entries()) {
  const d = join(work, `w${i % 3 ? 'x'.repeat(i % 3) : ''}`, String(i)); rmSync(d, { recursive: true, force: true }); mkdirSync(dirname(d), { recursive: true });
  git(repo, 'clone', '-q', '-s', '-n', '--no-tags', '.', d); git(d, 'checkout', '-q', '--detach', sha); if (mods && !existsSync(join(d, 'node_modules'))) symlinkSync(mods, join(d, 'node_modules'));
  const both = (what, want) => { const bare = [knip, ...args], kept = [process.execPath, door, knip, ...args], env = { SISO_KNIP: '', SISO_KNIP_HOME: home };
    const [a, b] = i % 2 ? [time(d, bare), time(d, kept, env)] : ((x) => [time(d, bare), x])(time(d, kept, env));
    const same = a.code === b.code && a.out === b.out && a.err === b.err, found = want ? a.out.includes(want) : null;
    appendFileSync(out, JSON.stringify({ i, sha: sha.slice(0, 10), what, same, found, code: a.code, rows: a.out.length, bare: a.cpu, kept: b.cpu, bareMs: a.ms, keptMs: b.ms }) + '\n');
    if (!same) { writeFileSync(`${out}.${i}.${what}.bare`, a.out + a.err); writeFileSync(`${out}.${i}.${what}.kept`, b.out + b.err); } };
  both('landing');
  if (i % Number(every) === 0) {
    const names = Object.keys(PLANTS), kind = names[k++ % names.length]; let done = false;
    // a file an entry reaches and that is no entry: one whose own exports knip counts is found by trying a few
    const src = git(d, 'ls-files', 'packages/*.ts', 'pillars/*.ts', 'apps/*.ts').split('\n').filter((f) => f && !/test|fixture|index\.ts|\/bin\/|\.api\.ts|\.d\.ts/.test(f)); const f = src[(i * 7919) % src.length];
    const [file, more] = PLANTS[kind](f, i), p = join(d, file), was = existsSync(p) ? readFileSync(p, 'utf8') : '';
    if (kind === 'dependencies') { const j = JSON.parse(was); j.devDependencies = { ...j.devDependencies, [`zz-plant-${i}`]: '1' }; writeFileSync(p, JSON.stringify(j, null, 2)); } else writeFileSync(p, was + more);
    both(kind, { exports: `zzPlant${i}`, types: `ZzPlant${i}`, duplicates: `zzTwo${i}`, enumMembers: `ZzE${i}` }[kind] ?? `zz-plant-${i}`);
  }
  rmSync(d, { recursive: true, force: true });
}
const all = readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), land = all.filter((x) => x.what === 'landing'), mid = (l) => l.toSorted((a, b) => a - b)[l.length >> 1], avg = (l) => l.reduce((a, b) => a + b, 0) / l.length;
const size = existsSync(home) ? readdirSync(home, { recursive: true }).reduce((n, f) => { const s = statSync(join(home, f)); return n + (s.isFile() ? s.size : 0); }, 0) : 0;
console.log(JSON.stringify({ landings: land.length, plants: all.length - land.length, plantsSeenByKnip: all.filter((x) => x.found).length, different: all.filter((x) => !x.same).length, red: land.filter((x) => x.code === 1).length, broken: all.filter((x) => x.code > 1).length,
  cpu: { bareMid: mid(land.map((x) => x.bare)), keptMid: mid(land.map((x) => x.kept)), bareAvg: +avg(land.map((x) => x.bare)).toFixed(2), keptAvg: +avg(land.map((x) => x.kept)).toFixed(2), midOfRatios: +mid(land.map((x) => x.kept / x.bare)).toFixed(3) },
  clockMs: { bareMid: mid(land.map((x) => x.bareMs)), keptMid: mid(land.map((x) => x.keptMs)) }, storeMB: +(size / 2 ** 20).toFixed(1) }, null, 1));
