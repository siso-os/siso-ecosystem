// Proves the five hard ceilings: each planted on an otherwise perfect repo pins the score at its ceiling, names the
// file:line, and becomes the top fix; together the lowest ceiling wins.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CAP_PLANTS } from '../fixtures/plants-c.ts';
import { chain, cleanFiles, removeRepo, writeRepo } from '../fixtures/repo.ts';
import type { Files } from '../fixtures/repo.ts';
import { CAPS, letter } from '../kit/index.ts';
import type { GradeReport } from '../kit/index.ts';
import { gradeRepo } from './index.ts';

function grade(files: Files): GradeReport {
  const root = writeRepo(files);
  try {
    return gradeRepo(root);
  } finally {
    removeRepo(root);
  }
}

const EXPECTED: Readonly<Record<string, number>> = {
  'prod-stub': 65, 'skipped-test': 74, 'injection-or-secret': 55, 'specs-boundary': 79, 'lock-integrity': 79,
};

describe('hard ceilings', () => {
  const base = cleanFiles();

  test('the table holds exactly the five ceilings at 65 / 74 / 55 / 79 / 79', () => {
    assert.deepEqual(Object.fromEntries(CAPS.map((c) => [c.id, c.ceiling])), EXPECTED);
  });

  for (const [id, ceiling] of Object.entries(EXPECTED)) {
    test(`${id} caps an otherwise-high score at ${ceiling} (${letter(ceiling)})`, () => {
      const plant = CAP_PLANTS[id];
      assert.ok(plant !== undefined);
      const r = grade(plant(base));
      const cap = r.caps.find((c) => c.id === id);
      assert.ok(cap !== undefined, `${id} did not fire`);
      assert.ok(cap.count > 0 && cap.hits.length > 0 && cap.hits.every((h) => h.file !== ''));
      assert.ok(r.raw > ceiling, `raw ${r.raw} should sit above the ceiling`);
      assert.equal(r.overall, ceiling);
      assert.equal(r.grade, letter(ceiling));
      assert.equal(r.topFixes[0]?.id, `cap:${id}`);
      assert.ok((r.topFixes[0]?.gain ?? 0) > 0);
    });
  }

  test('with every ceiling planted, the lowest (55) wins and all five are listed', () => {
    const r = grade(chain(...Object.values(CAP_PLANTS))(base));
    assert.deepEqual(r.caps.map((c) => c.id).toSorted(), Object.keys(EXPECTED).toSorted());
    assert.equal(r.overall, 55);
    assert.equal(r.grade, 'F');
  });

  test('the injection ceiling names the SQL concat and the shell command lines, not just the file', () => {
    const plant = CAP_PLANTS['injection-or-secret'];
    assert.ok(plant !== undefined);
    const cap = grade(plant(base)).caps.find((c) => c.id === 'injection-or-secret');
    assert.deepEqual(cap?.hits.map((h) => h.line), [2, 3]);
  });

  test('a sql`` tag, $-placeholders and UPPER_CASE column-list constants are not concatenation', () => {
    const safe = "import { sql } from './db.ts';\nconst COLS = 'a, b';\n"
      + "export const q = (id: string): unknown => sql`SELECT ${COLS} FROM t WHERE id = ${id}`;\n"
      + "export const p = (n: number): string => `SELECT a FROM t WHERE id = $${n}`;\n";
    const r = grade({ ...base, 'packages/app/http/safe-sql.ts': safe });
    assert.equal(r.caps.find((c) => c.id === 'injection-or-secret'), undefined);
  });
});
