import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SIM, explore, freshSeedBase, runPlan } from './index.ts';
import { reduce } from './demo-session-core.ts';
import { CALM } from './network.ts';
import type { Reducer } from './demo-session-core.ts';
import type { Plan } from './simulate.ts';

/** Planted off-by-one: start-private's take-off-air loop stops one room short (`< length - 1`), so the last room stays live. */
const offByOne: Reducer = (s, c) => {
  const step = reduce(s, c);
  if (c.kind !== 'start-private' || step.outcome !== 'applied') return step;
  const rooms = [...s.rooms];
  for (let i = 0; i < rooms.length - 1; i++) {
    const r = rooms[i];
    if (r !== undefined) rooms[i] = { ...r, mode: r.id === c.room ? 'private' : 'off-air' };
  }
  return { ...step, session: { ...step.session, rooms } };
};
const PLANTED = { ...DEFAULT_SIM, reducer: offByOne };
const MINIMAL = /^go-live r2 ; go-live r[01] ; start-private r[01]$|^go-live r[01] ; go-live r2 ; start-private r[01]$/;

/** Replays a shrunk command list on a calm network: the reproducer must stand on its own. */
function replay(commands: readonly string[], reducer: Reducer) {
  const plan: Plan = {
    seed: 1, cut: null,
    commands: commands.map((line, i) => {
      const [kind, room] = line.split(' ') as ['go-live' | 'start-private', string];
      return { at: i + 1, draft: { kind, room, id: `s${i}` } };
    }),
  };
  return runPlan(plan, { ...DEFAULT_SIM, faults: CALM, reducer });
}

describe('exploring DST: fresh seeds, shrinking, seeds.json', () => {
  it('freshSeedBase rotates per run and BEDROCK_DST_SEED pins it for replay', () => {
    const seen = new Set(Array.from({ length: 8 }, () => freshSeedBase({})));
    assert.ok(seen.size >= 7, 'fresh bases collide');
    assert.equal(freshSeedBase({ BEDROCK_DST_SEED: '4242' }), 4242);
  });

  it('PROOF: the planted off-by-one is found and shrunk to the 3-command minimal reproducer on 20/20 fresh seeds', () => {
    const bases = Array.from({ length: 20 }, () => randomInt(1, 2 ** 31 - 1));
    console.log(`explore.test: 20 fresh bases ${bases.join(',')}`);
    const rows = bases.map((base) => {
      const r = explore(400, base, PLANTED);
      const f = r.failing[0];
      return { base, failures: r.failures, shrunk: f?.shrunk.commands.join(' ; ') ?? '', faults: f?.shrunk.faults, property: f?.property, seed: f?.seed };
    });
    for (const row of rows) {
      assert.ok(row.failures > 0, `base ${row.base}: planted bug not found in 400 sessions`);
      assert.equal(row.property, 'private-excludes-live', `base ${row.base}`);
      assert.equal(row.faults, 'calm', `base ${row.base}: shrunk reproducer still needs chaos`);
      assert.match(row.shrunk, MINIMAL, `base ${row.base} seed ${row.seed}: not minimal: ${row.shrunk}`);
    }
    console.log(`explore.test: found ${rows.length}/20, minimal ${rows.filter((r) => MINIMAL.test(r.shrunk)).length}/20; e.g. ${rows[0]?.shrunk}`);
  });

  it('the shrunk reproducer is red on the bug, green on the fixed core, and 1-minimal', () => {
    const f = explore(400, freshSeedBase(), PLANTED).failing[0];
    assert.ok(f);
    const cmds = f.shrunk.commands;
    assert.ok(replay(cmds, offByOne).violations.length > 0, 'shrunk sequence does not reproduce');
    assert.equal(replay(cmds, reduce).violations.length, 0, 'fixed core still fails');
    for (let i = 0; i < cmds.length; i++) {
      assert.equal(replay(cmds.filter((_, j) => j !== i), offByOne).violations.length, 0, `dropping ${cmds[i]} still fails: not minimal`);
    }
  });

  it('seeds.json is deterministic per base, counts every failure and names a replay command', () => {
    const base = freshSeedBase();
    const a = explore(300, base, PLANTED, 'tree-1');
    assert.deepEqual(a, explore(300, base, PLANTED, 'tree-1'));
    assert.equal(a.schema, 'bedrock.seeds/1');
    assert.equal(a.tree, 'tree-1');
    assert.equal(a.freshRuns, 300);
    assert.ok(a.failures >= a.failing.length && a.failing.length <= 3);
    assert.match(a.failing[0]?.cmd ?? '', /^BEDROCK_DST_SEED=\d+ node packages\/dst\/bin\/dst-explore\.ts --runs 1$/);
    const clean = explore(300, base, DEFAULT_SIM);
    assert.equal(clean.failures, 0);
    assert.deepEqual(clean.failing, []);
  });

  it('the CLI creates the --out directory: a fresh checkout has no .siso/receipts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-dst-'));
    try {
      const out = join(dir, '.siso/receipts/seeds.json');
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('bin/dst-explore.ts', import.meta.url)), '--runs', '3', '--out', out], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(out), 'seeds.json written');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
