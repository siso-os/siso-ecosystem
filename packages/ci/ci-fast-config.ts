// The three clocks select named checks from the same profile used by siso-check and siso-test.
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DEFAULT_GIT_MIN, doctorMain } from './doctor.ts';
import { laneGlob, readLanes } from './lane-gate.ts';
import { readResidency } from './residency.ts';
import { readTestLane } from './test-lane.ts';
import { parseBytes } from './warm-evict.ts';
import { isRecord, parseBedrockCi, parseStrictJson, unknownKeys } from '../contract/contract.api.ts';

export type Clock = 'edit' | 'pr' | 'trunk';

function object(value: unknown, where: string, keys: readonly string[]) {
  if (!isRecord(value)) throw new Error(`${where} must be an object`);
  const extra = unknownKeys(value, keys);
  if (extra.length) throw new Error(`unknown ${where} keys: ${extra.join(', ')}`);
  return value;
}

function pathName(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) {
    throw new Error(`${key} needs a relative path without traversal`);
  }
  return value;
}

export function inputFile(repo: string, path: string): string {
  const root = realpathSync(repo);
  const file = realpathSync(join(root, pathName(path, 'input')));
  if (relative(root, file).startsWith('../')) throw new Error('input escapes checkout');
  return file;
}

function readRunner(value: unknown) {
  const runner = object(value, 'runner', ['runsOn', 'cacheDir', 'pgPoolMode', 'tests']);
  const { runsOn, pgPoolMode } = runner;
  if (typeof runsOn !== 'string' || !/^[\w][\w.-]*$/.test(runsOn)) throw new Error('invalid runner.runsOn label');
  if (pgPoolMode !== 'off' && pgPoolMode !== 'auto' && pgPoolMode !== 'on' && pgPoolMode !== 'recycle') throw new Error('invalid runner.pgPoolMode');
  const cacheDir = pathName(runner['cacheDir'], 'runner.cacheDir');
  return { runsOn, cacheDir, pgPoolMode } as const;
}

function readPolicy(value: unknown) {
  const policy = object(value, 'cachePolicy', ['edit', 'pr', 'trunk']);
  if (policy['edit'] !== 'read-only' || policy['pr'] !== 'read-only') throw new Error('edit and pr caches must be read-only');
  const trunk = policy['trunk'];
  if (trunk !== 'read-only' && trunk !== 'on-success') throw new Error('trunk cache must be read-only or on-success');
  return { edit: 'read-only', pr: 'read-only', trunk } as const;
}

function paths(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length) throw new Error(key + ' needs distinct paths');
  return value.map((path: unknown) => pathName(path, key));
}

function lintPlan(value: unknown) {
  const plan = object(value, 'narrowTsgolint', ['targets', 'modules', 'globals']);
  const targets = paths(plan['targets'], 'narrowTsgolint.targets');
  const modules = plan['modules'] === undefined ? [] : paths(plan['modules'], 'narrowTsgolint.modules');
  const globals = plan['globals'] === undefined ? [] : paths(plan['globals'], 'narrowTsgolint.globals');
  const all = [...targets, ...modules, ...globals];
  if (new Set(all).size !== all.length || all.some(path => !/\.(?:[cm]?ts|tsx)$/.test(path))) throw new Error('invalid narrowTsgolint roots');
  return { targets, modules, globals };
}

function mutationPlan(value: unknown) {
  const plan = object(value, 'mutation-gate', ['target', 'tests', 'support', 'mutants']);
  const target = pathName(plan['target'], 'mutation-gate.target');
  const tests = paths(plan['tests'], 'mutation-gate.tests');
  const support = plan['support'] === undefined ? [] : paths(plan['support'], 'mutation-gate.support');
  const edits = plan['mutants'];
  if (!Array.isArray(edits) || !edits.length) throw new Error('mutation-gate needs mutants');
  const mutants = edits.map((edit: unknown) => {
    const { id, offset, from, to } = object(edit, 'mutation-gate mutant', ['id', 'offset', 'from', 'to']);
    if (typeof id !== 'string' || typeof offset !== 'number' || typeof from !== 'string' || typeof to !== 'string') {
      throw new Error('invalid mutation-gate edit');
    }
    return { id, offset, from, to };
  });
  return { target, tests, support, mutants };
}

