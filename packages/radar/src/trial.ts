import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseStrictJson, sha256, shape } from '../../contract/contract.api.ts';
import type { Candidate, Receipt } from './registry.ts';

const root = join(import.meta.dirname, '../../..');
export interface Trial {
  level: 'pattern' | 'test' | 'gate' | 'package' | 'tool'; revision: string; license: string; target: string;
  baseline: string; metric: string; stage: string; scope: 'pilot' | 'spike' | 'integrated';
}

// Only reviewed local test files are executable. A registry, including --radar-dir, supplies no shell or executable path.
export function parseTrial(repo: unknown, value: unknown) {
  const s = shape(), path = 'trial.';
  const t = s.obj(value, path, ['level', 'revision', 'license', 'target', 'baseline', 'metric', 'stage', 'scope']);
  s.str(t, 'target', path, /^(?:packages\/(?:[\w-]+\/)+[\w-][\w.-]*\.(?:ts|json)|toolchain:[a-z0-9-]+)$/);
  s.str(t, 'level', path, /^(pattern|test|gate|package|tool)$/);
  s.str(t, 'scope', path, /^(pilot|spike|integrated)$/);
  s.str(t, 'revision', path, /^(?!0{40})[a-f0-9]{40}$/);
  for (const k of ['license', 'baseline', 'metric', 'stage']) s.str(t, k, path, /\S/);
  if (typeof repo !== 'string' || !/^https:\/\/github\.com\/[\w-]+\/[\w-][\w.-]*$/.test(repo)) throw new Error('trial needs a GitHub repository');
  if (s.problems.length) throw new Error(s.problems.join(', '));
  return { repo, trial: value as Trial };
}

/** Hash `package-lock.json` without the repo's own version so a release bump never invalidates a tool benchmark. */
export function lockfileInputsSha256(bytes: Buffer): string {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return sha256(bytes);
  const copy: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  delete copy['version'];
  const pkgs = copy['packages'];
  if (typeof pkgs === 'object' && pkgs !== null && !Array.isArray(pkgs)) {
    const rootPkg = (pkgs as Record<string, unknown>)[''];
    if (typeof rootPkg === 'object' && rootPkg !== null && !Array.isArray(rootPkg)) {
      const rootCopy: Record<string, unknown> = { ...(rootPkg as Record<string, unknown>) };
      delete rootCopy['version'];
      copy['packages'] = { ...(pkgs as Record<string, unknown>), '': rootCopy };
    }
  }
  return sha256(JSON.stringify(copy));
}

export function plan(c: Candidate) {
  const { trial } = parseTrial(c.repo, c.trial);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.id) || c.id === 'radar' || !c.note.trim() || !c.falsifier.trim())
    throw new Error('invalid trial identity or intent');
  const test = 'packages/radar/test/' + c.id + '.test.ts';
  const files = [...(trial.target.startsWith('toolchain:') ? [] : [trial.target]), test, ...(trial.level === 'tool' ? ['package-lock.json'] : [])];
  const inputs = files.map(f => {
    const buf = readFileSync(join(root, f));
    return f === 'package-lock.json' ? lockfileInputsSha256(buf) : sha256(buf);
  });
  const hash = sha256(JSON.stringify([c.id, c.repo, c.note, c.falsifier, c.trial, inputs]));
  return { test, hash, trial };
}

// A deterministic comparison measures errors on paired cases and clean controls. Spikes promote 0-to-1 OSS tools; pilots stay exploratory.
export function trialReceipt(c: Candidate, metrics: unknown, machine: string): Receipt {
  const { test, hash, trial } = plan(c);
  const s = shape(), m = s.obj(metrics, '', ['cases', 'controls', 'baseline', 'misses', 'falsePositives']);
  const count = (key: string, max: number, min = 0) => s.int(m, key, '', min, max);
  const cases = count('cases', 1e9, 1), controls = count('controls', 1e9, 1);
  const baseline = count('baseline', cases), misses = count('misses', cases), falsePositives = count('falsePositives', controls);
  if (s.problems.length) throw new Error(s.problems.join(', '));
  let verdict: 'REJECT' | 'PROMOTE' | 'SPIKE-PASS' | 'KEEP-IN-RADAR' = 'KEEP-IN-RADAR';
  if (misses || falsePositives) verdict = 'REJECT';
  else if (baseline && trial.scope === 'integrated') verdict = 'PROMOTE';
  else if (baseline && trial.scope === 'spike') verdict = 'SPIKE-PASS';
  return { id: 'trial-' + c.id, candidate: c.id, claim: c.note, grade: 'MEASURED', provenance: 'trial/1', source: test, machine, n: cases + controls,
    verdict, multiplier: null, metrics: { cases, controls, baseline, misses, falsePositives }, inputsSha256: hash, caveats: [trial.scope, trial.metric] };
}

export function replay(c: Candidate) {
  const { test, hash } = plan(c), env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
  delete env['NODE_TEST_CONTEXT'];
  const tap = execFileSync(process.execPath, ['--test', '--test-reporter=tap', test], { cwd: root, env, timeout: 60_000, encoding: 'utf8' });
  const rows = [...tap.matchAll(/^# radar (.+)$/gm)];
  const data = parseStrictJson(rows[0]?.[1] ?? '');
  if (rows.length !== 1 || !data.ok || !/^# tests 1\s*$/m.test(tap) || !/^# pass 1\s*$/m.test(tap))
    throw new Error(test + ' needs one passing paired test and one radar observation');
  const receipt = trialReceipt(c, data.value, process.platform + '/' + process.arch + ' node ' + process.version);
  if (receipt.inputsSha256 !== hash) throw new Error('trial inputs changed during measurement');
  return receipt;
}
