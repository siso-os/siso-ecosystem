#!/usr/bin/env node
// Try this checkout against trusted consumer checks.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';

const root = resolve(import.meta.dirname, '..');
const fixture = resolve(root, 'test/fixtures/canary/consumer.json');
const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function checks(file: string) {
  const doc: unknown = parseJson(readFileSync(file, 'utf8'));
  if (!isRecord(doc) || !Array.isArray(doc['consumers']) || !doc['consumers'].length) throw new Error('expected consumers');
  return doc['consumers'].flatMap((app: unknown) => {
    if (!isRecord(app)) throw new Error('invalid consumer');
    const { name, cwd, checks: list } = app;
    if (!named(name) || !named(cwd) || !Array.isArray(list) || !list.length) throw new Error('expected name, cwd and checks');
    return list.map((row: unknown) => {
      if (!isRecord(row) || !named(row['name'])) throw new Error('expected a named check');
      const args = row['command'];
      if (!Array.isArray(args) || !named(args[0]) || !args.every(a => typeof a === 'string')) throw new Error('expected command array');
      const command = args.map((arg: string) => arg.replaceAll('{bedrock}', () => root));
      return { consumer: name, check: row['name'], cwd: resolve(dirname(file), cwd), command };
    });
  });
}

function trial() {
  const { values } = parseArgs({ options: { manifest: { type: 'string' } } });
  const file = values.manifest ?? process.env['SISO_CANARY_MANIFEST'] ?? fixture;
  const results = checks(resolve(file)).map(({ consumer, check, cwd, command }) => {
    const [program, ...args] = command;
    const run = spawnSync(program === 'node' ? process.execPath : program ?? '', args, {
      cwd, env: { ...process.env, BEDROCK_ROOT: root, TZ: 'UTC' }, encoding: 'utf8',
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    });
    const verdict = run.status === 0 && !run.error ? 'pass' : 'refused';
    const result = { consumer, check, verdict, exit: run.status, stdoutTail: (run.stdout ?? '').slice(-2048) };
    if (verdict === 'pass') return result;
    const error = run.error?.message ?? run.signal ?? (run.stderr?.slice(-2048) || `exit ${run.status}`);
    return { ...result, error };
  });
  return { verdict: results.every(r => r.verdict === 'pass') ? 'pass' : 'refused', results };
}

try {
  const report = trial();
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = report.verdict === 'pass' ? 0 : 1;
} catch (e) {
  process.stdout.write(JSON.stringify({ verdict: 'refused', results: [], error: e instanceof Error ? e.message : 'invalid manifest' }) + '\n');
  process.exitCode = 2;
}
