import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadBaseline, saveBaseline } from './ratchet.ts';

test('a baseline reads back as it was written, in a folder that was not there', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'docgc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveBaseline(join(dir, 'made', 'baseline.json'), []);
  assert.deepEqual(loadBaseline(join(dir, 'made', 'baseline.json')), { entries: [] });
});
