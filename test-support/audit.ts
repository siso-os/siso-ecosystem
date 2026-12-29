import assert from 'node:assert/strict';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { put, runTs } from './support.ts';

export function audit(cwd: string, command: string, value: unknown, status: 0 | 1, second?: unknown) {
  put(cwd, { 'input.json': JSON.stringify(value) });
  const args = ['audit', command, 'input.json'];
  if (second !== undefined) {
    put(cwd, { 'policy.json': JSON.stringify(second) });
    args.push('policy.json');
  }
  return report(cwd, args, status);
}

export function report(cwd: string, args: string[], status: 0 | 1) {
  const result = runTs('bin/siso.ts', args, { cwd });
  assert.equal(result.status, status, result.stderr + result.stdout);
  const data = parseJson(result.stdout);
  assert.ok(isRecord(data));
  assert.equal(data['ok'], status === 0);
  return data;
}
