// `siso ci init`: read what a repository is made of and write its `bedrock-ci.json` and the workflow that runs it.
// Without --write it only shows both files. It never replaces a file that says something else.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { walk } from '../scan/scan.api.ts';
import { gitHeadOf } from './doctor.ts';
import { migrationDirs } from './first-principles.ts';

export const INIT_PROFILES = ['auto', 'ts-node', 'python', 'rust', 'go', 'local-only', 'node', 'local-only-pdpl'] as const;
export type InitProfile = (typeof INIT_PROFILES)[number];
type Stack = Exclude<InitProfile, 'auto' | 'local-only' | 'node' | 'local-only-pdpl'>;

export const CONTRACT_FILE = 'bedrock-ci.json', WORKFLOW_FILE = '.github/workflows/ci-fast.yml', BASELINE_FILE = '.github/ci-bench.baseline.json';
/** The Node that the `node` profile pins, in the workflow and in the doctor gate. */
const NODE_PIN = '24.22.3';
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

/** A `node --test` check that siso-test can take over, with the files it covers. Flags and other runners keep their own command. */
function nodeLane(read: ReadRepoFile): { cmd: string[]; globs: readonly string[] } | null {
  const own = nodeChecks(read).find(({ name }) => name === 'test')?.cmd ?? [];
  if (own[0] === 'node') return { cmd: [...own], globs: TEST_GLOBS };
  const pkg = parseJson(read('package.json') ?? '{}'), scripts = isRecord(pkg) && isRecord(pkg['scripts']) ? pkg['scripts'] : {};
  const script = scripts['test'];
  const words = /^node --test((?: +(?:"[\w@./*-]+"|'[\w@./*-]+'|[\w@./-]+))*)$/.exec(typeof script === 'string' ? script.trim() : '')?.[1];
  if (words === undefined) return null;
  const globs = words.split(' ').filter(Boolean).map(word => word.replace(/^["']|["']$/g, ''));
  if (globs.some(glob => glob.startsWith('-') || !/\.[cm]?[jt]s$/.test(glob))) return null;
  return { cmd: ['node', '--test', ...globs], globs: globs.length ? globs.map(glob => glob.replace(/^\.\//, '')) : TEST_GLOBS };
}

const PYTEST_GLOBS = ['**/test_*.py', '**/*_test.py'];
/** pytest takes files as arguments, so they can be shared out, unless the project tells it to look for tests in its own way. */
const sharesPytest = (read: ReadRepoFile): boolean =>
  !['pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg'].some(file => /^\s*(?:testpaths|python_files|norecursedirs|addopts)\s*=/m.test(read(file) ?? ''));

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

export interface InitPlan {
  readonly stacks: readonly Stack[]; readonly files: Readonly<Record<string, string>>;
  /** What the profile could not set up here. */ readonly notes: readonly string[];
}
export interface InitOptions {
  readonly profile: InitProfile; readonly ref: string; readonly branch: string;
  /** Machines that share the test files. */ readonly shards?: number;
  /** Sign a green trunk push and skip a commit that has the proof. */ readonly passport?: boolean;
  /** The folder of SQL migrations, when the repository has one. */ readonly migrations?: string;
}
/** Kinds of file that carry real people's data or keys and have no place in a checkout. */
const SENSITIVE = ['**/*.{dump,bak,sql.gz,csv,xls,xlsx,parquet,sqlite,sqlite3,db,mdb}', '**/*.{key,p12,pfx,jks}', '**/.env', '**/.env.{local,production}'];

/** A client that talks to a real PostgreSQL server. PGlite runs inside Node and gains nothing from a pool. */
function usesPostgres(read: ReadRepoFile): boolean {
  const pkg = parseJson(read('package.json') ?? '{}');
  const deps = ['dependencies', 'devDependencies'].flatMap(key => {
    const group = isRecord(pkg) ? pkg[key] : undefined;
    return isRecord(group) ? Object.keys(group) : [];
  });
  return deps.some(name => name === 'pg' || name === 'postgres')
    || /\b(?:psycopg2?|asyncpg|pg8000)\b/.test((read('pyproject.toml') ?? '') + (read('requirements.txt') ?? ''));
}

/** Pure: both files for what the repository holds. */
export function planInit(read: ReadRepoFile, options: InitOptions): InitPlan {
  const { profile, ref, branch, shards = 1, passport = false, migrations } = options, found = detectStacks(read);
  const strict = profile === 'local-only-pdpl', local = strict || profile === 'local-only';
  const stacks: readonly Stack[] = profile === 'auto' || local ? found : profile === 'node' ? ['ts-node'] : [profile];
  if (!stacks.length) throw new Error('found no package.json, pyproject.toml, Cargo.toml or go.mod: choose a --profile');
  const runsOn = local ? 'self-hosted' : 'ubuntu-24.04', notes: string[] = [];
  const node = profile === 'node' ? nodeLane(read) : null;
  const checks = stacks.flatMap(stack => stackChecks(stack, read)).map(check => (node && check.name === 'test' ? { ...check, cmd: node.cmd } : check));
  const pytest = profile === 'python' && checks.some(({ cmd }) => cmd.includes('pytest')) && sharesPytest(read);
  if (profile === 'node' && !node) notes.push('the tests run as `npm run test`: siso-test only takes over a plain `node --test` script');
  if (profile === 'python' && !pytest) notes.push('the tests run in one process: only a pytest without its own search settings is shared out');
  const tests = node ? ', "tests": { "check": "test", "with": "siso-test" }'
    : pytest ? `, "tests": { "check": "pytest", "with": "file-shards", "globs": ${JSON.stringify(PYTEST_GLOBS)}, "processes": 4 }` : '';
  if (shards > 1 && !tests) throw new Error('--shards needs the node or python profile and tests that can be shared out by file');
  if (passport && (!node || shards > 1)) throw new Error('--passport needs the node profile, a plain node --test and one machine');
  const doctor = profile === 'node' ? { node: NODE_PIN.replace(/\.\d+$/, '') }
    : profile === 'python' ? { tools: [read('uv.lock') === null ? 'python3' : 'uv'] } : null;
  const ratchet = profile === 'node' || profile === 'python';
  // A hosted Ubuntu runner has PostgreSQL 16, which the pool needs. Your own machine may not.
  const postgres = usesPostgres(read), pool = postgres && !local ? 'recycle' : 'off';
  if (postgres && local) notes.push('pgPoolMode stays off: set it to "recycle" once PostgreSQL 16 is on your runner');
  // The built-in guard needs no tool. A folder name that the contract does not take is left to the reader.
  const named = migrations?.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..') === true, sql = named ? migrations : null;
  if (sql !== null) notes.push(`sql-safety reads the migrations in ${sql} with the built-in guard: drop "staticOnly" once pgfence and squawk are installed`);
  const names = checks.map(check => check.name);
  const quick = names.filter(name => !name.endsWith('test')), list = JSON.stringify;
  const globs = node ? node.globs : !local && stacks.includes('ts-node') ? nodeTestGlobs(read) : [];
  // One line for each field, so the whole contract fits on a screen.
  const fields = [
    `"schema": "siso.bedrock-ci/1"`,
    `"checks": [${checks.map(({ name, cmd }) => `{ "name": ${list(name)}, "cmd": ${list(cmd)} }`).join(', ')}]`,
    ...(globs.length ? [`"testGlobs": ${list(globs)}`] : []),
    `"clocks": { "edit": ${list(quick.length ? quick : names)}, "pr": ${list(names)}, "trunk": ${list(names)} }`,
    `"runner": { "runsOn": ${list(runsOn)}, "cacheDir": "build", "pgPoolMode": ${list(pool)}${tests} }`,
    `"gates": { "static": true, "fast-gates": true${
      sql === null ? '' : `, "sql-safety": { "migrations": ${list(sql)}, "staticOnly": true }`}${doctor ? `, "doctor": ${list(doctor)}` : ''} }`,
    ...(strict ? [`"residency": { "mode": "local_only", "noEgress": true, "forbiddenPaths": ${list(SENSITIVE)} }`]
      : local ? [`"residency": { "mode": "local_only", "forbiddenPaths": ["**/*.dump", "**/*.sql.gz"] }`] : []),
    `"cachePolicy": { "edit": "read-only", "pr": "read-only", "trunk": ${list(local ? 'read-only' : 'on-success')} }`,
    `"proofLockout": ${JSON.stringify([CONTRACT_FILE, WORKFLOW_FILE, ...(ratchet ? [BASELINE_FILE] : [])]).replaceAll(',', ', ')}`,
  ];
  const machines = Array.from({ length: shards }, (_, i) => `'${String(i + 1)}/${String(shards)}'`).join(', ');
  const matrix = shards > 1 ? `    strategy:\n      fail-fast: false\n      matrix:\n        shard: [${machines}]\n` : '';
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
${matrix}    uses: ${SOURCE}/${WORKFLOW_FILE}@${ref}
    with:
      ref: ${ref}
      clock: \${{ github.event_name == 'push' && 'trunk' || 'pr' }}
${local ? `      runs-on: ${runsOn}\n` : ''}${profile === 'node' ? `      node-version: '${NODE_PIN}'\n` : ''}${
    shards > 1 ? '      shard: ${{ matrix.shard }}\n' : ''}${
    passport ? '      passport-reuse: true\n    secrets:\n      passport-signing-key: ${{ secrets.PASSPORT_SIGNING_KEY }}\n' : ''}`;
  return { stacks, notes, files: { [CONTRACT_FILE]: `{\n  ${fields.join(',\n  ')}\n}\n`, [WORKFLOW_FILE]: workflow } };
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

/** Measured with the new workflow in place, so the first run compares like with like. */
async function writeRatchet(repo: string): Promise<number> {
  const { baselineOf, ciBench } = await import('../bench/ci-bench.api.ts'), report = await ciBench(repo, { mode: 'fast' });
  writeFileSync(join(repo, BASELINE_FILE), baselineOf(report));
  return report.ec1.smellCount;
}

type Print = (s: string) => void;
export function initMain(args: readonly string[], cwd: string, kitRoot: string | null, out: Print, err: Print): number | Promise<number> {
  const usage = `usage: siso ci init [--repo DIR] [--profile ${INIT_PROFILES.join('|')}] [--ref SHA] [--shards N] [--passport] [--dry-run | --write]\n`;
  const { values: v } = parseArgs({ args: [...args], options: {
    repo: { type: 'string', default: cwd }, profile: { type: 'string', default: 'auto' }, ref: { type: 'string' },
    shards: { type: 'string', default: '1' }, passport: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, write: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) { out(usage); return 0; }
  const profile = INIT_PROFILES.find(name => name === v.profile);
  if (!profile || (v['dry-run'] && v.write) || !/^[1-9]\d?$/.test(v.shards)) throw new Error(usage.trim());
  if (v.ref !== undefined && !/^[0-9a-f]{40}$/.test(v.ref)) throw new Error('--ref needs a full commit SHA');
  const repo = resolve(cwd, v.repo);
  const read: ReadRepoFile = path => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), 'utf8') : null);
  const ref = v.ref ?? (kitRoot === null ? null : gitHeadOf(kitRoot)) ?? (v.write ? publishedRef() : PLACEHOLDER);
  if (ref === null) throw new Error('cannot find the published commit: pass --ref SHA');
  const [migrations] = migrationDirs(walk(repo));
  const { stacks, files, notes } = planInit(read, {
    profile, ref, branch: defaultBranch(repo), shards: Number(v.shards), passport: v.passport === true, ...(migrations === undefined ? {} : { migrations }),
  });
  const ratchet = (profile === 'node' || profile === 'python') && read(BASELINE_FILE) === null;
  for (const note of notes) out(`note: ${note}\n`);
  if (!v.write) {
    for (const [path, text] of Object.entries(files)) out(`# ${path}\n${text}`);
    out(`found ${stacks.join(', ')}; nothing written, add --write to write both files${ratchet ? ` and measure ${BASELINE_FILE}` : ''}\n`);
    return 0;
  }
  const taken = Object.entries(files).filter(([path, text]) => ![null, text].includes(read(path))).map(([path]) => path);
  if (taken.length) { err(`siso ci init: ${taken.join(' and ')} already there with other content; nothing written\n`); return 1; }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    out(`wrote ${path}\n`);
  }
  const next = 'next: siso-ci reason, then siso-ci run --clock edit\n';
  if (ratchet) return writeRatchet(repo).then(smells => { out(`wrote ${BASELINE_FILE} (${String(smells)} smells, may only fall)\n${next}`); return 0; });
  out(next);
  return 0;
}
