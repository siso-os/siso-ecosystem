// A consumer owns its static commands and test layout. No shell expansion and no empty green plans.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from './narrow.ts';
import { isRecord } from './strict-json.ts';

export interface CiCheck {
  readonly name: string;
  readonly cmd: readonly string[];
  readonly cache: boolean;
}

function list(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.length || !value.every((v) => typeof v === 'string' && v.trim() && !v.includes('\0'))) {
    throw new Error(`bedrock-ci.json needs a nonempty string array for ${name}`);
  }
  return value;
}

export function readBedrockCi(root: string, configPath = 'bedrock-ci.json') {
  const file = join(root, configPath);
  if (!existsSync(file)) return null;
  return parseBedrockCi(parseJson(readFileSync(file, 'utf8')));
}

export function parseBedrockCi(raw: unknown) {
  if (!isRecord(raw)) throw new Error('bedrock-ci.json needs an object');
  const checks = raw['checks'];
  if (checks !== undefined && (!Array.isArray(checks) || !checks.length)) throw new Error('bedrock-ci.json needs nonempty checks');
  const seen = new Set<string>();
  const steps: CiCheck[] = (checks ?? []).map((item: unknown) => {
    if (!isRecord(item)) throw new Error('invalid check in bedrock-ci.json');
    const { name, cmd, cache } = item;
    if (typeof name !== 'string' || !/^[\w.-]+$/.test(name) || seen.has(name)) throw new Error('invalid or duplicate check name');
    if (cache !== undefined && typeof cache !== 'boolean') throw new Error('invalid check cache flag');
    seen.add(name);
    return { name, cmd: list(cmd, name), cache: cache === true };
  });
  const optional = (key: string) => raw[key] === undefined ? [] : list(raw[key], key);
  return { steps, testGlobs: optional('testGlobs'), proofLockout: optional('proofLockout') };
}
