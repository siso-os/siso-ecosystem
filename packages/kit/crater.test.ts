import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp } from '../../test-support/support.ts';
import { test } from 'node:test';
import { runCrater, runStarterBirthCheck } from './crater.ts';
import { KIT_ROOT } from './kit.ts';

test('SISO Crater: all five zero-break consumer compatibility archetypes pass on HEAD', () => {
  const res = runCrater();
  assert.equal(res.ok, true, JSON.stringify(res.checks, null, 2));
  assert.deepEqual(
    res.checks.map((c) => [c.id, c.ok]),
    [
      ['greenfield-stamp', true],
      ['brownfield-adopt-preserve', true],
      ['dual-lock-plane', true],
      ['sync-safe-clean', true],
      ['starter-birth', true],
    ],
  );
});

test('the birth check explicitly verifies the generated directory, even if the parent runs elsewhere', (t) => {
  const kit = makeTmp(t, 'birth-probe');
  symlinkSync(join(KIT_ROOT, 'packages'), join(kit, 'packages'), 'dir');
  mkdirSync(join(kit, 'bin'));
  writeFileSync(join(kit, 'bin', 'siso-new.ts'), "import {writeFileSync} from 'node:fs'; writeFileSync('born.txt', 'ok');\n");
  writeFileSync(join(kit, 'bin', 'siso-kit.ts'), [
    "import {existsSync} from 'node:fs';",
    "import {isAbsolute, join} from 'node:path';",
    "const dir = process.argv[3] ?? '';",
    "if (process.argv[2] !== 'verify' || !isAbsolute(dir) || !existsSync(join(dir,'born.txt'))) process.exitCode = 1;",
  ].join('\n'));
  const result = runStarterBirthCheck(kit);
  assert.ok(result.ok, result.detail);
});
