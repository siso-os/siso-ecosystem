// The optional data fence of a repository: `local_only` work never runs on, or reports to, somebody else's machine.
// A finding names the variable or file, never its value.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findSecrets, isRecord, unknownKeys } from '../contract/contract.api.ts';
import { laneGlob } from './lane-gate.ts';
import { globMatch } from './glob.ts';

export interface Residency {
  readonly mode: 'cloud_ok' | 'local_only';
  /** The owner states that every fixture is made up, so a hosted runner may see the checkout. */
  readonly syntheticOnly: boolean;
  /** Files or folders, as globs, that may not exist in the checkout. */
  readonly forbiddenPaths: readonly string[];
  /** No workflow of the checkout may name a hosted runner, an upload or a shared cache, and no remote cache may be configured. */
  readonly noEgress?: boolean;
}

export type ResidencyRule = 'cloud-offload-env' | 'hosted-runner' | 'secret-in-worker-env' | 'forbidden-path'
  | 'artifact-upload' | 'remote-cache';
export interface ResidencyFinding { readonly rule: ResidencyRule; readonly name: string }

export function readResidency(value: unknown): Residency | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || unknownKeys(value, ['mode', 'syntheticOnly', 'forbiddenPaths', 'noEgress']).length) throw new Error('invalid residency');
  const { mode, syntheticOnly = false, forbiddenPaths = [], noEgress = false } = value;
  if (mode !== 'cloud_ok' && mode !== 'local_only') throw new Error('residency.mode must be cloud_ok or local_only');
  if (typeof syntheticOnly !== 'boolean') throw new Error('residency.syntheticOnly must be boolean');
  if (typeof noEgress !== 'boolean' || (noEgress && (mode !== 'local_only' || syntheticOnly))) {
    throw new Error('residency.noEgress needs local_only and no syntheticOnly');
  }
  if (!Array.isArray(forbiddenPaths)) throw new Error('residency.forbiddenPaths needs a list');
  return {
    mode, syntheticOnly, forbiddenPaths: forbiddenPaths.map((path: unknown) => laneGlob(path, 'residency.forbiddenPaths')),
    ...(noEgress ? { noEgress } : {}),
  };
}

export interface ResidencyFacts {
  /** Environment of the runner. */
  readonly env: NodeJS.ProcessEnv;
  /** Environment the checks receive. */
  readonly workerEnv: NodeJS.ProcessEnv;
  readonly runsOn: string;
  /** Files and folders in the checkout, also the ones Git ignores. */
  readonly files: Iterable<string>;
  /** Text of the workflows and local actions, by path. Read for `noEgress`. */
  readonly workflows?: Readonly<Record<string, string>>;
}

const OFFLOAD = /^SISO_R2_/;
const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)$|^(?:AWS|GCP|AZURE)_|^SISO_CI_SIGNING/i;

