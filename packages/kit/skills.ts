// Kit skills without copies. A repo names the skills it wants in kit.lock params.skills. Its stamped AGENTS.md then carries one line for
// each, and `node .agents/siso-kit.ts skill <name>` prints the skill from the pinned kit with every kit path filled in. Every coding agent
// reads the same line, nothing is copied into the repo, and an upgrade moves the skill with the kit.
// A skill is offered once its skill.json says `when` to use it. That field is a promise that the skill works outside the kit's own repo.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { field, readJsonOrNull } from '../contract/contract.api.ts';

/** Skill name to its `when`, for every skill in this kit that other repos may use. */
export function offeredSkills(kitRoot: string): ReadonlyMap<string, string> {
  const root = join(kitRoot, 'skills');
  const names = existsSync(root) ? readdirSync(root).toSorted() : [];
  return new Map(names.flatMap((name): [string, string][] => {
    const when = field(readJsonOrNull(join(root, name, 'skill.json')), 'when');
    return typeof when === 'string' && when !== '' ? [[name, when]] : [];
  }));
}

/** Why `skills` cannot go in kit.lock, or null. */
export function skillsProblem(kitRoot: string, skills: unknown): string | null {
  if (!Array.isArray(skills) || new Set(skills).size !== skills.length) return 'params.skills must list each skill name once';
  const offered = offeredSkills(kitRoot);
  const bad: unknown = skills.find((s) => typeof s !== 'string' || !offered.has(s));
  return bad === undefined ? null : `params.skills names ${JSON.stringify(bad)}, which this kit does not offer (${[...offered.keys()].join(', ')})`;
}

/** The AGENTS.md section for the chosen skills; empty when a repo chose none. */
export function skillIndex(kitRoot: string, skills: readonly string[]): string {
  if (skills.length === 0) return '';
  const offered = offeredSkills(kitRoot);
  return '\n## Skills\n\nBefore a task that matches a line below, run `node .agents/siso-kit.ts skill <name>` and follow what it prints.\n\n'
    + skills.map((s) => `- \`${s}\`: ${offered.get(s) ?? ''}\n`).join('');
}

/** One skill, ready to run from the caller's repo: no frontmatter, and every kit path in full, since each agent command starts a new shell. */
export function skillText(kitRoot: string, name: string): string {
  const dir = join(kitRoot, 'skills', name);
  const body = readFileSync(join(dir, 'SKILL.md'), 'utf8').replace(/^---\n[\s\S]*?\n---\n+/, '');
  return `Skill files: ${dir}\nRun its commands from your own repo.\n\n${body.replaceAll(/\$\{FLEET:-\$PWD\}|\$FLEET\b/g, () => kitRoot)}`;
}

/** `siso-kit skill [name]`: print one skill, or list what this kit offers. */
export function skillMain(kitRoot: string, args: readonly string[]): number {
  const offered = offeredSkills(kitRoot);
  const [name] = args;
  if (args.length > 1 || (name !== undefined && !offered.has(name))) {
    process.stderr.write(`usage: siso-kit skill [${[...offered.keys()].join('|')}]\n`);
    return 2;
  }
  if (name === undefined) for (const [skill, when] of offered) process.stdout.write(`${skill.padEnd(24)} ${when}\n`);
  else process.stdout.write(skillText(kitRoot, name));
  return 0;
}
