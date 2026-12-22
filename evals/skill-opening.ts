#!/usr/bin/env node
// skill-opening: do fresh agents open the right kit skill from its one line in AGENTS.md (docs/adr/ADR-007)? It stamps a
// small repo that names every offered skill, gives each agent one task, and stops it once the right skill is open.
//   node evals/skill-opening.ts [--agents claude,codex] [--reps 1] [--jobs 4]
// Prints one JSON row per run, then the totals. Exit 1: an agent misses ADR-007's limits. Exit 2: a run never worked.
// It runs real agents on the caller's own login, so CI never starts it.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../packages/contract/contract.api.ts';
import { init } from '../packages/kit/index.ts';

/** ADR-007: the right skill opens at least 8 times in 10, and at most 1 task in 10 that needs none opens one. */
const LIMITS = { right: 0.8, needless: 0.1 } as const;
const TIMEOUT_MS = 240_000;
export interface Row {
  readonly agent: string; readonly want: string | null; readonly opened: readonly string[]; readonly worked: boolean; readonly seconds: number;
}
export interface Total { readonly agent: string; readonly right: string; readonly needless: string; readonly failed: number; readonly ok: boolean }

const AGENTS: Readonly<Record<string, (task: string) => string[]>> = {
  claude: (task) => ['claude', '-p', task, '--model', 'sonnet', '--max-turns', '16', '--output-format', 'stream-json', '--verbose',
    '--setting-sources', 'project', '--permission-mode', 'acceptEdits', '--allowedTools',
    'Read,Write,Edit,Glob,Grep,Bash(node:*),Bash(ls:*),Bash(cat:*),Bash(git:*)'],
  codex: (task) => ['codex', 'exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-c', 'model_reasoning_effort="low"', task],
};

export interface Tasks {
  readonly repo: Readonly<Record<string, string>>; readonly skills: Readonly<Record<string, string>>; readonly none: readonly string[];
}
export function readTasks(): Tasks {
  const d = parseJson(readFileSync(join(import.meta.dirname, 'skill-opening.json'), 'utf8'));
  if (!isRecord(d) || !isRecord(d['repo']) || !isRecord(d['skills']) || !Array.isArray(d['none'])) {
    throw new Error('skill-opening.json needs "repo", "skills" and "none"');
  }
  const repo = Object.entries(d['repo']).map(([path, lines]) => [path, Array.isArray(lines) ? `${lines.join('\n')}\n` : String(lines)]);
  const skills = Object.entries(d['skills']).map(([name, task]) => [name, String(task)]);
  return { repo: Object.fromEntries(repo), skills: Object.fromEntries(skills), none: d['none'].map(String) };
}

/** The kit skills one line of an agent's JSON output opens: the launcher's `skill <name>`, or the skill file itself. */
export function openedIn(line: string): string[] {
  if (!line.startsWith('{')) return [];
  const d = parseJson(line);
  if (!isRecord(d)) return [];
  const content = isRecord(d['message']) ? d['message']['content'] : null;
  const uses = d['type'] === 'assistant' && Array.isArray(content) ? content.filter((c) => isRecord(c) && c['type'] === 'tool_use') : [];
  const calls = uses.map((c) => JSON.stringify(c.input));
  const item = d['item'];
  if (isRecord(item) && item['type'] === 'command_execution') calls.push(String(item['command']));
  return calls.flatMap((c) => [...c.matchAll(/siso-kit\.ts skill ([a-z][a-z0-9-]*)|skills\/([a-z][a-z0-9-]*)\/SKILL\.md/g)].map((m) => m[1] ?? m[2] ?? ''));
}

export function totals(rows: readonly Row[]): Total[] {
  return [...new Set(rows.map((r) => r.agent))].map((agent) => {
    const ran = rows.filter((r) => r.agent === agent && r.worked);
    const need = ran.filter((r) => r.want !== null), none = ran.filter((r) => r.want === null);
    const right = need.filter((r) => r.want !== null && r.opened.includes(r.want)).length, needless = none.filter((r) => r.opened.length > 0).length;
    const failed = rows.filter((r) => r.agent === agent).length - ran.length;
    const ok = failed === 0 && need.length > 0 && right >= need.length * LIMITS.right && needless <= none.length * LIMITS.needless;
    return { agent, right: `${right}/${need.length}`, needless: `${needless}/${none.length}`, failed, ok };
  });
}

function run(agent: string, want: string | null, task: string, dir: string): Promise<Row> {
  const [bin = '', ...args] = AGENTS[agent]?.(task) ?? [];
  const t0 = performance.now(), opened = new Set<string>();
  return new Promise((done) => {
    const p = spawn(bin, args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    let tail = '', acted = false, stopped = false;
    const stop = (): void => {
      if (stopped || p.pid === undefined) return;
      stopped = true;
      try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } // the group is already gone when the agent has just ended
    };
    const timer = setTimeout(stop, TIMEOUT_MS);
    // An agent that acted and ran out of time counts as it stands: without the right skill it is a miss. One that never acted
    // (no login, no network) says nothing about skills.
    const finish = (): void => {
      clearTimeout(timer);
      done({ agent, want, opened: [...opened], worked: acted, seconds: Math.round((performance.now() - t0) / 1000) });
    };
    p.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop() ?? '';
      for (const l of lines) {
        acted ||= l.includes('"tool_use"') || l.includes('"command_execution"') || l.includes('"file_change"');
        for (const name of openedIn(l)) opened.add(name);
      }
      if (want === null ? opened.size > 0 : opened.has(want)) stop();
    });
    p.on('error', finish).on('close', finish);
  });
}

async function main(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({ args: argv, options: {
    agents: { type: 'string', default: 'claude,codex' }, reps: { type: 'string', default: '1' }, jobs: { type: 'string', default: '4' },
  } });
  const agents = v.agents.split(','), unknown = agents.filter((a) => AGENTS[a] === undefined);
  if (unknown.length > 0) { process.stderr.write(`skill-opening: unknown agent ${unknown.join(', ')}; use ${Object.keys(AGENTS).join(', ')}\n`); return 2; }
  const { repo, skills, none } = readTasks();
  const work = mkdtempSync(join(tmpdir(), 'siso-skill-opening-')), base = join(work, 'base');
  try {
    for (const [rel, text] of Object.entries(repo)) { mkdirSync(join(base, dirname(rel)), { recursive: true }); writeFileSync(join(base, rel), text); }
    init(base, { name: 'demo', role: 'source', liveHosts: [], trunks: [], owners: [], skills: Object.keys(skills) }, { git: true });
    const tasks = [...Object.entries(skills).map(([want, task]) => ({ want, task })), ...none.map((task) => ({ want: null, task }))];
    const queue = agents.flatMap((agent) => Array.from({ length: Number(v.reps) }, () => tasks.map((t) => ({ agent, ...t }))).flat());
    const sum = totals(await mapBounded(queue, Number(v.jobs), async ({ agent, want, task }, i) => {
      const dir = join(work, String(i));
      cpSync(base, dir, { recursive: true });
      const row = await run(agent, want, task, dir);
      process.stdout.write(`${JSON.stringify(row)}\n`);
      return row;
    }));
    for (const t of sum) {
      process.stdout.write(`${t.agent}: right skill ${t.right}, opened when not needed ${t.needless}, failed runs ${t.failed}: ${t.ok ? 'ok' : 'NOT OK'}\n`);
    }
    return sum.some((t) => t.failed > 0) ? 2 : sum.every((t) => t.ok) ? 0 : 1;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
