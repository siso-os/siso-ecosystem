// `siso ci init`: read what a repository is made of and write its `bedrock-ci.json` and the workflow that runs it.
// Without --write it only shows both files. It never replaces a file that says something else.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { gitHeadOf } from './doctor.ts';

export const INIT_PROFILES = ['auto', 'ts-node', 'python', 'rust', 'go', 'local-only'] as const;
export type InitProfile = (typeof INIT_PROFILES)[number];
type Stack = Exclude<InitProfile, 'auto' | 'local-only'>;

export const CONTRACT_FILE = 'bedrock-ci.json', WORKFLOW_FILE = '.github/workflows/ci-fast.yml';
const SOURCE = 'siso-os/siso-ecosystem', PLACEHOLDER = 'BEDROCK_SHA';
const MARKERS: Readonly<Record<Stack, readonly string[]>> = {
  'ts-node': ['package.json'], python: ['pyproject.toml', 'setup.py', 'requirements.txt'], rust: ['Cargo.toml'], go: ['go.mod'],
};

/** Reads a file of the repository, or null when there is none. */
export type ReadRepoFile = (path: string) => string | null;
export interface InitCheck { readonly name: string; readonly cmd: readonly string[] }

const detectStacks = (read: ReadRepoFile): Stack[] =>
  (['ts-node', 'python', 'rust', 'go'] as const).filter(stack => MARKERS[stack].some(file => read(file) !== null));

const TEST_GLOBS = ['**/*.test.ts', '**/*.test.js', '**/*.test.mjs'];
/** Proofs of a green push cover tests that Node itself runs. Any other runner leaves this out and is simply run each time. */
function nodeTestGlobs(read: ReadRepoFile): readonly string[] {
  return nodeChecks(read).some(({ cmd }) => cmd[0] === 'node') || /"test"\s*:\s*"[^"]*node --test/.test(read('package.json') ?? '') ? TEST_GLOBS : [];
}

function nodeChecks(read: ReadRepoFile): InitCheck[] {
  const pkg = parseJson(read('package.json') ?? '{}'), scripts = isRecord(pkg) && isRecord(pkg['scripts']) ? pkg['scripts'] : {};
  const named = ['typecheck', 'lint', 'test'].filter(name => {
    const script = scripts[name];
    return typeof script === 'string' && !/no test specified/.test(script);
  }).map(name => ({ name, cmd: ['npm', 'run', '--silent', name] }));
  return named.some(check => check.name === 'test') ? named : [...named, { name: 'test', cmd: ['node', '--test'] }];
}

