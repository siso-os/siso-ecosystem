// Every gate catches the planted bug in its own fixture, with Fix and See on every finding. Kept apart from
// gates.test.ts so the fixtures-immutability step (bin/siso-check.ts) can run exactly the suites that read fixtures,
// in well under a second: hash the fixtures, run this, hash again.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import type { EngineConfig } from './config.ts';
import { GATE_IDS, materialize, runGates } from './engine.ts';
import { ENGINE_ROOT, formatFinding } from './report.ts';

const TODAY = '2026-12-09';
const here = dirname(fileURLToPath(import.meta.url));
const fixture = (g: string): string => join(here, 'fixtures', g);
const configFor = (dir: string): EngineConfig => loadConfig(existsSync(join(dir, 'gates.config.json')) ? join(dir, 'gates.config.json') : null);

const EXPECTED: Record<string, string[]> = {
  'slice-layout': ['layout/cross-process', 'layout/deep-import', 'layout/layer-order', 'layout/pure-ambient'],
  'float-money': ['money/float-arith'],
  'capability-not-role': ['role-check'],
  'migrations-forward': ['migrations/set-not-null'],
  'retired-claims': ['box-has-12gb'],
  'doc-links': ['doc-links/broken'],
  'secret-scan': ['secret/private-key'],
  'poteto-audit': ['flaky/fixed-sleep', 'suppress/focused-test'],
  'anchor-lock': ['anchor-lock/anchor-gone'],
};

for (const gate of GATE_IDS) {
  test(`${gate}: catches its planted bug, with Fix and See on every finding`, async (t) => {
    const planted = materialize(fixture(gate));
    t.after(planted.done);
    const dir = planted.root;
    const r = await runGates(dir, configFor(dir), { only: [gate], today: TODAY, workers: 0, allowTeeth: false });
    const rules = new Set(r.findings.filter((f) => f.severity === 'error').map((f) => f.rule));
    for (const want of EXPECTED[gate] ?? []) assert.ok(rules.has(want), `${gate} should report ${want}; got ${[...rules].join(', ')}`);
    for (const f of r.findings) {
      assert.ok(f.fix.length > 10, `${f.rule} has a Fix`);
      assert.ok(existsSync(resolve(ENGINE_ROOT, f.see)), `${f.rule} See ${f.see} exists`);
      const text = formatFinding(f, ENGINE_ROOT);
      assert.match(text, /\n {2}Fix: .+\n {2}See: \S+/);
    }
  });
}
