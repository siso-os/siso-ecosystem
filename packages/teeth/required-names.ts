// The checks main asks for, `fast` and `certified`, are known to GitHub by name alone. A second job with one of those names in any workflow
// could answer for the real one, and so could a token that may write checks or statuses. So each name is given once, in the workflow that
// earns it, and what cannot be read for certain is red: a name put together at run time, a workflow called from elsewhere, an alias, a merge.
import type { V2Finding as Finding } from '../gates/index.ts';
import { workflowJobs } from './workflow-and-lint-lock.ts';

const finding = (file: string, line: number, message: string, fix: string): Finding => ({
  gate: 'workflow-lock', rule: 'workflow/required-name', file, line, message, fix, see: 'packages/teeth/required-names.ts', severity: 'error', kind: 'safety',
});

const REQUIRED: ReadonlySet<string> = new Set(['fast', 'certified']);
/** A key as every reader reads it: no quotes, no alias, nothing behind it but an anchor or a comment. */
const JOB = /^[\w-]+:(?:\s+&[\w-]+)?(?:\s+#.*)?$/;
const FIELD = /^(?:[\w-]+:(?:\s|$)|- |-$)/;
const NAME = /^(['"]?)([\w][\w .,:()+/-]*)\1(?:\s+#.*)?$/;
const GRANT = /^\s*([\w-]+): (read|write|none)(?:\s+#.*)?$/;
const indentOf = (line: string): number => line.length - line.trimStart().length;
const said = (line: string): boolean => line.trim() !== '' && !line.trimStart().startsWith('#');

/** The lines at the outermost column of a block, or left of it, that are not written the plain way. */
function odd(lines: readonly string[], plain: RegExp): number[] {
  const column = indentOf(lines.find(said) ?? '');
  return lines.flatMap((l, i) => (said(l) && indentOf(l) <= column && !(indentOf(l) === column && plain.test(l.trim())) ? [i] : []));
}

/** What one `permissions` block grants that could report a check, or null when it is written in a way this cannot read. */
function reports(head: string, body: readonly string[]): string[] | null {
  const value = head.replace(/(?:^|\s)#.*$/, '').trim();
  if (value === 'read-all' || value === '{}') return [];
  const grants = body.filter(said).map((l) => GRANT.exec(l));
  if (value !== '' || grants.length === 0 || grants.includes(null)) return null;
  return grants.flatMap((g) => (g?.[2] === 'write' && /^(?:checks|statuses)$/.test(g[1] ?? '') ? [g[1] ?? ''] : []));
}

/** Over every workflow of a repo; `owner` is the one that earns the two names. */
export function checkRequiredNames(files: ReadonlyMap<string, string>, owner: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const [file, text] of files) {
    const red = (line: number, message: string, fix: string): void => { out.push(finding(file, line, message, fix)); };
    const lines = text.split(/\r?\n/), jobs = workflowJobs(text);
    const at = lines.findIndex((l) => /^jobs:(?:\s+#.*)?$/.test(l));
    const rest = lines.slice(at + 1), end = rest.findIndex((l) => /^[\w'"]/.test(l)), block = end < 0 ? rest : rest.slice(0, end);
    if (at < 0 || jobs.length === 0 || /\r(?!\n)/.test(text)) {
      red(1, 'its jobs cannot be read, so nobody knows which checks it reports.', 'write `jobs:` as a plain block, one job per indented key.');
      continue;
    }
    for (const i of odd(block, JOB)) {
      red(at + i + 2, 'a job is not written as a plain `name:` with its block below.', 'write the job out, without quotes, alias or merge.');
    }
    const grant = (line: number, head: string, body: readonly string[]): void => {
      const may = reports(head, body);
      if (may === null) red(line, 'these permissions cannot be read.', 'write one `scope: read` or `scope: write` per line.');
      else if (may.length > 0) {
        red(line, `its token may write ${may.join(' and ')}: a step could report \`certified\` by itself.`, `drop ${may.join(' and ')}: write.`);
      }
    };
    const top = lines.findIndex((l) => l.startsWith('permissions:'));
    if (top >= 0) {
      const after = lines.slice(top + 1), stop = after.findIndex((l) => /^[^\s#]/.test(l));
      grant(top + 1, (lines[top] ?? '').slice('permissions:'.length), stop < 0 ? after : after.slice(0, stop));
    }
    for (const job of jobs) {
      for (const i of odd(job.body.split('\n'), FIELD)) {
        red(job.line + i + 1, `a line of job ${job.name} is not a plain key.`, 'write it out, without quotes, alias or merge.');
      }
      const field = (key: string) => job.fields.find((f) => f.key === key);
      const name = field('name'), own = field('permissions'), called = field('uses');
      if (called) {
        red(called.line, `job ${job.name} calls a workflow from elsewhere: the names of its checks are not in this file.`, 'write its steps here.');
      }
      if (own) grant(own.line, own.head, own.body);
      else if (top < 0) {
        red(job.line, `job ${job.name} names no permissions: the default may write checks.`, 'add a `permissions:` block with `contents: read`.');
      }
      const shown = name ? NAME.exec(name.head)?.[2]?.trim() : job.name;
      if (shown === undefined || name?.body.some(said)) {
        red(name?.line ?? job.line, `the name of job ${job.name} is put together or cannot be read: nobody knows what it becomes.`,
          'give it one plain name, or none.');
      }
      for (const check of new Set([job.name, shown ?? ''].map((n) => n.toLowerCase()).filter((n) => REQUIRED.has(n)))) {
        if (file === owner && !seen.has(check)) seen.add(check);
        else red(job.line, `a second job answers to \`${check}\`, which main asks for by name alone.`, `give it another name: only ${owner} reports ${check}.`);
      }
    }
  }
  return out;
}

/** Landings wait for the machines that every workflow draws from, about 20. One that no landing asks for takes two at most: on 24 Dec 2026 such
 *  work held some 40% of them while the ten slowest landings waited 4 to 14 minutes. `proved-cores.yml` runs 15 formal cores on PRs touching
 *  `packages/formal/*-core/**` and is bounded at 8 so landings still have 12+ slots free. */
export function checkMachines(files: ReadonlyMap<string, string>, owner: string): Finding[] {
  return [...files].filter(([file]) => file !== owner).flatMap(([file, text]) => workflowJobs(text).flatMap((job) => {
    const strategy = job.fields.find((f) => f.key === 'strategy'), body = strategy?.body.filter(said) ?? [];
    const cap = /(?:^|\/)proved-cores\.ya?ml$/.test(file) ? /^\s*max-parallel: [1-8](?:\s+#.*)?$/ : /^\s*max-parallel: [12](?:\s+#.*)?$/;
    if (!strategy || body.some((l) => cap.test(l)) || !/matrix/.test([strategy.head, ...body].join('\n'))) return [];
    const limit = /(?:^|\/)proved-cores\.ya?ml$/.test(file) ? '8' : '2';
    return [{ ...finding(file, strategy.line, `no landing asks for job ${job.name}, yet its matrix may take every machine that landings wait for.`,
      `add \`max-parallel: ${limit}\` to its strategy.`), rule: 'workflow/takes-the-machines' }];
  }));
}

const WRITES_CACHE = /^(['"]?)actions\/cache(?!\/restore@)/i;
/** Only a landing, for the owner's push trigger is main's alone, and nothing after it that could let another event in. */
const ON_LANDING = /^github\.event_name == 'push'(?: && [^|]*)?$/;
const MAIN_ONLY = /^ {2}push:\n {4}branches: \[main\]$/m;
/** What a job may hand on that no other job runs: notes in the checkout, and Node's compiled code. */
const NOTES = /^(?:\.out|\/tmp)\/(?!.*\.\.)[\w./-]+$/;

/** The paths a cache step names, or none when they are written in a way this cannot read. */
function cachePaths(body: readonly string[]): string[] {
  const lines = body.filter(said), at = lines.findIndex((l) => /^\s*path:/.test(l)), column = indentOf(lines[at] ?? '');
  const value = (lines[at] ?? '').trim().slice('path:'.length).trim();
  if (value !== '|') return value === '' ? [] : [value];
  const rest = lines.slice(at + 1), end = rest.findIndex((l) => indentOf(l) <= column);
  return (end < 0 ? rest : rest.slice(0, end)).map((l) => l.trim());
}

/** The packages and the tools a job finds in a cache are programs it runs, so only a landing may write them: a job that runs a change's own
 *  tests could leave another program there. And only what main saved can be read by the next run, whichever it is. */
export function checkCacheWriters(files: ReadonlyMap<string, string>, owner: string): Finding[] {
  return [...files].flatMap(([file, text]) => workflowJobs(text).flatMap((job) => job.steps.flatMap((step) => {
    const field = (key: string) => step.fields.find((f) => f.key === key);
    if (!WRITES_CACHE.test(field('uses')?.head ?? '')) return [];
    if (file === owner && MAIN_ONLY.test(text) && ON_LANDING.test(field('if')?.head ?? '')) return [];
    const paths = cachePaths(field('with')?.body ?? []);
    if (paths.length > 0 && paths.every((p) => NOTES.test(p))) return [];
    return [{ ...finding(file, step.line, `job ${job.name} writes a cache that other jobs run programs from.`,
      `use actions/cache/restore: only \`plan\` in ${owner} saves programs, with \`if: github.event_name == 'push'\`.`), rule: 'workflow/cache-writer' }];
  })));
}
