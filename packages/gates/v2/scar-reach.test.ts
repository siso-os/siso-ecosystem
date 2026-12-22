// A recorded mistake is only held by a test of the code that runs. An oracle nothing in production loads stays green while the
// bug comes back: a silent live show and a deaf tip reader both did, 2 and 3 days after their guards were written.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { makeTmp, put } from '../../../test-support/support.ts';
import { runV2 } from './engine.ts';

const scar = (machineGuard: string, extra: Record<string, unknown> = {}) =>
  ({ id: 'S-1', machineGuard, safeToDeleteWhen: 'the compiler refuses it', ...extra });
type Files = Parameters<typeof put>[1];
const BASE: Files = {
  'package.json': { name: 'reach', type: 'module' },
  'gates.config.json': { exemptions: { max: 0 }, exclude: [], prodEntrypoints: ['src/box.ts'] },
  'src/box.ts': "import { listen } from './reader.ts';\nlisten();\n",
  'src/reader.ts': 'export const listen = (): number => 1;\n',
  'src/reader.test.ts': "import { listen } from './reader.ts';\nlisten();\n",
  'oracles/reader.ts': 'export const deaf = (): boolean => true;\n',
  'oracles/reader.test.ts': "import { deaf } from './reader.ts';\ndeaf();\n",
};

async function unwired(t: TestContext, files: Files): Promise<string[]> {
  const repo = makeTmp(t, 'scar-reach');
  put(repo, { ...BASE, ...files });
  for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: repo });
  const r = await runV2({ repo, today: '2026-12-22', env: { ...process.env, SISO_GATES_NO_CACHE: '1' } });
  return r.findings.filter((f) => f.rule === 'scars/guard-unwired').map((f) => `${f.file} ${f.severity} ${f.message}`);
}
const ledger = (...scars: unknown[]) => ({ schema: 'siso.scars/1', scars });

test('a guard that tests only an oracle production never loads is refused, in both ledgers', async (t) => {
  for (const file of ['SCARS.json', 'ops/memory/SCARS.json']) {
    const got = await unwired(t, { [file]: ledger(scar('oracles/reader.test.ts')) });
    assert.equal(got.length, 1, file);
    assert.match(got[0] ?? '', new RegExp(`^${file} error .*S-1.*oracles/reader\\.test\\.ts`));
  }
});

test('a guard over code the entry point loads passes, and unwiring that code turns it red', async (t) => {
  const wired = { 'SCARS.json': ledger(scar('src/reader.test.ts')) };
  assert.deepEqual(await unwired(t, wired), []);
  assert.equal((await unwired(t, { ...wired, 'src/box.ts': 'export const boot = 1;\n' })).length, 1);
  const typeOnly = "import type { listen } from './reader.ts';\nexport type L = typeof listen;\n";
  assert.equal((await unwired(t, { ...wired, 'src/box.ts': typeOnly })).length, 1, 'a type import runs nothing');
});

test('a scar about tooling says so; a repo that names no entry point is not judged', async (t) => {
  assert.deepEqual(await unwired(t, { 'SCARS.json': ledger(scar('oracles/reader.test.ts', { guards: 'tooling' })) }), []);
  assert.equal((await unwired(t, { 'SCARS.json': ledger(scar('oracles/reader.test.ts', { guards: 'later' })) })).length, 1);
  assert.deepEqual(await unwired(t, {
    'SCARS.json': ledger(scar('oracles/reader.test.ts')), 'gates.config.json': { exemptions: { max: 0 }, exclude: [] },
  }), []);
});