function actionPlan(value: unknown) {
  const plan = object(value, 'action-verification', ['required', 'recovery', 'limitSeconds', 'write']);
  const required = paths(plan['required'], 'action-verification.required');
  const { recovery, limitSeconds, write } = plan;
  if (recovery !== undefined || limitSeconds !== undefined) {
    if (!recovery || typeof limitSeconds !== 'number' || !Number.isSafeInteger(limitSeconds) || limitSeconds < 1) {
      throw new Error('action-verification recovery needs a manifest and positive limitSeconds');
    }
  }
  return {
    required, recovery: recovery === undefined ? undefined : pathName(recovery, 'action-verification.recovery'),
    limitSeconds: typeof limitSeconds === 'number' ? limitSeconds : 0,
    write: write === undefined ? undefined : pathName(write, 'action-verification.write'),
  };
}

function healerPlan(value: unknown) {
  const targets = paths(object(value, 'healer', ['targets'])['targets'], 'healer.targets');
  if (targets.some(file => !/\.[cm]?ts$/.test(file))) throw new Error('healer needs TypeScript targets');
  return targets;
}

function sandboxPlan(value: unknown) {
  const plan = object(value, 'sandbox', ['entry', 'required']);
  const entry = pathName(plan['entry'], 'sandbox.entry');
  if (!/\.[cm]?ts$/.test(entry)) throw new Error('sandbox needs a TypeScript entry');
  const required = plan['required'];
  if (required !== undefined && typeof required !== 'boolean') throw new Error('sandbox.required must be boolean');
  return { entry, required: required === true };
}

function curatorPlan(value: unknown) {
  const plan = object(value, 'curator-gate', ['base', 'head', 'item']);
  return {
    base: pathName(plan['base'], 'curator-gate.base'), head: pathName(plan['head'], 'curator-gate.head'),
    item: pathName(plan['item'], 'curator-gate.item'),
  };
}

const FAST_GATES = ['doc-links', 'secrets', 'migration-collisions', 'wildcard-barrels', 'no-prod-stubs', 'live-host-wall', 'doc-gc',
  'unsourced-numbers', 'conformance-lock'] as const;
export type FastGate = (typeof FAST_GATES)[number];

/** `true` runs the two gates that need no configuration and no native binary. `only` names the gates to run, or "all". */
function fastPlan(value: unknown): readonly FastGate[] {
  if (value === true) return ['doc-links', 'secrets'];
  const only = object(value, 'fast-gates', ['only'])['only'];
  if (only === 'all') return FAST_GATES;
  const known = Array.isArray(only) ? FAST_GATES.filter(gate => only.includes(gate)) : [];
  if (!Array.isArray(only) || !only.length || known.length !== only.length) throw new Error('fast-gates.only needs distinct known gates or "all"');
  return known;
}

function flag(value: unknown, key: string): boolean {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(key + ' must be boolean');
  return value === true;
}

function sqlPlan(value: unknown) {
  const plan = object(value, 'sql-safety', ['migrations', 'protect', 'additive', 'requireRls', 'staticOnly']);
  const { protect = [] } = plan;
  if (!Array.isArray(protect) || !protect.every(name => typeof name === 'string' && /^[\w.]+$/.test(name)))
    throw new Error('sql-safety.protect needs table names');
  return {
    migrations: pathName(plan['migrations'], 'sql-safety.migrations'), protect: protect.map(String),
    additive: flag(plan['additive'], 'sql-safety.additive'), requireRls: flag(plan['requireRls'], 'sql-safety.requireRls'),
    staticOnly: flag(plan['staticOnly'], 'sql-safety.staticOnly'),
  };
}

function version(value: unknown, key: string): string | undefined {
  if (value !== undefined && (typeof value !== 'string' || !/^\d+\.\d+$/.test(value))) throw new Error(key + ' must be M.m');
  return value;
}

function doctorPlan(value: unknown) {
  const plan = object(value, 'doctor', ['node', 'gitMin', 'tools', 'paths']);
  return {
    // Without a pin any Node that got this far is right.
    node: version(plan['node'], 'doctor.node') ?? process.versions.node.split('.').slice(0, 2).join('.'),
    gitMin: version(plan['gitMin'], 'doctor.gitMin') ?? DEFAULT_GIT_MIN,
    tools: ['git', 'node', ...plan['tools'] === undefined ? [] : paths(plan['tools'], 'doctor.tools')],
    paths: plan['paths'] === undefined ? [] : paths(plan['paths'], 'doctor.paths'),
  };
}

function evictPlan(value: unknown) {
  const plan = object(value, 'warm-evict', ['maxBytes', 'maxIdleHours', 'entries']);
  const { maxBytes, maxIdleHours, entries } = plan;
  if (typeof maxBytes !== 'string') throw new Error('warm-evict.maxBytes needs a size like "8g"');
  if (maxIdleHours !== undefined && (typeof maxIdleHours !== 'number' || !(maxIdleHours > 0))) throw new Error('warm-evict.maxIdleHours must be positive');
  return {
    maxBytes: parseBytes(maxBytes), entries: entries === undefined ? '*' : laneGlob(entries, 'warm-evict.entries'),
    ...(typeof maxIdleHours === 'number' ? { maxIdleMs: maxIdleHours * 3_600_000 } : {}),
  };
}

