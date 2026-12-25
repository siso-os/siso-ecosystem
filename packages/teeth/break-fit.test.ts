// A planted break is one exact edit. When the line it aims at has moved, or is there twice, nothing is planted and the proof is
// empty: the locks say so in the first job, not the certification that comes minutes later.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkLocks } from './index.ts';

const aims = (id: string, search: string, file = 'pay.ts'): Record<string, string> => ({ id, file, search, replace: '', test: 'node --test pay.test.ts' });

test('a planted break whose line has moved, is there twice or lost its file is named; one that fits is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-break-fit-'));
  try {
    writeFileSync(join(dir, 'pay.ts'), 'if (paid) return 0;\nreturn 100;\n');
    writeFileSync(join(dir, 'mutants.json'), JSON.stringify({ mutants: [aims('FITS', 'if (paid) return 0;'), aims('MOVED', 'if (settled) return 0;'),
      aims('TWICE', 'return'), aims('NO-FILE', 'return 100;', 'gone.ts'), aims('FOLDER', 'return 100;', '.'), aims('EMPTY', '')] }));
    const misfits = (): readonly (string | undefined)[] =>
      checkLocks(dir).filter((f) => f.rule === 'proof/break-misfit').map((f) => f.message.split(/: (?=nothing)/)[0]);
    const said = misfits();
    assert.deepEqual(said, ['MOVED edits a line that is in pay.ts 0 times, not once', 'TWICE edits a line that is in pay.ts 2 times, not once',
      'NO-FILE edits a line that is in gone.ts 0 times, not once',
      'FOLDER edits a line that is in . 0 times, not once', 'EMPTY names no file and line']);
    for (const broken of ['{"mutants":', '{}']) {
      writeFileSync(join(dir, 'mutants.json'), broken);
      assert.deepEqual(misfits(), ['it cannot be read as { "mutants": [] }']);
    }
    rmSync(join(dir, 'mutants.json'));
    assert.deepEqual(misfits(), [], 'a repo with none has nothing to misfit');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a test named for a mistake that is planted no more is named', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-break-fit-'));
  try {
    writeFileSync(join(dir, 'pay.ts'), 'return 100;\n');
    writeFileSync(join(dir, 'mutants.json'), JSON.stringify({ mutants: [aims('HERE', 'return 100;')] }));
    const left = (...ids: string[]): readonly string[] => {
      writeFileSync(join(dir, 'mutants.killers.json'), JSON.stringify(ids.map((id) => ({ id, by: 'pays' }))));
      return checkLocks(dir).filter((f) => f.rule === 'proof/killer-left-over').map((f) => f.message.split(' ')[0] ?? '');
    };
    assert.deepEqual([left('HERE'), left('GONE', 'HERE', 'GONE-TOO')], [[], ['GONE', 'GONE-TOO']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
