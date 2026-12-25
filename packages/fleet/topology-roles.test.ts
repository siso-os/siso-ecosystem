// SCAR-003: the role check took a worker's or a node's role for a person's. A file of its own, for it is run again with that bug put back.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runV2 } from '../gates/index.ts';

test('SCAR-003 BL-002: capability-not-role ignores non-auth topology enums while catching real auth role checks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-bl002-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/app'), { recursive: true });
  const words = 'worker node replica cluster host pod relay aria slot html dom element button input server broker peer'.split(' ');
  const each = words.map((w) => `export const ${w} = (${w}Role: string): boolean => ${w}Role === 'leaf';\n`).join('');
  const topoCode = "export const ok = (workerRole: string, node: { role: string }): boolean => "
    + "workerRole === 'leaf' && node.role === 'primary';\n";
  writeFileSync(join(dir, 'packages/app/topo.ts'), topoCode + each);
  writeFileSync(join(dir, 'packages/app/auth.ts'), "export const bad = (user: { role: string }): boolean => user.role === 'admin';\n");
  const r = await runV2({ repo: dir, today: '2026-12-10' });
  const hits = r.findings.filter((f) => f.rule === 'role-check');
  assert.equal(hits.some((f) => f.file.endsWith('topo.ts')), false);
  assert.equal(hits.some((f) => f.file.endsWith('auth.ts')), true);
});
