// SPDX-License-Identifier: MIT
// Catches: a planted mistake that is red for its types, and so counted as caught, where siso-test's strip-cache.ts is loaded before it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../../test-support/harness.ts';
import { startFlags } from '../../testloop/index.ts';
import { buildSchemataPatch, schemataEnv } from './schemata-hook.ts';

for (const [name, flags] of [['alone', ''], ["after siso-test's own hook on Node 22", startFlags(22)]] as const) {
  test(`a mistake planted from memory runs as TypeScript, ${name}`, (t) => {
    const dir = makeTmp(t, 'planted'), at = (f: string): string => join(dir, f);
    writeFileSync(at('package.json'), '{"type":"module"}');
    writeFileSync(at('charge.ts'), 'export const charge = (amount: number): number => amount\n');
    writeFileSync(at('pays.ts'), "import { charge } from './charge.ts'\nconst paid: number = charge(5)\nconsole.log(paid)\n");
    const planted = 'export const charge = (amount: number): number => amount + 1\n';
    writeFileSync(at('patch.json'), JSON.stringify(buildSchemataPatch(at('charge.ts'), planted, at('hit'))));
    const env = schemataEnv({ ...process.env, NODE_OPTIONS: flags, NODE_COMPILE_CACHE: at('cache') }, at('patch.json'));
    const { status, stdout, stderr } = spawnSync(process.execPath, ['pays.ts'], { cwd: dir, encoding: 'utf8', env });
    assert.deepEqual([status, stdout], [0, '6\n'], stderr);
    assert.equal(readFileSync(at('hit'), 'utf8'), '1', 'the planted source was the one that ran');
  });
}