/** The commands a stack is checked with, quickest first. */
function stackChecks(stack: Stack, read: ReadRepoFile): InitCheck[] {
  if (stack === 'ts-node') return nodeChecks(read);
  if (stack === 'rust') {
    const locked = read('Cargo.lock') === null ? [] : ['--locked'];
    return [{ name: 'fmt', cmd: ['cargo', 'fmt', '--check'] }, { name: 'cargo-test', cmd: ['cargo', 'test', ...locked] }];
  }
  if (stack === 'go') return [{ name: 'vet', cmd: ['go', 'vet', './...'] }, { name: 'go-test', cmd: ['go', 'test', './...'] }];
  const project = read('pyproject.toml') ?? '', run = read('uv.lock') === null ? ['python3', '-m'] : ['uv', 'run'];
  const ruff = /^\[tool\.ruff/m.test(project) || read('ruff.toml') !== null;
  const pytest = /pytest/.test(project + (read('requirements.txt') ?? '')) || read('pytest.ini') !== null;
  return [
    ...(ruff ? [{ name: 'ruff', cmd: [...run, 'ruff', 'check', '.'] }] : []),
    { name: 'pytest', cmd: pytest ? [...run, 'pytest', '-q'] : ['python3', '-m', 'unittest', 'discover'] },
  ];
}

export interface InitPlan { readonly stacks: readonly Stack[]; readonly files: Readonly<Record<string, string>> }

/** Pure: both files for what the repository holds. */
export function planInit(read: ReadRepoFile, options: { readonly profile: InitProfile; readonly ref: string; readonly branch: string }): InitPlan {
  const { profile, ref, branch } = options, found = detectStacks(read);
  const stacks = profile === 'auto' || profile === 'local-only' ? found : [profile];
  if (!stacks.length) throw new Error('found no package.json, pyproject.toml, Cargo.toml or go.mod: choose a --profile');
  const local = profile === 'local-only', runsOn = local ? 'self-hosted' : 'ubuntu-24.04';
  const checks = stacks.flatMap(stack => stackChecks(stack, read)), names = checks.map(check => check.name);
  const quick = names.filter(name => !name.endsWith('test')), list = JSON.stringify;
  const globs = !local && stacks.includes('ts-node') ? nodeTestGlobs(read) : [];
  // One line for each field, so the whole contract fits on a screen.
  const fields = [
    `"schema": "siso.bedrock-ci/1"`,
    `"checks": [${checks.map(({ name, cmd }) => `{ "name": ${list(name)}, "cmd": ${list(cmd)} }`).join(', ')}]`,
    ...(globs.length ? [`"testGlobs": ${list(globs)}`] : []),
    `"clocks": { "edit": ${list(quick.length ? quick : names)}, "pr": ${list(names)}, "trunk": ${list(names)} }`,
    `"runner": { "runsOn": ${list(runsOn)}, "cacheDir": "build", "pgPoolMode": "off" }`,
    `"gates": { "static": true, "fast-gates": true }`,
    ...(local ? [`"residency": { "mode": "local_only", "forbiddenPaths": ["**/*.dump", "**/*.sql.gz"] }`] : []),
    `"cachePolicy": { "edit": "read-only", "pr": "read-only", "trunk": ${list(local ? 'read-only' : 'on-success')} }`,
    `"proofLockout": ["${CONTRACT_FILE}", "${WORKFLOW_FILE}"]`,
  ];
  const workflow = `name: CI
on:
  pull_request:
  push:
    branches: [${list(branch)}]
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  checks:
    uses: ${SOURCE}/${WORKFLOW_FILE}@${ref}
    with:
      ref: ${ref}
      clock: \${{ github.event_name == 'push' && 'trunk' || 'pr' }}
${local ? `      runs-on: ${runsOn}\n` : ''}`;
  return { stacks, files: { [CONTRACT_FILE]: `{\n  ${fields.join(',\n  ')}\n}\n`, [WORKFLOW_FILE]: workflow } };
}

function defaultBranch(repo: string): string {
  const git = (...args: string[]): string => {
    const run = spawnSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8', timeout: 10_000 });
    return run.status === 0 ? run.stdout.trim() : '';
  };
  const name = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '');
  return /^[\w./-]+$/.test(name) ? name : 'main';
}

/** The newest published commit. Only `--write` without `--ref` outside a Bedrock checkout asks the network. */
function publishedRef(): string | null {
  const run = spawnSync('git', ['ls-remote', `https://github.com/${SOURCE}.git`, 'refs/heads/main'], {
    encoding: 'utf8', timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return /^([0-9a-f]{40})\t/.exec(run.stdout ?? '')?.[1] ?? null;
}

export function initMain(args: readonly string[], cwd: string, kitRoot: string | null, out: (s: string) => void, err: (s: string) => void): number {
  const usage = `usage: siso ci init [--repo DIR] [--profile ${INIT_PROFILES.join('|')}] [--ref SHA] [--dry-run | --write]\n`;
  const { values: v } = parseArgs({ args: [...args], options: {
    repo: { type: 'string', default: cwd }, profile: { type: 'string', default: 'auto' }, ref: { type: 'string' },
    'dry-run': { type: 'boolean' }, write: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) { out(usage); return 0; }
  const profile = INIT_PROFILES.find(name => name === v.profile);
  if (!profile || (v['dry-run'] && v.write)) throw new Error(usage.trim());
  if (v.ref !== undefined && !/^[0-9a-f]{40}$/.test(v.ref)) throw new Error('--ref needs a full commit SHA');
  const repo = resolve(cwd, v.repo);
  const read: ReadRepoFile = path => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), 'utf8') : null);
  const ref = v.ref ?? (kitRoot === null ? null : gitHeadOf(kitRoot)) ?? (v.write ? publishedRef() : PLACEHOLDER);
  if (ref === null) throw new Error('cannot find the published commit: pass --ref SHA');
  const { stacks, files } = planInit(read, { profile, ref, branch: defaultBranch(repo) });
  if (!v.write) {
    for (const [path, text] of Object.entries(files)) out(`# ${path}\n${text}`);
    out(`found ${stacks.join(', ')}; nothing written, add --write to write both files\n`);
    return 0;
  }
  const taken = Object.entries(files).filter(([path, text]) => ![null, text].includes(read(path))).map(([path]) => path);
  if (taken.length) { err(`siso ci init: ${taken.join(' and ')} already there with other content; nothing written\n`); return 1; }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    out(`wrote ${path}\n`);
  }
  out('next: siso-ci run --clock edit\n');
  return 0;
}
