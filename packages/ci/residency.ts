// The optional data fence of a repository: `local_only` work never runs on, or reports to, somebody else's machine.
// A finding names the variable or file, never its value.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findSecrets, isRecord } from '../contract/contract.api.ts';
import { laneGlob } from './lane-gate.ts';
import { globMatch } from './glob.ts';

export interface Residency {
  readonly mode: 'cloud_ok' | 'local_only';
  /** The owner states that every fixture is made up, so a hosted runner may see the checkout. */
  readonly syntheticOnly: boolean;
  /** Files or folders, as globs, that may not exist in the checkout. */
  readonly forbiddenPaths: readonly string[];
}

export type ResidencyRule = 'cloud-offload-env' | 'hosted-runner' | 'secret-in-worker-env' | 'forbidden-path';
export interface ResidencyFinding { readonly rule: ResidencyRule; readonly name: string }

export function readResidency(value: unknown): Residency | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).some(key => !['mode', 'syntheticOnly', 'forbiddenPaths'].includes(key))) throw new Error('invalid residency');
  const { mode, syntheticOnly = false, forbiddenPaths = [] } = value;
  if (mode !== 'cloud_ok' && mode !== 'local_only') throw new Error('residency.mode must be cloud_ok or local_only');
  if (typeof syntheticOnly !== 'boolean') throw new Error('residency.syntheticOnly must be boolean');
  if (!Array.isArray(forbiddenPaths)) throw new Error('residency.forbiddenPaths needs a list');
  return { mode, syntheticOnly, forbiddenPaths: forbiddenPaths.map((path: unknown) => laneGlob(path, 'residency.forbiddenPaths')) };
}

export interface ResidencyFacts {
  /** Environment of the runner. */
  readonly env: NodeJS.ProcessEnv;
  /** Environment the checks receive. */
  readonly workerEnv: NodeJS.ProcessEnv;
  readonly runsOn: string;
  /** Files and folders in the checkout, also the ones Git ignores. */
  readonly files: Iterable<string>;
}

const OFFLOAD = /^SISO_R2_/;
const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)$|^(?:AWS|GCP|AZURE)_|^SISO_CI_SIGNING/i;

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

const SHOWN = 20;
/** The stage `siso ci run` records. */
export function checkResidency(policy: Residency, repo: string, env: NodeJS.ProcessEnv, workerEnv: NodeJS.ProcessEnv, runsOn: string) {
  const findings = residencyFindings(policy, { env, workerEnv, runsOn, files: policy.forbiddenPaths.length ? checkoutFiles(repo) : [] });
  return { ok: !findings.length, mode: policy.mode, found: findings.length, findings: findings.slice(0, SHOWN) };
}
