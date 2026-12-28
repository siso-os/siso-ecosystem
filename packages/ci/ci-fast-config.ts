// The three clocks select named checks from the same profile used by siso-check and siso-test.
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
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
  const runner = object(value, 'runner', ['runsOn', 'cacheDir', 'pgPoolMode']);
  const { runsOn, pgPoolMode } = runner;
  if (typeof runsOn !== 'string' || !/^[\w][\w.-]*$/.test(runsOn)) throw new Error('invalid runner.runsOn label');
  if (pgPoolMode !== 'off' && pgPoolMode !== 'auto' && pgPoolMode !== 'on') throw new Error('invalid runner.pgPoolMode');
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

function readGates(value: unknown) {
  const gates = object(value, 'gates', ['static', 'wiring-gate', 'speed-audit']);
  if (gates['static'] !== true) throw new Error('gates.static must be true');
  const optional = (name: string, key: string) => gates[name] === undefined ? undefined
    : pathName(object(gates[name], name, [key])[key], name + '.' + key);
  return { wiring: optional('wiring-gate', 'config'), compare: optional('speed-audit', 'compare') };
}

export function loadCiFastConfig(repo: string, path = 'bedrock-ci.json') {
  const parsed = parseStrictJson(readFileSync(inputFile(repo, path), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  const raw = object(parsed.value, 'bedrock-ci.json', ['schema', 'clocks', 'runner', 'gates', 'cachePolicy', 'checks', 'testGlobs', 'proofLockout']);
  if (raw['schema'] !== 'siso.bedrock-ci/1') throw new Error('expected siso.bedrock-ci/1');
  const { steps } = parseBedrockCi(raw);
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
  return {
    clocks: { edit: select('edit'), pr: select('pr'), trunk: select('trunk') },
    runner: readRunner(raw['runner']), gates: readGates(raw['gates']), cachePolicy: readPolicy(raw['cachePolicy']),
  };
}