function readGates(value: unknown) {
  const gates = object(value, 'gates', [
    'healer', 'sandbox', 'curator-gate', 'cost-ledger', 'sql-safety', 'doctor', 'warm-evict',
    'static', 'wiring-gate', 'speed-audit', 'fast-gates', 'narrowTsgolint', 'mutation-gate', 'evidence-ledger', 'action-verification', 'app-checks',
  ]);
  if (gates['static'] !== true) throw new Error('gates.static must be true');
  const optional = (name: string, key: string) => gates[name] === undefined ? undefined
    : pathName(object(gates[name], name, [key])[key], name + '.' + key);
  if (gates['evidence-ledger'] !== undefined && gates['evidence-ledger'] !== true) throw new Error('evidence-ledger must be true when present');
  return {
    healer: gates['healer'] === undefined ? undefined : healerPlan(gates['healer']),
    sandbox: gates['sandbox'] === undefined ? undefined : sandboxPlan(gates['sandbox']),
    curator: gates['curator-gate'] === undefined ? undefined : curatorPlan(gates['curator-gate']),
    costs: optional('cost-ledger', 'input'),
    wiring: optional('wiring-gate', 'config'), compare: optional('speed-audit', 'compare'),
    fast: gates['fast-gates'] === undefined ? undefined : fastPlan(gates['fast-gates']),
    evidence: gates['evidence-ledger'] === true, app: optional('app-checks', 'adapter'),
    sql: gates['sql-safety'] === undefined ? undefined : sqlPlan(gates['sql-safety']),
    doctor: gates['doctor'] === undefined ? undefined : doctorPlan(gates['doctor']),
    evict: gates['warm-evict'] === undefined ? undefined : evictPlan(gates['warm-evict']),
    lint: gates['narrowTsgolint'] === undefined ? undefined : lintPlan(gates['narrowTsgolint']),
    mutation: gates['mutation-gate'] === undefined ? undefined : mutationPlan(gates['mutation-gate']),
    action: gates['action-verification'] === undefined ? undefined : actionPlan(gates['action-verification']),
  };
}

export function loadCiFastConfig(repo: string, path = 'bedrock-ci.json') {
  const parsed = parseStrictJson(readFileSync(inputFile(repo, path), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  const raw = object(parsed.value, 'bedrock-ci.json', ['schema', 'clocks', 'runner', 'gates', 'cachePolicy', 'checks', 'testGlobs', 'proofLockout',
    'residency', 'lanes']);
  if (raw['schema'] !== 'siso.bedrock-ci/1') throw new Error('expected siso.bedrock-ci/1');
  const { steps, testGlobs } = parseBedrockCi(raw);
  if (!steps.length) throw new Error('static gate needs checks');
  if (Array.isArray(raw['checks'])) for (const check of raw['checks']) object(check, 'check', ['name', 'cmd', 'cache']);
  const names = new Set(steps.map(s => s.name));
  const clocks = object(raw['clocks'], 'clocks', ['edit', 'pr', 'trunk']);
  const select = (clock: Clock): string[] => {
    const ids = clocks[clock];
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && names.has(id))) {
      throw new Error(`clocks.${clock} needs distinct configured check names`);
    }
    return ids;
  };
  const runner = readRunner(raw['runner']);
  return {
    clocks: { edit: select('edit'), pr: select('pr'), trunk: select('trunk') },
    runner, tests: readTestLane(isRecord(raw['runner']) ? raw['runner']['tests'] : undefined, steps, testGlobs),
    gates: readGates(raw['gates']), cachePolicy: readPolicy(raw['cachePolicy']),
    residency: readResidency(raw['residency']), lanes: readLanes(raw['lanes']),
  };
}

/** `siso ci doctor`: with `--config-path` it checks this device against the whole contract and what its `doctor` gate asks for. */
export function doctorCli(args: readonly string[], repo: string, out: (s: string) => void, err: (s: string) => void): number {
  const at = args.indexOf('--config-path');
  if (at < 0) return doctorMain(args, out, err);
  const { doctor } = loadCiFastConfig(repo, args[at + 1] ?? '').gates;
  const { node, gitMin, tools, paths: needed } = doctor ?? doctorPlan({});
  return doctorMain(args.toSpliced(at, 2), out, err, undefined, { node, gitMin, tools, paths: needed.map(path => join(repo, path)) });
}
