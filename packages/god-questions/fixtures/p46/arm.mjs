// P-46 arm setup: node arm.mjs <full|domain|minimal> [domain-skill,...]. Builds $CONFIG_DIR/skills (the agent's
// CLAUDE_CONFIG_DIR) from $SKILLS_SRC (default ~/.claude/skills). AGENTS.md and CLAUDE.md are never touched.
//   full     every installed skill, as is (the status quo)
//   domain   the same files, but every skill outside the domain list gets disable-model-invocation: true
//   minimal  zero skills: empty config skills and the checkout's .claude/.agents/.codex skills removed
// Auth comes from the seat's env (CLAUDE_CODE_OAUTH_TOKEN), never copied into the cell.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const arm = process.argv[2];
const domain = new Set((process.argv[3] ?? '').split(',').filter(Boolean));
const cfg = process.env.CONFIG_DIR;
const work = process.env.WORK_DIR;
if (!['full', 'domain', 'minimal'].includes(arm ?? '') || !cfg || !work) { process.stderr.write('arm.mjs: usage arm.mjs <full|domain|minimal> [skills]; needs CONFIG_DIR and WORK_DIR\n'); process.exit(2); }
const dst = join(cfg, 'skills');
mkdirSync(dst, { recursive: true });
const repoSkillDirs = ['.claude', '.agents', '.codex'].map((d) => join(work, d, 'skills'));
if (arm === 'minimal') {
  for (const d of repoSkillDirs) rmSync(d, { recursive: true, force: true });
  process.exit(0);
}
const src = process.env.SKILLS_SRC ?? join(homedir(), '.claude', 'skills');
if (existsSync(src)) cpSync(src, dst, { recursive: true, dereference: true });
if (arm === 'domain') {
  for (const dir of [dst, ...repoSkillDirs]) {
    if (!existsSync(dir)) continue;
    for (const s of readdirSync(dir)) {
      const f = join(dir, s, 'SKILL.md');
      if (domain.has(s) || !existsSync(f)) continue;
      const t = readFileSync(f, 'utf8');
      if (!t.startsWith('---\n')) { writeFileSync(f, `---\nname: ${s}\ndisable-model-invocation: true\n---\n${t}`); continue; }
      const end = t.indexOf('\n---', 4);
      const head = t.slice(4, end).split('\n').filter((l) => !l.startsWith('disable-model-invocation:'));
      writeFileSync(f, `---\n${[...head, 'disable-model-invocation: true'].join('\n')}${t.slice(end)}`);
    }
  }
}
