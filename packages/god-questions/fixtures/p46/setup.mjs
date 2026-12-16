// P-46 case setup: node setup.mjs <case>. Runs in $WORK_DIR (empty). Exports the pinned SHA, moves the held-out
// probe files to $CELL_PRIVATE (outside the checkout), applies the seed bug, then commits so `git diff` shows only the agent.
// Fails closed (exit 1) if a seed anchor is missing: a seed that silently no-ops would score a bug-free tree.
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CASES } from './cases.mjs';

const name = process.argv[2] ?? '';
const c = CASES[name];
const work = process.env.WORK_DIR;
const held = process.env.CELL_PRIVATE;
if (!c || !work || !held) { process.stderr.write(`setup.mjs: unknown case ${name} or WORK_DIR/CELL_PRIVATE unset\n`); process.exit(2); }
const projects = process.env.SISO_PROJECTS ?? join(homedir(), 'Projects');
const sh = (cmd) => execSync(cmd, { cwd: work, stdio: ['ignore', 'ignore', 'inherit'], shell: '/bin/sh' });

sh(`git -C "${join(projects, c.repo)}" archive ${c.sha} | tar -x -C .`);
for (const rel of c.hold) {
  mkdirSync(dirname(join(held, rel)), { recursive: true });
  cpSync(join(work, rel), join(held, rel));
  rmSync(join(work, rel));
}
for (const s of c.seed) {
  const f = join(work, s.file);
  const before = readFileSync(f, 'utf8');
  if (!before.includes(s.find)) { process.stderr.write(`setup.mjs: ${name}: seed anchor missing in ${s.file}\n`); process.exit(1); }
  writeFileSync(f, before.replace(s.find, s.replace));
}
sh('git init -q && git add -A && git -c user.name=dev -c user.email=dev@localhost commit -qm "initial import"');