const REMOTE_CACHE = /^(?:TURBO_(?:API|TOKEN|TEAM)|NX_CLOUD_|BAZEL_REMOTE_|SCCACHE_(?:BUCKET|ENDPOINT|GHA|GCS|REDIS|AZURE|WEBDAV|MEMCACHED))/;
/** The label itself. An expression could turn into another one, so it does not count. */
const ownRunner = (text: string): boolean => !text.includes('${{') && /(?:^|[\s[,"'])self-hosted(?=$|[\s\],"'}])/.test(text);
const indent = (line: string): number => line.length - line.trimStart().length;

/** What a workflow would hand to somebody else's machine. A runner that is not plainly `self-hosted` counts as hosted. */
export function workflowEgress(path: string, text: string): ResidencyFinding[] {
  const lines = text.split(/\r?\n/).map(line => line.replace(/(?:^|\s)#.*$/, '')), found: ResidencyFinding[] = [];
  for (const [i, line] of lines.entries()) {
    const add = (rule: ResidencyRule): void => { found.push({ rule, name: `${path}:${String(i + 1)}` }); };
    const depth = indent(line), below = lines.slice(i + 1), end = below.findIndex(next => next.trim() !== '' && indent(next) <= depth && !/^\s*-/.test(next));
    const inside = below.slice(0, end < 0 ? below.length : end).join('\n');
    const label = /\bruns-on["']?\s*:(.*)$/.exec(line)?.[1];
    if (label !== undefined && !ownRunner(label.trim() === '' ? inside : label)) add('hosted-runner');
    for (const [, uses = ''] of line.matchAll(/\buses["']?\s*:\s*["']?([^\s"',}]+)/g)) {
      if (/upload|codecov|coveralls/i.test(uses)) add('artifact-upload');
      if (/cache/i.test(uses)) add('remote-cache');
      // A called workflow picks its own runner unless it is told which.
      if (/\.ya?ml(?:@|$)/.test(uses) && !uses.startsWith('./')) {
        const from = lines.slice(0, i).findLastIndex(before => before.trim() !== '' && indent(before) < depth) + 1;
        const to = below.findIndex(next => next.trim() !== '' && indent(next) < depth);
        const job = lines.slice(from, to < 0 ? lines.length : i + 1 + to);
        if (!job.some(one => ownRunner(/\bruns-on["']?\s*:(.*)$/.exec(one)?.[1] ?? ''))) add('hosted-runner');
      }
    }
    if (/^\s*(?:cache|package-manager-cache)["']?\s*:\s*["']?(?!false\b|["']?\s*$)\S/.test(line) || /\btype=gha\b/.test(line)) add('remote-cache');
  }
  return found;
}

const hosted = (env: NodeJS.ProcessEnv, runsOn: string): boolean => env['GITHUB_ACTIONS'] === 'true'
  && (env['RUNNER_ENVIRONMENT'] === 'github-hosted' || [runsOn, env['SISO_CI_RUNS_ON'] ?? ''].some(label => /^(?:ubuntu|macos|windows)-/.test(label)));

/** Every reason this run would break the fence. Forbidden paths hold in both modes, the rest only for `local_only`. */
export function residencyFindings(policy: Residency, facts: ResidencyFacts): ResidencyFinding[] {
  const found: ResidencyFinding[] = [];
  const set = (env: NodeJS.ProcessEnv) => Object.entries(env).filter((row): row is [string, string] => Boolean(row[1]));
  if (policy.mode === 'local_only') {
    for (const [name] of set(facts.env)) if (OFFLOAD.test(name)) found.push({ rule: 'cloud-offload-env', name });
    if (!policy.syntheticOnly && hosted(facts.env, facts.runsOn)) found.push({ rule: 'hosted-runner', name: facts.runsOn });
    for (const [name, value] of set(facts.workerEnv)) {
      if (SECRET_NAME.test(name) || OFFLOAD.test(name) || findSecrets(value).length) found.push({ rule: 'secret-in-worker-env', name });
    }
  }
  if (policy.noEgress) {
    for (const [name] of [...set(facts.env), ...set(facts.workerEnv)]) if (REMOTE_CACHE.test(name)) found.push({ rule: 'remote-cache', name });
    for (const [path, text] of Object.entries(facts.workflows ?? {})) found.push(...workflowEgress(path, text));
  }
  if (policy.forbiddenPaths.length) {
    const globs = policy.forbiddenPaths.map(glob => glob.toLowerCase());
    for (const name of facts.files) if (globs.some(glob => globMatch(glob, name.toLowerCase()))) found.push({ rule: 'forbidden-path', name });
  }
  return found.toSorted((a, b) => a.rule.localeCompare(b.rule) || a.name.localeCompare(b.name));
}

/** Every file, link and folder below the checkout. Links are named, never followed. A folder it cannot read stops the run. */
export function* checkoutFiles(repo: string, at = ''): Generator<string, void, void> {
  for (const entry of readdirSync(join(repo, at), { withFileTypes: true })) {
    if (at === '' && ['.git', '.out', 'node_modules'].includes(entry.name)) continue;
    const name = at === '' ? entry.name : `${at}/${entry.name}`;
    yield name;
    if (entry.isDirectory()) yield* checkoutFiles(repo, name);
  }
}

function workflowTexts(repo: string): Record<string, string> {
  if (!existsSync(join(repo, '.github'))) return {};
  const names = [...checkoutFiles(repo, '.github')].filter(name => /^\.github\/(?:workflows|actions)\/.+\.ya?ml$/.test(name));
  return Object.fromEntries(names.map(name => [name, readFileSync(join(repo, name), 'utf8')]));
}

const SHOWN = 20;
/** The stage `siso ci run` records. */
export function checkResidency(policy: Residency, repo: string, env: NodeJS.ProcessEnv, workerEnv: NodeJS.ProcessEnv, runsOn: string) {
  const findings = residencyFindings(policy, {
    env, workerEnv, runsOn, files: policy.forbiddenPaths.length ? checkoutFiles(repo) : [],
    ...(policy.noEgress ? { workflows: workflowTexts(repo) } : {}),
  });
  return { ok: !findings.length, mode: policy.mode, found: findings.length, findings: findings.slice(0, SHOWN) };
}
