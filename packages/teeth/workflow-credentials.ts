// A job that installs or builds the project runs code anybody can change in a pull request (a dependency's install script, a
// test, a build plugin). Such a job holds no write token and no deploy secret, and a secret reaches only the one step that needs it.
// Adapted from pingdotgg/t3code .github/scripts/workflow-credentials.test.cjs @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.;
// THIRD_PARTY_NOTICES.md): its per-file asserts become four rules any workflow can be read against.
//   node packages/teeth/workflow-credentials.ts [DIR...]   exit 0 clean, 1 findings, 2 nothing to read
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatV2Finding, type V2Finding as Finding } from '../gates/index.ts';
import { workflowJobs } from './workflow-and-lint-lock.ts';

const SEE = 'packages/teeth/workflow-credentials.ts';
/** A run line that executes the repo's own code or its dependencies' scripts: a known runner ... */
const PROJECT_CODE = /(?:^|[\s;&|(])(?:npm|npx|pnpm|yarn|bun|bunx|vp|node|deno|tsx|make|cargo|go|pip3?|uv|poetry|python3?|pytest|eas)\s/m;
/** ... or a script named by its path. */
const SCRIPT = /(?:^|[\s;&|(])(?:(?:ba|z)?sh\s+(?:-\w+\s+)*[\w./-]+\.sh|\.\/[\w./-]+)(?=[\s;&|)]|$)/m;
/** A dependency install that runs lifecycle scripts. */
const INSTALL = /(?:^|[\s;&|(])(?:npm (?:ci|install|i)|pnpm (?:install|i)|yarn(?: install)?|bun (?:install|i)|pip3? install|uv sync|poetry install)(?=\s|$)/m;
const SECRET = /\$\{\{[^}]*\bsecrets\.(?!GITHUB_TOKEN\b)([\w-]+)/g;
/** What a write scope lets the code in that job do. A scope not named here is still reported, by its name. */
const CAN: Readonly<Record<string, string>> = {
  'write-all': 'change anything in the repository', contents: 'push commits and tags', 'an app token': 'do whatever that app may',
  statuses: 'report a passing status', checks: 'report a passing check', 'pull-requests': 'edit and approve pull requests',
  issues: 'edit issues and comments', actions: 'cancel and re-run workflows', packages: 'publish packages', deployments: 'report a deployment',
  'id-token': 'sign in to a cloud account as this repository',
};
/** The write scopes a job holds: named in its permissions, or taken from an app token one of its steps mints. */
const writesIn = (permissions: string, job: string): string[] => [
  ...(/\bwrite-all\b/.test(permissions) ? ['write-all'] : []),
  ...[...permissions.matchAll(/([\w-]+)['"]?\s*:\s*['"]?write\b/g)].map((m) => m[1] ?? ''),
  ...(job.includes('create-github-app-token') ? ['an app token'] : []),
];

const finding = (file: string, line: number, rule: string, message: string, fix: string): Finding => ({
  gate: 'workflow-credentials', rule: `ci/${rule}`, file, line, message, fix, see: SEE, severity: 'error', kind: 'safety',
});
const secretsIn = (text: string): string[] => [...new Set([...text.matchAll(SECRET)].map((m) => m[1] ?? ''))];

/** The block under a top-level key (`permissions`, `env`), outside the jobs. */
function topLevel(text: string, key: string): { line: number; text: string } | null {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^\S/.test(l) && !l.startsWith('#'));
  return { line: at + 1, text: lines.slice(at, end < 0 ? undefined : end).join('\n') };
}

export function checkWorkflowCredentials(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const topPerms = topLevel(text, 'permissions'), topEnv = topLevel(text, 'env');
  for (const name of secretsIn(topEnv?.text ?? '')) {
    out.push(finding(file, topEnv?.line ?? 1, 'secret-in-workflow-env', `secret ${name} is in the workflow's env, so every step of every job can read it.`,
      `move ${name} into the env of the one step that needs it.`));
  }
  const jobs = workflowJobs(text);
  if (jobs.length === 0) {
    out.push(finding(file, 1, 'unread-workflow', 'no job could be read from this workflow, so nothing in it was checked.',
      'write `jobs:` as a block mapping (one job per indented key); a vacuous green is red.'));
  }
  for (const job of jobs) {
    const field = (key: string) => job.fields.find((f) => f.key === key);
    if (field('uses') !== undefined) continue; // a reusable workflow declares its own jobs
    if (job.steps.length === 0) {
      out.push(finding(file, job.line, 'unread-job', `no step of job ${job.name} could be read, so nothing in it was checked.`,
        'write `steps:` as a block list (`- run: ...`, `- uses: ...`); a vacuous green is red.'));
      continue;
    }
    const perms = field('permissions'), env = field('env');
    const permText = (perms ? [perms.head, ...perms.body].join('\n') : topPerms?.text ?? null)?.replace(/(^|\s)#.*$/gm, '') ?? null;
    const runs = job.steps.flatMap((s) => s.runs.map((r) => r.text)).join('\n');
    const localAction = job.steps.some((s) => s.fields.some((f) => f.key === 'uses' && /^\s*['"]?\.\//.test(f.head)));
    const runsCode = PROJECT_CODE.test(runs) || SCRIPT.test(runs) || localAction;
    if (permText === null) {
      out.push(finding(file, job.line, 'undeclared-permissions',
        `job ${job.name} declares no permissions, so its token gets the repository default, which may write.`,
        `give ${job.name} (or the workflow) a permissions block naming only what it reads and writes.`));
    } else if (runsCode) {
      const writes = writesIn(permText, job.body);
      if (writes.length > 0) {
        out.push(finding(file, perms?.line ?? topPerms?.line ?? job.line, 'write-token-runs-code',
          `job ${job.name} runs project code while it holds ${writes.map((w) => `${w} (can ${CAN[w] ?? 'write there'})`).join(', ')}.`,
          `split ${job.name}: build and test in a read-only job, and write from a job that runs only pinned actions and git.`));
      }
    }
    for (const name of secretsIn(env ? [env.head, ...env.body].join('\n') : '')) {
      out.push(finding(file, env?.line ?? job.line, 'secret-in-job-env', `secret ${name} is in job ${job.name}'s env, so every step of it can read it.`,
        `move ${name} into the env of the one step in ${job.name} that needs it.`));
    }
    for (const step of job.steps) {
      const body = step.fields.map((f) => [f.head, ...f.body].join('\n')).join('\n');
      const held = secretsIn(body), run = step.runs.map((r) => r.text).join('\n');
      const install = INSTALL.exec(run);
      if (held.length > 0 && install && !/--ignore-scripts\b/.test(run)) {
        out.push(finding(file, step.line, 'secret-with-install',
          `a step in ${job.name} holds ${held.join(', ')} while \`${install[0].trim()}\` runs dependency scripts.`,
          'install in an earlier step with --ignore-scripts, or pass the secret only to the step that uses it.'));
      }
    }
  }
  return out.toSorted((a, b) => a.line - b.line);
}

function workflowFiles(dir: string): string[] {
  const wf = join(dir, '.github', 'workflows');
  try {
    return readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).toSorted().map((f) => join(wf, f));
  } catch {
    return [];
  }
}

function main(argv: readonly string[]): number {
  const dirs = argv.length > 0 ? argv : ['.'];
  let read = 0, found = 0;
  for (const dir of dirs.map((d) => resolve(d))) {
    for (const path of workflowFiles(dir)) {
      read++;
      const file = relative(dir, path);
      for (const f of checkWorkflowCredentials(file, readFileSync(path, 'utf8'))) {
        found++;
        process.stdout.write(`${dirs.length > 1 ? `${dir}: ` : ''}${formatV2Finding(f)}\n`);
      }
    }
  }
  if (read === 0) {
    process.stderr.write('workflow-credentials: no .github/workflows/*.yml to read; nothing was checked, and a vacuous green is red\n');
    return 2;
  }
  process.stdout.write(`workflow-credentials: ${String(read)} workflow(s), ${String(found)} finding(s)\n`);
  return found > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) process.exitCode = main(process.argv.slice(2));
