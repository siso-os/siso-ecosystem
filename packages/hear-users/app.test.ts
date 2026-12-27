import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { connect, counts } from '../app/index.ts';
import hear from './app.ts';

test('failed work and updates survive reconnect, latest first with bilingual times and bounded storage', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(counts);
  for (const step of hear.tables ?? []) db.exec(step.sqlite);
  const sql = (text: string, ...args: (string | number | null)[]) => db.prepare(text).all(...args);
  let at = 7;
  const open = () => connect([hear], { sql, now: () => ++at, random: () => 'one', report() {} });
  const app = open();
  for (const phase of ['start', 'worked', 'rollback'] as const) app.run('version', { phase, version: 'v2.0.1' });
  for (let i = 0; i < 70; i++) app.run('job', { name: 'copy', outcome: 'failed' });
  app.run('job', { name: 'copy', outcome: 'well' });
  const lines = open().describe()[0]?.evidence ?? [];
  assert.match(lines[0]?.en ?? '', /working again/);
  assert.match(lines[1]?.vi ?? '', /thất bại/);
  assert.deepEqual(lines.slice(-3).map(line => line.at), [10, 9, 8]);
  assert.match(lines.at(-3)?.en ?? '', /previous version/);
  assert.match(lines.at(-2)?.vi ?? '', /hoạt động/);
  assert.match(lines.at(-1)?.en ?? '', /v2.0.1/);
  assert.equal(sql('SELECT * FROM foundation_activity').length, 63);
  db.close();
});
