// Which compiler the walls run: TypeScript 7 at its own path, with TypeScript 6 beside it for the code that calls its
// JavaScript API. A repo that has not moved keeps its `tsgo` (siso-check.test.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { NATIVE_TSC, parseJson } from '../packages/contract/contract.api.ts';
import { steps as allSteps, typecheckTool } from './siso-check.ts';

const KIT_ROOT = join(import.meta.dirname, '..');

test('a moved repo typechecks with TypeScript 7, incrementally', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-ts7-'));
  t.after(() => { rmSync(repo, { recursive: true, force: true }); });
  for (const file of [NATIVE_TSC, 'node_modules/.bin/tsc']) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), '');
  }
  assert.equal(typecheckTool(repo), join(repo, NATIVE_TSC));
  assert.deepEqual(allSteps(repo)[0]?.cmd,
    [join(repo, NATIVE_TSC), '-p', 'tsconfig.json', '--incremental', '--tsBuildInfoFile', '.out/tsgo.tsbuildinfo']);
});

test('Bedrock itself has TypeScript 7.1.2 to check with, TypeScript 6.0.3 to call, and no preview', () => {
  assert.equal(execFileSync(process.execPath, [join(KIT_ROOT, NATIVE_TSC), '--version'], { encoding: 'utf8' }).trim(), 'Version 7.1.2');
  assert.equal(ts.version, '6.0.3');
  const pkg = parseJson(readFileSync(join(KIT_ROOT, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  assert.equal(pkg.devDependencies['@typescript/native'], 'npm:typescript@7.1.2');
  assert.equal(pkg.devDependencies['@typescript/native-preview'], undefined);
});
